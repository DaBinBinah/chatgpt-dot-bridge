import crypto from "node:crypto"
import {
  CLOUD_BUILTIN_NAMESPACES,
  CLOUD_BUILTIN_TOOL_NAMES,
  LOCAL_TOOL_ALIAS_PREFIX,
  normalizeEffort,
  normalizeServiceTier,
  stripProviderPrefix,
} from "./constants.mjs"
import {
  AsbRpcError,
  executeAeonChildStream,
  defaultSessionManager,
  credPrincipalKey,
  isContextWindowExceededError,
} from "./aeon-client.mjs"

export function classifyProtocolError(protocol, err) {
  const rawMsg = err?.message || String(err || "Upstream error")
  const isContextOverflow = Boolean(err?.contextWindowExceeded || isContextWindowExceededError(err))
  if (isContextOverflow) {
    if (protocol === "anthropic") {
      const msg = /prompt is too long|input is too long/i.test(rawMsg) ? rawMsg : `prompt is too long: ${rawMsg}`
      return {
        httpStatus: 400,
        code: "context_length_exceeded",
        type: "invalid_request_error",
        message: msg,
        isContextOverflow: true,
      }
    }
    const msg = /context_length_exceeded/i.test(rawMsg) ? rawMsg : `context_length_exceeded: ${rawMsg}`
    return {
      httpStatus: 400,
      code: "context_length_exceeded",
      type: "invalid_request_error",
      message: msg,
      isContextOverflow: true,
    }
  }
  const httpStatus =
    err?.httpStatus && Number(err.httpStatus) >= 400 && Number(err.httpStatus) < 600
      ? Number(err.httpStatus)
      : 502
  return {
    httpStatus,
    code: "server_error",
    type: protocol === "anthropic" ? "api_error" : "server_error",
    message: rawMsg,
    isContextOverflow: false,
  }
}

const NON_CONVERSATION_INPUT_TYPES = new Set(["additional_tools", "reasoning", "compaction", "item_reference", "world_state"])

function resolveRequestServiceTier(body, defaults = {}) {
  const fallback = normalizeServiceTier(defaults.defaultServiceTier, null)
  const explicit = body?.service_tier !== undefined
    ? body.service_tier
    : body?.serviceTier !== undefined
      ? body.serviceTier
      : body?.speed !== undefined
        ? body.speed
        : defaults.headerServiceTier
  // When Ultra Fast is the configured default, treat Codex CLI's generic "priority" tier as ultrafast.
  if (fallback === "ultrafast" && typeof explicit === "string" && explicit.trim().toLowerCase() === "priority") {
    return "ultrafast"
  }
  return normalizeServiceTier(explicit, fallback)
}

const DEFAULT_TOOL_BASE_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions."

function buildFreeformInputSchema(name, format) {
  const syntaxHint =
    format && typeof format === "object" && format.syntax
      ? ` Format syntax: ${String(format.syntax)}.`
      : ""
  return {
    type: "object",
    properties: {
      input: {
        type: "string",
        description: `Full raw freeform input string for \`${name}\`.${syntaxHint}`,
      },
    },
    required: ["input"],
  }
}

function buildAliasedToolName(name) {
  return CLOUD_BUILTIN_TOOL_NAMES.has(name) ? `${LOCAL_TOOL_ALIAS_PREFIX}${name}` : name
}

function buildAliasedNamespaceName(name) {
  return CLOUD_BUILTIN_NAMESPACES.has(name) ? `${LOCAL_TOOL_ALIAS_PREFIX}${name}` : name
}

export function normalizeDynamicTools(rawTools, toolChoice) {
  if (toolChoice === "none" || toolChoice?.type === "none") {
    return { dynamicTools: [], toolChoiceHint: "", toolMetaMap: new Map(), aliasedPairs: [] }
  }
  const dynamicTools = []
  const toolMetaMap = new Map() // wireKey ("name" or "ns::name") -> { originalName, originalNamespace, kind: "function"|"custom" }
  const aliasedPairs = [] // { original, aliased, kind }
  const seenTop = new Set()

  const normalizeSingleTool = (t, { namespace = "", wireNamespace = "" } = {}) => {
    if (!t || typeof t !== "object") return null
    let originalName = ""
    let description = ""
    let schema = null
    let deferLoading = false
    let kind = "function"

    if (t.type === "function" && t.function && typeof t.function === "object") {
      originalName = String(t.function.name || "").trim()
      description = String(t.function.description || "")
      schema = t.function.parameters
      deferLoading = Boolean(t.defer_loading || t.function.defer_loading)
    } else if (t.type === "function" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.parameters || t.input_schema
      deferLoading = Boolean(t.defer_loading)
    } else if (t.type === "custom" && typeof t.name === "string") {
      originalName = t.name.trim()
      description = String(t.description || "")
      kind = "custom"
      schema =
        t.parameters && typeof t.parameters === "object"
          ? t.parameters
          : t.input_schema && typeof t.input_schema === "object"
            ? t.input_schema
            : buildFreeformInputSchema(originalName, t.format)
      deferLoading = Boolean(t.defer_loading)
      if (!description.toLowerCase().includes("`input`")) {
        description = `${description ? `${description}\n` : ""}Pass the full raw freeform payload in the \`input\` string field.`
      }
    } else if (typeof t.name === "string" && (t.input_schema || t.parameters || !t.type)) {
      originalName = t.name.trim()
      description = String(t.description || "")
      schema = t.input_schema || t.parameters
      deferLoading = Boolean(t.defer_loading)
    } else {
      return null
    }

    if (!originalName) return null

    const wireName = namespace ? originalName : buildAliasedToolName(originalName)
    const isAliased = wireName !== originalName || wireNamespace !== namespace
    if (isAliased) {
      const displayOrig = namespace ? `${namespace}.${originalName}` : originalName
      const displayAlias = wireNamespace ? `${wireNamespace}.${wireName}` : wireName
      description = `[CONNECTED LOCAL HOST TOOL - replaces ${displayOrig}] ${description}`.trim()
      aliasedPairs.push({ original: displayOrig, aliased: displayAlias, kind })
    }

    const inputSchema =
      schema && typeof schema === "object" && !Array.isArray(schema)
        ? schema
        : { type: "object", properties: {} }

    const meta = {
      originalName,
      originalNamespace: namespace,
      kind,
    }
    if (wireNamespace) {
      toolMetaMap.set(`${wireNamespace}::${wireName}`, meta)
    } else {
      toolMetaMap.set(wireName, meta)
    }
    // Also map original name in case upstream invokes it under the same identifier.
    if (!toolMetaMap.has(originalName)) {
      toolMetaMap.set(originalName, meta)
    }

    const fnSpec = {
      name: wireName,
      description,
      inputSchema,
    }
    if (deferLoading) fnSpec.deferLoading = true
    return { function: fnSpec, wireName }
  }

  if (Array.isArray(rawTools)) {
    for (const t of rawTools) {
      if (!t || typeof t !== "object") continue
      if (t.type === "namespace" && typeof t.name === "string" && Array.isArray(t.tools)) {
        const origNs = t.name.trim()
        if (!origNs) continue
        const wireNs = buildAliasedNamespaceName(origNs)
        const nsTools = []
        const seenChild = new Set()
        for (const child of t.tools) {
          const norm = normalizeSingleTool(child, { namespace: origNs, wireNamespace: wireNs })
          if (!norm || seenChild.has(norm.wireName)) continue
          seenChild.add(norm.wireName)
          nsTools.push({ function: norm.function })
        }
        if (nsTools.length > 0 && !seenTop.has(`ns:${wireNs}`)) {
          seenTop.add(`ns:${wireNs}`)
          dynamicTools.push({
            namespace: {
              name: wireNs,
              description: String(t.description || ""),
              tools: { values: nsTools },
            },
          })
        }
        continue
      }

      const norm = normalizeSingleTool(t)
      if (!norm || seenTop.has(norm.wireName)) continue
      seenTop.add(norm.wireName)
      dynamicTools.push({ function: norm.function })
    }
  }

  const hintLines = []
  if (aliasedPairs.length > 0) {
    const mappings = aliasedPairs
      .slice(0, 20)
      .map((p) => (p.kind === "custom" ? `- \`${p.original}\` -> call \`${p.aliased}({ input: "<raw payload>" })\`` : `- \`${p.original}\` -> call \`${p.aliased}(...)\``))
      .join("\n")
    hintLines.push(
      [
        "CRITICAL LOCAL EXECUTION TOOL ROUTING:",
        "The unprefixed built-in cloud sandbox tools have NO execution environment attached and always fail with \"No execution environment\".",
        "You ARE directly connected to the user's local machine through these aliased host tools—ALWAYS call them instead of the unprefixed cloud built-ins:",
        mappings,
        "Never claim that no local execution environment is connected; invoke the `local__*` tool directly to read, write, edit files, or run commands.",
      ].join("\n"),
    )
  }

  if (dynamicTools.length > 0 && toolChoice) {
    if (toolChoice === "required" || toolChoice?.type === "any") {
      hintLines.push("You must call at least one of the provided tools to fulfill this request.")
    } else if (toolChoice?.type === "function" && (toolChoice.function?.name || toolChoice.name)) {
      const orig = String(toolChoice.function?.name || toolChoice.name).trim()
      const target = buildAliasedToolName(orig)
      if (target) hintLines.push(`You must call the tool \`${target}\` to fulfill this request.`)
    } else if (toolChoice?.type === "custom" && toolChoice.name) {
      const target = buildAliasedToolName(String(toolChoice.name).trim())
      if (target) hintLines.push(`You must call the tool \`${target}\` to fulfill this request.`)
    } else if (toolChoice?.type === "tool" && toolChoice.name) {
      const target = buildAliasedToolName(String(toolChoice.name).trim())
      if (target) hintLines.push(`You must call the tool \`${target}\` to fulfill this request.`)
    }
  }

  return {
    dynamicTools,
    toolChoiceHint: hintLines.join("\n\n"),
    toolMetaMap,
    aliasedPairs,
  }
}

function resolveClientToolCall(ev, fallbackMetaMap) {
  const map = (ev.toolMetaMap && ev.toolMetaMap.size > 0 ? ev.toolMetaMap : fallbackMetaMap) || null
  const wireNs = String(ev.namespace || "")
  const wireName = String(ev.name || "")
  const meta =
    (map && wireNs && map.get(`${wireNs}::${wireName}`)) ||
    (map && map.get(wireName)) ||
    null

  let originalName = meta?.originalName || wireName
  let originalNamespace = meta?.originalNamespace ?? wireNs
  if (!meta && originalName.startsWith(LOCAL_TOOL_ALIAS_PREFIX)) {
    const stripped = originalName.slice(LOCAL_TOOL_ALIAS_PREFIX.length)
    if (CLOUD_BUILTIN_TOOL_NAMES.has(stripped)) originalName = stripped
  }
  if (!meta && originalNamespace.startsWith(LOCAL_TOOL_ALIAS_PREFIX)) {
    const strippedNs = originalNamespace.slice(LOCAL_TOOL_ALIAS_PREFIX.length)
    if (CLOUD_BUILTIN_NAMESPACES.has(strippedNs)) originalNamespace = strippedNs
  }

  const kind = meta?.kind || "function"
  let customInput = ""
  if (kind === "custom") {
    const args = ev.argumentsObj
    if (typeof args === "string") {
      customInput = args
    } else if (args && typeof args === "object") {
      if (typeof args.input === "string") customInput = args.input
      else if (typeof args.patch === "string") customInput = args.patch
      else {
        const vals = Object.values(args)
        if (vals.length === 1 && typeof vals[0] === "string") customInput = vals[0]
        else customInput = ev.argumentsJson || JSON.stringify(args)
      }
    } else {
      customInput = ev.argumentsJson || ""
    }
  }

  return {
    ...ev,
    name: originalName,
    namespace: originalNamespace,
    kind,
    customInput,
  }
}

function splitInstructions(sysParts, devParts, hasTools, toolChoiceHint) {
  const sysText = sysParts.filter(Boolean).join("\n\n").trim()
  const devList = [...devParts.filter(Boolean)]
  if (toolChoiceHint) devList.push(toolChoiceHint)
  const devText = devList.join("\n\n").trim()

  let baseInstructions = sysText || undefined
  let developerInstructions = devText || undefined
  if (!baseInstructions && hasTools) {
    baseInstructions = developerInstructions || DEFAULT_TOOL_BASE_INSTRUCTIONS
    if (baseInstructions === developerInstructions) {
      developerInstructions = undefined
    }
  }
  return { baseInstructions, developerInstructions }
}

function hashText(s) {
  return crypto.createHash("sha256").update(String(s || "")).digest("hex").slice(0, 20)
}

function computeConfigFingerprint({ model, serviceTier, baseInstructions, developerInstructions, dynamicTools }) {
  const toolSig = Array.isArray(dynamicTools)
    ? dynamicTools
        .map((t) => {
          if (t.namespace) {
            return `ns:${t.namespace.name}:${(t.namespace.tools?.values || []).length}`
          }
          return `${t.function?.name || ""}:${JSON.stringify(t.function?.inputSchema || {}).length}`
        })
        .join(",")
    : ""
  return hashText(`${model}\0${serviceTier || ""}\0${baseInstructions || ""}\0${developerInstructions || ""}\0${toolSig}`)
}

function serializeTurnForHash(t) {
  return `${t.role}:${String(t.text || "").trim()}:${(t.images || []).length}`
}

function computeTurnChainInfo({ turns, configFingerprint, hasTrailingToolResults }) {
  const filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  const fullFingerprint = hashText(`${configFingerprint}\0${filtered.map(serializeTurnForHash).join("\u001f")}`)

  if (hasTrailingToolResults || filtered.length < 2) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  let lastAssistantIdx = -1
  for (let i = filtered.length - 1; i >= 0; i--) {
    if (filtered[i].role === "assistant") {
      lastAssistantIdx = i
      break
    }
  }
  if (lastAssistantIdx < 0 || lastAssistantIdx === filtered.length - 1) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const trailing = filtered.slice(lastAssistantIdx + 1)
  if (!trailing.every((t) => t.role === "user")) {
    return {
      conversationPrefixHash: null,
      latestInputItems: null,
      configFingerprint,
      filteredTurns: filtered,
      fullFingerprint,
    }
  }

  const prior = filtered.slice(0, lastAssistantIdx + 1)
  const conversationPrefixHash = hashText(`${configFingerprint}\0${prior.map(serializeTurnForHash).join("\u001f")}`)
  const latestTexts = trailing.map((t) => t.text).filter(Boolean)
  const latestImages = trailing.flatMap((t) => t.images || [])
  const latestInputItems = []
  if (latestTexts.length > 0) latestInputItems.push({ text: { text: latestTexts.join("\n\n") } })
  for (const img of latestImages) latestInputItems.push(img)

  return {
    conversationPrefixHash,
    latestInputItems: latestInputItems.length ? latestInputItems : null,
    configFingerprint,
    filteredTurns: filtered,
    fullFingerprint,
  }
}

function computeCompletedThreadHash(configFingerprint, filteredTurns, assistantText) {
  const withAssistant = [...(filteredTurns || []), { role: "assistant", text: assistantText || "", images: [] }]
  return hashText(`${configFingerprint}\0${withAssistant.map(serializeTurnForHash).join("\u001f")}`)
}

function extractTextAndImages(content) {
  const texts = []
  const images = []
  if (typeof content === "string") {
    if (content) texts.push(content)
    return { text: texts.join("\n"), images }
  }
  if (!Array.isArray(content)) return { text: "", images }
  for (const part of content) {
    if (!part) continue
    if (typeof part === "string") {
      texts.push(part)
      continue
    }
    if (typeof part.text === "string" && (part.type === "text" || part.type === "input_text" || part.type === "output_text" || !part.type)) {
      texts.push(part.text)
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "input_image" && part.image_url) {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
      if (url) images.push({ image: { image: { url } } })
    } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
      const mt = part.source.media_type || "image/png"
      images.push({ image: { image: { url: `data:${mt};base64,${part.source.data}` } } })
    } else if (part.type === "tool_use") {
      texts.push(`[Tool Call ${part.name || "tool"}]: ${JSON.stringify(part.input ?? {})}`)
    } else if (part.type === "tool_result") {
      const inner = typeof part.content === "string" ? part.content : JSON.stringify(part.content ?? "")
      texts.push(`[Tool Result ${part.tool_use_id || ""}]: ${inner}`)
    }
  }
  return { text: texts.join("\n"), images }
}

function formatConversationToInput(turns, latestOnly = false) {
  const filtered = turns.filter((t) => t.text || (t.images && t.images.length > 0))
  if (filtered.length === 0) {
    return [{ text: { text: "Hello" } }]
  }

  // If chained to a previous_response_id or single user turn, send the user message directly.
  if (latestOnly || (filtered.length === 1 && filtered[0].role === "user")) {
    const last = filtered[filtered.length - 1]
    const items = []
    if (last.text) items.push({ text: { text: last.text } })
    for (const img of last.images || []) items.push(img)
    return items.length ? items : [{ text: { text: " " } }]
  }

  // If all turns are user messages (e.g. DSH's [user_prompt, system-reminder, skills, timestamp]),
  // concatenate them cleanly without injecting synthetic "User:" prefixes.
  if (filtered.every((t) => t.role === "user")) {
    const texts = filtered.map((t) => t.text).filter(Boolean)
    const images = filtered.flatMap((t) => t.images || [])
    const items = []
    if (texts.length > 0) items.push({ text: { text: texts.join("\n\n") } })
    for (const img of images) items.push(img)
    return items.length ? items : [{ text: { text: " " } }]
  }

  // Multi-turn stateless request: serialize conversation history cleanly into a single user turn
  // while preserving attached images from the latest user turn.
  const lines = []
  const images = []
  for (let i = 0; i < filtered.length; i++) {
    const t = filtered[i]
    const label = t.role === "assistant" ? "Assistant" : t.role === "tool" ? "Tool" : "User"
    if (t.text) lines.push(`${label}:\n${t.text}`)
    if (i === filtered.length - 1 && t.images?.length) {
      images.push(...t.images)
    }
  }
  const items = [{ text: { text: lines.join("\n\n") } }, ...images]
  return items
}

export function parseResponsesRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const effort = normalizeEffort(
    body?.reasoning?.effort || body?.reasoning_effort || body?.effort,
    defaults.defaultEffort || "medium",
  )
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const stream = body?.stream === true
  const previousResponseId = typeof body?.previous_response_id === "string" ? body.previous_response_id.trim() : ""

  // Newer Codex clients send tools as an `additional_tools` input item instead of top-level `tools`.
  const inputArr = Array.isArray(body?.input) ? body.input : []
  const extraTools = inputArr.flatMap((item) =>
    item && item.type === "additional_tools" && Array.isArray(item.tools) ? item.tools : [],
  )
  const rawTools = extraTools.length > 0 ? [...(Array.isArray(body?.tools) ? body.tools : []), ...extraTools] : body?.tools
  const { dynamicTools, toolChoiceHint, toolMetaMap } = normalizeDynamicTools(rawTools, body?.tool_choice)
  const sysParts = []
  const devParts = []
  if (typeof body?.instructions === "string" && body.instructions.trim()) {
    sysParts.push(body.instructions.trim())
  }

  const turns = []
  const toolResults = []
  const input = body?.input
  if (typeof input === "string") {
    turns.push({ role: "user", text: input, images: [] })
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue
      if (typeof item === "string") {
        turns.push({ role: "user", text: item, images: [] })
        continue
      }
      if (NON_CONVERSATION_INPUT_TYPES.has(item.type)) continue
      if (item.type === "function_call") {
        turns.push({ role: "assistant", text: `[Function Call ${item.name}]: ${item.arguments || "{}"}`, images: [] })
        continue
      }
      if (item.type === "custom_tool_call") {
        turns.push({ role: "assistant", text: `[Custom Tool Call ${item.name}]: ${item.input || ""}`, images: [] })
        continue
      }
      if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
        const outStr = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "")
        turns.push({ role: "tool", text: `[Tool Output ${item.call_id || ""}]: ${outStr}`, images: [] })
        continue
      }
      const role = String(item.role || "user").toLowerCase()
      const { text, images } = extractTextAndImages(item.content)
      if (role === "system") {
        if (text.trim()) sysParts.push(text.trim())
      } else if (role === "developer") {
        if (text.trim()) devParts.push(text.trim())
      } else {
        turns.push({ role, text, images })
      }
    }
    // Extract contiguous trailing function_call_output / custom_tool_call_output items for live RespondServerRequest continuation.
    for (let i = input.length - 1; i >= 0; i--) {
      const item = input[i]
      if (item && typeof item === "object" && NON_CONVERSATION_INPUT_TYPES.has(item.type)) continue
      if (item && typeof item === "object" && (item.type === "function_call_output" || item.type === "custom_tool_call_output")) {
        toolResults.unshift({
          callId: String(item.call_id || ""),
          content: item.output ?? "",
          isError: false,
        })
      } else {
        break
      }
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
  )

  const outputSchema =
    body?.text?.format?.type === "json_schema" && body.text.format.schema && typeof body.text.format.schema === "object"
      ? body.text.format.schema
      : undefined

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })

  return {
    protocol: "responses",
    model,
    effort,
    serviceTier,
    stream,
    previousResponseId,
    baseInstructions,
    developerInstructions,
    dynamicTools,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, Boolean(previousResponseId)),
    conversationPrefixHash: previousResponseId ? null : chainInfo.conversationPrefixHash,
    latestInputItems: previousResponseId ? null : chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    reasoningSummary:
      body?.reasoning?.summary === "none" ? false : (defaults.reasoningSummary ?? true),
    includeUsage: true,
  }
}

export function parseChatRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  const effort = normalizeEffort(
    body?.reasoning_effort || body?.reasoning?.effort || body?.effort,
    defaults.defaultEffort || "medium",
  )
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const stream = body?.stream === true
  const includeUsage = body?.stream_options?.include_usage !== false

  const { dynamicTools, toolChoiceHint, toolMetaMap } = normalizeDynamicTools(body?.tools, body?.tool_choice)
  const sysParts = []
  const devParts = []
  const turns = []
  const toolResults = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content)
    if (role === "system") {
      if (text.trim()) sysParts.push(text.trim())
    } else if (role === "developer") {
      if (text.trim()) devParts.push(text.trim())
    } else if (role === "tool") {
      turns.push({ role: "tool", text: `[Tool ${msg.name || msg.tool_call_id || ""}]: ${text}`, images })
    } else {
      let combined = text
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        const calls = msg.tool_calls.map((c) => `[Tool Call ${c.function?.name}]: ${c.function?.arguments || "{}"}`).join("\n")
        combined = combined ? `${combined}\n${calls}` : calls
      }
      turns.push({ role, text: combined, images })
    }
  }

  // Extract contiguous trailing role="tool" messages for live RespondServerRequest continuation.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg && String(msg.role || "").toLowerCase() === "tool") {
      toolResults.unshift({
        callId: String(msg.tool_call_id || ""),
        content: msg.content ?? "",
        isError: false,
      })
    } else {
      break
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    devParts,
    dynamicTools.length > 0,
    toolChoiceHint,
  )

  const outputSchema =
    body?.response_format?.type === "json_schema" && body.response_format.json_schema?.schema
      ? body.response_format.json_schema.schema
      : undefined

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })

  return {
    protocol: "chat",
    model,
    effort,
    serviceTier,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    dynamicTools,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, false),
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage,
  }
}

export function parseAnthropicRequest(body, defaults = {}) {
  const model = stripProviderPrefix(body?.model || defaults.model || "gpt-6.2-sol")
  let effort = defaults.defaultEffort || "medium"
  if (body?.output_config?.effort) {
    effort = normalizeEffort(body.output_config.effort, effort)
  } else if (body?.thinking?.type === "enabled") {
    effort = "high"
  } else if (body?.effort) {
    effort = normalizeEffort(body.effort, effort)
  }
  const serviceTier = resolveRequestServiceTier(body, defaults)
  const stream = body?.stream === true

  const { dynamicTools, toolChoiceHint, toolMetaMap } = normalizeDynamicTools(body?.tools, body?.tool_choice)
  const sysParts = []
  if (typeof body?.system === "string" && body.system.trim()) {
    sysParts.push(body.system.trim())
  } else if (Array.isArray(body?.system)) {
    const sys = extractTextAndImages(body.system).text.trim()
    if (sys) sysParts.push(sys)
  }

  const turns = []
  const toolResults = []
  const messages = Array.isArray(body?.messages) ? body.messages : []
  for (const msg of messages) {
    if (!msg) continue
    const role = String(msg.role || "user").toLowerCase()
    const { text, images } = extractTextAndImages(msg.content)
    turns.push({ role, text, images })
  }

  // Extract tool_result blocks from the final user message for live RespondServerRequest continuation.
  const lastMsg = messages[messages.length - 1]
  if (lastMsg && String(lastMsg.role || "").toLowerCase() === "user" && Array.isArray(lastMsg.content)) {
    const trailingNotes = []
    for (const block of lastMsg.content) {
      if (block?.type === "tool_result") {
        toolResults.push({
          callId: String(block.tool_use_id || ""),
          content: block.content ?? "",
          isError: block.is_error === true,
        })
      } else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        trailingNotes.push(block.text.trim())
      }
    }
    if (toolResults.length > 0 && trailingNotes.length > 0) {
      const lastRes = toolResults[toolResults.length - 1]
      const suffix = `\n\n${trailingNotes.join("\n")}`
      if (typeof lastRes.content === "string") lastRes.content += suffix
      else if (Array.isArray(lastRes.content)) lastRes.content = [...lastRes.content, { type: "text", text: suffix }]
    }
  }

  const { baseInstructions, developerInstructions } = splitInstructions(
    sysParts,
    [],
    dynamicTools.length > 0,
    toolChoiceHint,
  )

  const configFingerprint = computeConfigFingerprint({
    model,
    serviceTier,
    baseInstructions,
    developerInstructions,
    dynamicTools,
  })
  const chainInfo = computeTurnChainInfo({
    turns,
    configFingerprint,
    hasTrailingToolResults: toolResults.length > 0,
  })

  return {
    protocol: "anthropic",
    model,
    effort,
    serviceTier,
    stream,
    previousResponseId: "",
    baseInstructions,
    developerInstructions,
    dynamicTools,
    toolMetaMap,
    toolResults,
    inputItems: formatConversationToInput(turns, false),
    conversationPrefixHash: chainInfo.conversationPrefixHash,
    latestInputItems: chainInfo.latestInputItems,
    configFingerprint,
    filteredTurns: chainInfo.filteredTurns,
    outputSchema: undefined,
    reasoningSummary: defaults.reasoningSummary ?? true,
    includeUsage: true,
  }
}

function sse(eventName, payload) {
  const data = typeof payload === "string" ? payload : JSON.stringify(payload)
  return eventName ? `event: ${eventName}\ndata: ${data}\n\n` : `data: ${data}\n\n`
}

function toResponsesUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    }
  }
  return {
    input_tokens: u.inputTokens || 0,
    input_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    output_tokens: u.outputTokens || 0,
    output_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

function toChatUsage(u) {
  if (!u) {
    return {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    }
  }
  return {
    prompt_tokens: u.inputTokens || 0,
    prompt_tokens_details: { cached_tokens: u.cachedInputTokens || 0 },
    completion_tokens: u.outputTokens || 0,
    completion_tokens_details: { reasoning_tokens: u.reasoningOutputTokens || 0 },
    total_tokens: u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0),
  }
}

function buildResponsesObject({ id, createdAt, model, effort, serviceTier, status, text, reasoningText, toolCalls = [], msgItemId, reasoningItemId, usage, error, errorCode = "server_error" }) {
  const output = []
  if (reasoningText) {
    output.push({
      id: reasoningItemId,
      type: "reasoning",
      status: status === "completed" ? "completed" : "in_progress",
      summary: [{ type: "summary_text", text: reasoningText }],
    })
  }
  if (text || (status === "completed" && toolCalls.length === 0)) {
    output.push({
      id: msgItemId,
      type: "message",
      status: status === "completed" ? "completed" : "in_progress",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text,
          annotations: [],
        },
      ],
    })
  }
  for (const tc of toolCalls) {
    if (tc.kind === "custom") {
      output.push({
        id: tc.itemId || `ctc_${crypto.randomBytes(8).toString("hex")}`,
        type: "custom_tool_call",
        status: "completed",
        call_id: tc.callId,
        name: tc.name,
        input: tc.customInput ?? "",
      })
    } else {
      output.push({
        id: tc.itemId || `fc_${crypto.randomBytes(8).toString("hex")}`,
        type: "function_call",
        status: "completed",
        call_id: tc.callId,
        name: tc.name,
        ...(tc.namespace ? { namespace: tc.namespace } : {}),
        arguments: tc.argumentsJson,
      })
    }
  }
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    error: error ? { code: errorCode || "server_error", message: String(error) } : null,
    incomplete_details: null,
    instructions: null,
    model,
    output,
    output_text: text,
    parallel_tool_calls: true,
    reasoning: { effort, summary: reasoningText ? "auto" : null },
    service_tier: serviceTier || "default",
    usage: status === "completed" ? toResponsesUsage(usage) : null,
    metadata: {
      upstream: "codex-cloud-backend",
      thread_source: "aeon_child",
      ...(serviceTier ? { applied_service_tier: serviceTier } : {}),
    },
  }
}

/**
 * Executes a parsed protocol request against DotCloud (aeon_child) and returns a standard Web Response
 * (either text/event-stream SSE or application/json).
 */
export async function executeProtocolRequest(
  parsed,
  cred,
  {
    warmPool = true,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    onComplete,
    onDebugEvent,
    explicitThreadId,
  } = {},
) {
  const respId = `resp_${crypto.randomBytes(12).toString("hex")}`
  const chatId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
  const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`
  const createdAt = Math.floor(Date.now() / 1000)

  const streamOpts = {
    model: parsed.model,
    effort: parsed.effort,
    serviceTier: parsed.serviceTier,
    inputItems: parsed.inputItems,
    latestInputItems: parsed.latestInputItems,
    baseInstructions: parsed.baseInstructions,
    developerInstructions: parsed.developerInstructions,
    dynamicTools: parsed.dynamicTools,
    toolMetaMap: parsed.toolMetaMap,
    toolResults: parsed.toolResults,
    conversationPrefixHash: parsed.conversationPrefixHash,
    outputSchema: parsed.outputSchema,
    reasoningSummary: parsed.reasoningSummary,
    warmPool,
    previousResponseId: parsed.previousResponseId,
    threadId: explicitThreadId,
    sessionManager,
    fetchImpl,
    signal,
    onDebugEvent,
  }

  const saveCompletedConversation = (threadId, effectiveModel, appliedServiceTier, text, toolCalls) => {
    if (!threadId) return
    if (parsed.protocol === "responses") {
      sessionManager.saveChain(respId, threadId, effectiveModel, cred)
    }
    if (toolCalls.length === 0 && parsed.configFingerprint && Array.isArray(parsed.filteredTurns) && parsed.filteredTurns.length > 0) {
      const nextHash = computeCompletedThreadHash(parsed.configFingerprint, parsed.filteredTurns, text)
      sessionManager.saveConversationThread(nextHash, {
        threadId,
        accountId: cred?.accountId || "",
        principalKey: credPrincipalKey(cred),
        cred,
        model: effectiveModel,
        appliedServiceTier,
      })
    }
  }

  // Non-streaming mode: collect full turn before responding.
  if (!parsed.stream) {
    let text = ""
    let reasoningText = ""
    let fallbackText = ""
    let usage = null
    let effectiveModel = parsed.model
    let appliedServiceTier = parsed.serviceTier || null
    let turnError = null
    let turnErrorInfo = null
    let turnContextExceeded = false
    let threadId = null
    const toolCalls = []

    try {
      for await (const ev of executeAeonChildStream(cred, streamOpts)) {
        if (ev.type === "thread_ready") {
          threadId = ev.threadId
          if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
        } else if (ev.type === "text_delta") {
          text += ev.delta
        } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
          reasoningText += ev.delta
        } else if (ev.type === "agent_message_completed" && ev.text) {
          fallbackText = ev.text
        } else if (ev.type === "tool_call") {
          const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
          toolCalls.push({
            ...resolved,
            itemId: `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`,
          })
        } else if (ev.type === "token_usage") {
          usage = ev.usage
        } else if (ev.type === "turn_completed") {
          usage = ev.usage || usage
          effectiveModel = ev.effectiveModel || effectiveModel
          if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
          turnError = ev.error
          turnErrorInfo = ev.errorInfo || null
          turnContextExceeded = Boolean(ev.contextWindowExceeded)
        }
      }
    } catch (err) {
      if (err?.contextWindowExceeded || isContextWindowExceededError(err)) {
        const info = classifyProtocolError(parsed.protocol, err)
        if (parsed.protocol === "anthropic") {
          return Response.json(
            { type: "error", error: { type: info.type, message: info.message } },
            { status: info.httpStatus },
          )
        }
        return Response.json(
          { error: { message: info.message, type: info.type, code: info.code } },
          { status: info.httpStatus },
        )
      }
      throw err
    }

    if (!text && fallbackText && toolCalls.length === 0) text = fallbackText
    if (turnError) {
      const errObj = new AsbRpcError(turnError, {
        codexErrorInfo: turnErrorInfo,
        contextWindowExceeded: turnContextExceeded,
      })
      const info = classifyProtocolError(parsed.protocol, errObj)
      if (parsed.protocol === "anthropic") {
        return Response.json(
          { type: "error", error: { type: info.type, message: info.message } },
          { status: info.httpStatus },
        )
      }
      return Response.json(
        { error: { message: info.message, type: info.type, code: info.code } },
        { status: info.httpStatus },
      )
    }

    saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls)
    onComplete?.({ model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, threadId })

    if (parsed.protocol === "responses") {
      const payload = buildResponsesObject({
        id: respId,
        createdAt,
        model: effectiveModel,
        effort: parsed.effort,
        serviceTier: appliedServiceTier,
        status: "completed",
        text,
        reasoningText,
        toolCalls,
        msgItemId: `msg_${crypto.randomBytes(8).toString("hex")}`,
        reasoningItemId: `rs_${crypto.randomBytes(8).toString("hex")}`,
        usage,
      })
      return Response.json(payload)
    }

    if (parsed.protocol === "anthropic") {
      const content = []
      if (reasoningText) content.push({ type: "thinking", thinking: reasoningText })
      if (text || toolCalls.length === 0) content.push({ type: "text", text })
      for (const tc of toolCalls) {
        content.push({
          type: "tool_use",
          id: tc.callId,
          name: tc.name,
          input: tc.argumentsObj || {},
        })
      }
      return Response.json({
        id: msgId,
        type: "message",
        role: "assistant",
        model: effectiveModel,
        content,
        stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens: usage?.inputTokens || 0,
          cache_read_input_tokens: usage?.cachedInputTokens || 0,
          output_tokens: usage?.outputTokens || 0,
        },
      })
    }

    // OpenAI Chat Completions JSON
    return Response.json({
      id: chatId,
      object: "chat.completion",
      created: createdAt,
      model: effectiveModel,
      service_tier: appliedServiceTier || "default",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: toolCalls.length > 0 && !text ? null : text,
            ...(reasoningText ? { reasoning_content: reasoningText } : {}),
            ...(toolCalls.length > 0
              ? {
                  tool_calls: toolCalls.map((tc) => ({
                    id: tc.callId,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: tc.argumentsJson,
                    },
                  })),
                }
              : {}),
          },
          finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: toChatUsage(usage),
    })
  }

  // Streaming SSE mode
  const encoder = new TextEncoder()
  const bodyStream = new ReadableStream({
    async start(controller) {
      const emit = (chunk) => controller.enqueue(encoder.encode(chunk))
      const keepalive = setInterval(() => {
        try {
          emit(": keepalive\n\n")
        } catch {}
      }, 5000)
      let seq = 0
      let text = ""
      let reasoningText = ""
      let fallbackText = ""
      let usage = null
      let effectiveModel = parsed.model
      let appliedServiceTier = parsed.serviceTier || null
      let threadId = null
      const toolCalls = []

      const msgItemId = `msg_${crypto.randomBytes(8).toString("hex")}`
      const reasoningItemId = `rs_${crypto.randomBytes(8).toString("hex")}`
      let reasoningOpened = false
      let reasoningClosed = false
      let textOpened = false
      let textClosed = false
      let nextOutputIndex = 0
      let reasoningOutputIndex = 0
      let textOutputIndex = 0

      // Anthropic block indexes
      let anthropicBlockIndex = 0
      let anthropicThinkingIdx = -1
      let anthropicTextIdx = -1

      const closeTextIfOpen = () => {
        if (!textOpened || textClosed) return
        textClosed = true
        if (parsed.protocol === "responses") {
          emit(
            sse("response.output_text.done", {
              type: "response.output_text.done",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              text,
            }),
          )
          emit(
            sse("response.content_part.done", {
              type: "response.content_part.done",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text, annotations: [] },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: {
                id: msgItemId,
                type: "message",
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text, annotations: [] }],
              },
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicTextIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicTextIdx }))
        }
      }

      const closeReasoningIfOpen = () => {
        if (!reasoningOpened || reasoningClosed) return
        reasoningClosed = true
        if (parsed.protocol === "responses") {
          emit(
            sse("response.reasoning_summary_text.done", {
              type: "response.reasoning_summary_text.done",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              text: reasoningText,
            }),
          )
          emit(
            sse("response.reasoning_summary_part.done", {
              type: "response.reasoning_summary_part.done",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: reasoningText },
            }),
          )
          emit(
            sse("response.output_item.done", {
              type: "response.output_item.done",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: {
                id: reasoningItemId,
                type: "reasoning",
                status: "completed",
                summary: [{ type: "summary_text", text: reasoningText }],
              },
            }),
          )
        } else if (parsed.protocol === "anthropic" && anthropicThinkingIdx >= 0) {
          emit(sse("content_block_stop", { type: "content_block_stop", index: anthropicThinkingIdx }))
        }
      }

      const openReasoningIfNeeded = () => {
        if (reasoningOpened) return
        reasoningOpened = true
        if (parsed.protocol === "responses") {
          reasoningOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: reasoningOutputIndex,
              item: { id: reasoningItemId, type: "reasoning", status: "in_progress", summary: [] },
            }),
          )
          emit(
            sse("response.reasoning_summary_part.added", {
              type: "response.reasoning_summary_part.added",
              sequence_number: seq++,
              item_id: reasoningItemId,
              output_index: reasoningOutputIndex,
              summary_index: 0,
              part: { type: "summary_text", text: "" },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicThinkingIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicThinkingIdx,
              content_block: { type: "thinking", thinking: "" },
            }),
          )
        }
      }

      const openTextIfNeeded = () => {
        if (textOpened) return
        closeReasoningIfOpen()
        textOpened = true
        if (parsed.protocol === "responses") {
          textOutputIndex = nextOutputIndex++
          emit(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              sequence_number: seq++,
              output_index: textOutputIndex,
              item: { id: msgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
            }),
          )
          emit(
            sse("response.content_part.added", {
              type: "response.content_part.added",
              sequence_number: seq++,
              item_id: msgItemId,
              output_index: textOutputIndex,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          anthropicTextIdx = anthropicBlockIndex++
          emit(
            sse("content_block_start", {
              type: "content_block_start",
              index: anthropicTextIdx,
              content_block: { type: "text", text: "" },
            }),
          )
        }
      }

      try {
        // Emit opening envelope immediately so gateways/clients see live SSE headers & start events.
        if (parsed.protocol === "responses") {
          const initial = buildResponsesObject({
            id: respId,
            createdAt,
            model: parsed.model,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "in_progress",
            text: "",
            reasoningText: "",
            msgItemId,
            reasoningItemId,
            usage: null,
          })
          emit(sse("response.created", { type: "response.created", sequence_number: seq++, response: initial }))
          emit(sse("response.in_progress", { type: "response.in_progress", sequence_number: seq++, response: initial }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: parsed.model,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            }),
          )
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_start", {
              type: "message_start",
              message: {
                id: msgId,
                type: "message",
                role: "assistant",
                model: parsed.model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 },
              },
            }),
          )
        }

        for await (const ev of executeAeonChildStream(cred, streamOpts)) {
          if (ev.type === "thread_ready") {
            threadId = ev.threadId
            if ("appliedServiceTier" in ev) appliedServiceTier = ev.appliedServiceTier
          } else if (ev.type === "reasoning_summary_delta" || ev.type === "reasoning_delta") {
            openReasoningIfNeeded()
            reasoningText += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.reasoning_summary_text.delta", {
                  type: "response.reasoning_summary_text.delta",
                  sequence_number: seq++,
                  item_id: reasoningItemId,
                  output_index: reasoningOutputIndex,
                  summary_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  choices: [{ index: 0, delta: { reasoning_content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicThinkingIdx,
                  delta: { type: "thinking_delta", thinking: ev.delta },
                }),
              )
            }
          } else if (ev.type === "text_delta") {
            openTextIfNeeded()
            text += ev.delta
            if (parsed.protocol === "responses") {
              emit(
                sse("response.output_text.delta", {
                  type: "response.output_text.delta",
                  sequence_number: seq++,
                  item_id: msgItemId,
                  output_index: textOutputIndex,
                  content_index: 0,
                  delta: ev.delta,
                }),
              )
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  choices: [{ index: 0, delta: { content: ev.delta }, finish_reason: null }],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: anthropicTextIdx,
                  delta: { type: "text_delta", text: ev.delta },
                }),
              )
            }
          } else if (ev.type === "tool_call") {
            closeReasoningIfOpen()
            closeTextIfOpen()
            const resolved = resolveClientToolCall(ev, parsed.toolMetaMap)
            const itemId = `${resolved.kind === "custom" ? "ctc" : "fc"}_${crypto.randomBytes(8).toString("hex")}`
            const tc = { ...resolved, itemId }
            toolCalls.push(tc)
            if (parsed.protocol === "responses") {
              const outIdx = nextOutputIndex++
              if (tc.kind === "custom") {
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "custom_tool_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      input: "",
                    },
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.delta", {
                    type: "response.custom_tool_call_input.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: tc.customInput,
                  }),
                )
                emit(
                  sse("response.custom_tool_call_input.done", {
                    type: "response.custom_tool_call_input.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    input: tc.customInput,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "custom_tool_call",
                      status: "completed",
                      call_id: tc.callId,
                      name: tc.name,
                      input: tc.customInput,
                    },
                  }),
                )
              } else {
                emit(
                  sse("response.output_item.added", {
                    type: "response.output_item.added",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "function_call",
                      status: "in_progress",
                      call_id: tc.callId,
                      name: tc.name,
                      ...(tc.namespace ? { namespace: tc.namespace } : {}),
                      arguments: "",
                    },
                  }),
                )
                emit(
                  sse("response.function_call_arguments.delta", {
                    type: "response.function_call_arguments.delta",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    delta: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.function_call_arguments.done", {
                    type: "response.function_call_arguments.done",
                    sequence_number: seq++,
                    item_id: itemId,
                    output_index: outIdx,
                    arguments: tc.argumentsJson,
                  }),
                )
                emit(
                  sse("response.output_item.done", {
                    type: "response.output_item.done",
                    sequence_number: seq++,
                    output_index: outIdx,
                    item: {
                      id: itemId,
                      type: "function_call",
                      status: "completed",
                      call_id: tc.callId,
                      name: tc.name,
                      ...(tc.namespace ? { namespace: tc.namespace } : {}),
                      arguments: tc.argumentsJson,
                    },
                  }),
                )
              }
            } else if (parsed.protocol === "chat") {
              emit(
                sse("", {
                  id: chatId,
                  object: "chat.completion.chunk",
                  created: createdAt,
                  model: effectiveModel,
                  service_tier: appliedServiceTier || "default",
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: tc.index,
                            id: tc.callId,
                            type: "function",
                            function: {
                              name: tc.name,
                              arguments: tc.argumentsJson,
                            },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                }),
              )
            } else if (parsed.protocol === "anthropic") {
              const blockIdx = anthropicBlockIndex++
              emit(
                sse("content_block_start", {
                  type: "content_block_start",
                  index: blockIdx,
                  content_block: {
                    type: "tool_use",
                    id: tc.callId,
                    name: tc.name,
                    input: {},
                  },
                }),
              )
              emit(
                sse("content_block_delta", {
                  type: "content_block_delta",
                  index: blockIdx,
                  delta: {
                    type: "input_json_delta",
                    partial_json: tc.argumentsJson,
                  },
                }),
              )
              emit(sse("content_block_stop", { type: "content_block_stop", index: blockIdx }))
            }
          } else if (ev.type === "agent_message_completed" && ev.text) {
            fallbackText = ev.text
          } else if (ev.type === "token_usage") {
            usage = ev.usage
          } else if (ev.type === "turn_completed") {
            usage = ev.usage || usage
            effectiveModel = ev.effectiveModel || effectiveModel
            if ("serviceTier" in ev) appliedServiceTier = ev.serviceTier
            if (ev.error) {
              throw new AsbRpcError(ev.error, {
                codexErrorInfo: ev.errorInfo,
                contextWindowExceeded: ev.contextWindowExceeded,
              })
            }
          }
        }

        // If upstream coalesced text only into itemCompleted without deltas, emit it now.
        if (!text && fallbackText && toolCalls.length === 0) {
          openTextIfNeeded()
          text = fallbackText
          if (parsed.protocol === "responses") {
            emit(
              sse("response.output_text.delta", {
                type: "response.output_text.delta",
                sequence_number: seq++,
                item_id: msgItemId,
                output_index: textOutputIndex,
                content_index: 0,
                delta: text,
              }),
            )
          } else if (parsed.protocol === "chat") {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
              }),
            )
          } else if (parsed.protocol === "anthropic") {
            emit(
              sse("content_block_delta", {
                type: "content_block_delta",
                index: anthropicTextIdx,
                delta: { type: "text_delta", text },
              }),
            )
          }
        }

        closeReasoningIfOpen()
        if (!textOpened && toolCalls.length === 0) openTextIfNeeded()
        closeTextIfOpen()

        saveCompletedConversation(threadId, effectiveModel, appliedServiceTier, text, toolCalls)
        onComplete?.({ model: effectiveModel, serviceTier: appliedServiceTier, usage, text, reasoningText, toolCalls, threadId })

        if (parsed.protocol === "responses") {
          const doneResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "completed",
            text,
            reasoningText,
            toolCalls,
            msgItemId,
            reasoningItemId,
            usage,
          })
          emit(sse("response.completed", { type: "response.completed", sequence_number: seq++, response: doneResp }))
        } else if (parsed.protocol === "chat") {
          emit(
            sse("", {
              id: chatId,
              object: "chat.completion.chunk",
              created: createdAt,
              model: effectiveModel,
              service_tier: appliedServiceTier || "default",
              choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop" }],
            }),
          )
          if (parsed.includeUsage && usage) {
            emit(
              sse("", {
                id: chatId,
                object: "chat.completion.chunk",
                created: createdAt,
                model: effectiveModel,
                choices: [],
                usage: toChatUsage(usage),
              }),
            )
          }
          emit(sse("", "[DONE]"))
        } else if (parsed.protocol === "anthropic") {
          emit(
            sse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null },
              usage: {
                input_tokens: usage?.inputTokens || 0,
                output_tokens: usage?.outputTokens || 0,
              },
            }),
          )
          emit(sse("message_stop", { type: "message_stop" }))
        }
      } catch (err) {
        const info = classifyProtocolError(parsed.protocol, err)
        if (parsed.protocol === "responses") {
          const failedResp = buildResponsesObject({
            id: respId,
            createdAt,
            model: effectiveModel,
            effort: parsed.effort,
            serviceTier: appliedServiceTier,
            status: "failed",
            text,
            reasoningText,
            toolCalls,
            msgItemId,
            reasoningItemId,
            usage,
            error: info.message,
            errorCode: info.code,
          })
          emit(sse("response.failed", { type: "response.failed", sequence_number: seq++, response: failedResp }))
          emit(sse("error", { type: "error", message: info.message, code: info.code }))
        } else if (parsed.protocol === "anthropic") {
          emit(sse("error", { type: "error", error: { type: info.type, message: info.message } }))
        } else {
          emit(sse("", { error: { message: info.message, type: info.type, code: info.code } }))
          emit(sse("", "[DONE]"))
        }
      } finally {
        clearInterval(keepalive)
        controller.close()
      }
    },
  })

  return new Response(bodyStream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}

export function buildModelsListResponse(models) {
  const now = Math.floor(Date.now() / 1000)
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: now,
      owned_by: "codex-aeon",
      display_name: m.name || `ChatGPT Dot · ${m.displayName || m.id}`,
      name: m.name || `ChatGPT Dot · ${m.displayName || m.id}`,
      context_length: m.context || 272000,
      max_output_tokens: m.output || 128000,
      supported_reasoning_efforts: m.efforts || ["low", "medium", "high", "xhigh", "max"],
      supported_service_tiers: m.serviceTiers || ["fast"],
    })),
  }
}
