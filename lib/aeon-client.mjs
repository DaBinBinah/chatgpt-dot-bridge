import crypto from "node:crypto"
import {
  ASB_GRPC_URL,
  CHATGPT_WHAM_USAGE_URL,
  CODEX_ORIGINATOR,
  CODEX_PRODUCT_SKU,
  CODEX_USER_AGENT,
  DEFAULT_MODELS,
  DISPLAY_PREFIX,
  RPC_METHODS,
  normalizeEffort,
  normalizeServiceTier,
} from "./constants.mjs"
import { extractTokenMeta, sanitizeUpstreamAccountId } from "./auth.mjs"

export function credPrincipalKey(cred) {
  if (!cred || typeof cred !== "object") return "anon"
  const meta = extractTokenMeta(cred.accessToken, cred.idToken, cred.accountId)
  const accountId = meta.accountId || sanitizeUpstreamAccountId(cred.accountId)
  const userId = String(cred.userId || meta.userId || "").trim()
  const email = String(cred.email || meta.email || "").trim().toLowerCase()
  if (userId) {
    return `u:${accountId}\0${userId}`
  }
  if (accountId || email) {
    return `a:${accountId}\0${email}`
  }
  const tok = String(cred.accessToken || "").trim()
  if (!tok) return "empty"
  return `tok:${crypto.createHash("sha256").update(tok).digest("hex").slice(0, 16)}`
}

export function isThreadAccessOrMissingError(err) {
  if (!err) return false
  const status = Number(err.httpStatus || 0)
  if (status === 403 || status === 404) return true
  const msg = String(err.message || "").toLowerCase()
  return (
    msg.includes("thread access denied") ||
    msg.includes("thread not found") ||
    msg.includes("is archived") ||
    msg.includes("unknown thread")
  )
}

export function extractCodexErrorInfo(errObj) {
  if (!errObj || typeof errObj !== "object") return ""
  const info = errObj.codexErrorInfo ?? errObj.codex_error_info ?? errObj.errorInfo
  if (typeof info === "string") return info
  if (info && typeof info === "object") {
    const keys = Object.keys(info)
    if (keys.length > 0) return keys[0]
  }
  return ""
}

export function isContextWindowExceededError(errOrMsg, codexErrorInfo = "") {
  const info = String(
    codexErrorInfo ||
      (errOrMsg && typeof errOrMsg === "object"
        ? errOrMsg.codexErrorInfo || extractCodexErrorInfo(errOrMsg.body?.error || errOrMsg.body)
        : "") ||
      "",
  ).toLowerCase()
  if (
    info === "contextwindowexceeded" ||
    info === "context_window_exceeded" ||
    info === "context_length_exceeded"
  ) {
    return true
  }
  const msg = String(typeof errOrMsg === "string" ? errOrMsg : errOrMsg?.message || "").toLowerCase()
  return (
    msg.includes("ran out of room in the model's context window") ||
    msg.includes("context_length_exceeded") ||
    msg.includes("context_window_exceeded") ||
    msg.includes("context window exceeded") ||
    msg.includes("maximum context length") ||
    msg.includes("prompt is too long") ||
    msg.includes("input is too long")
  )
}

export class AsbRpcError extends Error {
  constructor(message, { code, httpStatus, body, signIn, codexErrorInfo, contextWindowExceeded } = {}) {
    super(message)
    this.name = "AsbRpcError"
    this.code = code
    this.httpStatus = httpStatus
    this.body = body
    if (signIn) this.signIn = signIn
    if (codexErrorInfo) this.codexErrorInfo = codexErrorInfo
    if (contextWindowExceeded || isContextWindowExceededError(message, codexErrorInfo)) {
      this.contextWindowExceeded = true
    }
  }
}

export function buildAsbHeaders(cred, accept = "application/json") {
  if (!cred?.accessToken) {
    const err = new Error("ChatGPT Dot is not signed in (missing ChatGPT access_token)")
    err.signIn = "expired"
    throw err
  }
  const meta = extractTokenMeta(cred.accessToken, cred.idToken, cred.accountId)
  const accountId = meta.accountId || sanitizeUpstreamAccountId(cred.accountId)
  const isFedramp = cred.isFedramp === true || meta.isFedramp === true
  const headers = {
    "Content-Type": "application/json",
    Accept: accept,
    Authorization: `Bearer ${cred.accessToken}`,
    "X-OpenAI-Product-Sku": CODEX_PRODUCT_SKU,
    originator: CODEX_ORIGINATOR,
    "User-Agent": CODEX_USER_AGENT,
  }
  if (accountId) {
    headers["ChatGPT-Account-Id"] = accountId
  }
  if (isFedramp) {
    headers["X-OpenAI-Fedramp"] = "true"
  }
  return headers
}

export async function callAsbUnary(method, request, cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await fetchImpl(grpcUrl, {
    method: "POST",
    headers: buildAsbHeaders(cred, "application/json"),
    body: JSON.stringify({ method, request: request ?? {} }),
    signal,
    redirect: "error",
  })

  const rawText = await res.text()
  let parsed = null
  try {
    parsed = rawText ? JSON.parse(rawText) : {}
  } catch {
    parsed = null
  }

  if (!res.ok) {
    const msg = parsed?.message || parsed?.detail || parsed?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`
    const signIn = res.status === 401 ? "expired" : undefined
    throw new AsbRpcError(`ASB ${method} failed (HTTP ${res.status}): ${msg}`, {
      code: parsed?.code,
      httpStatus: res.status,
      body: parsed ?? rawText,
      signIn,
    })
  }

  if (parsed && typeof parsed === "object" && "code" in parsed && "message" in parsed && !("thread" in parsed) && !("data" in parsed)) {
    throw new AsbRpcError(`ASB ${method} RPC error (${parsed.code}): ${parsed.message}`, {
      code: parsed.code,
      httpStatus: res.status,
      body: parsed,
    })
  }

  return parsed ?? {}
}

export async function listLiveModels(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_MODELS, { limit: 100 }, cred, { fetchImpl, signal, grpcUrl })
  const values = res?.data?.values
  if (!Array.isArray(values) || values.length === 0) return []

  const defaultsById = new Map(DEFAULT_MODELS.map((m) => [m.id, m]))
  return values
    .filter((m) => m && !m.hidden && (m.id || m.model))
    .map((m) => {
      const id = String(m.id || m.model)
      const fallback = defaultsById.get(id)
      const displayName = String(m.displayName || fallback?.displayName || id)
      const efforts = Array.isArray(m.supportedReasoningEfforts?.values)
        ? m.supportedReasoningEfforts.values
            .map((e) => e?.reasoningEffort)
            .filter((x) => typeof x === "string" && x)
        : fallback?.efforts || ["low", "medium", "high", "xhigh", "max"]
      const modalities = Array.isArray(m.inputModalities?.values) ? m.inputModalities.values : null
      const image = modalities ? modalities.some((x) => String(x).includes("IMAGE")) : (fallback?.image ?? true)
      const rawTiers = [
        ...(Array.isArray(m.additionalSpeedTiers?.values) ? m.additionalSpeedTiers.values : []),
        ...(Array.isArray(m.serviceTiers?.values) ? m.serviceTiers.values.map((t) => t?.id) : []),
      ]
      const serviceTiers = [...new Set(rawTiers.map((t) => normalizeServiceTier(t, null)).filter(Boolean))]
      const familyMatch = id.match(/^gpt-([0-9]+(?:\.[0-9]+)?)/i)
      return {
        id,
        displayName,
        name: `${DISPLAY_PREFIX}${displayName}`,
        description: String(m.description || ""),
        context: fallback?.context || 272000,
        output: fallback?.output || 128000,
        efforts: efforts.length ? efforts : ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: normalizeEffort(m.defaultReasoningEffort, fallback?.defaultEffort || "medium"),
        serviceTiers: serviceTiers.length ? serviceTiers : ["fast"],
        family: fallback?.family || (familyMatch ? familyMatch[1] : "other"),
        latest: fallback?.latest ?? false,
        image,
      }
    })
}

export async function readAccountRateLimits(cred, { fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.READ_RATE_LIMITS, {}, cred, { fetchImpl, signal, grpcUrl })
  const rl = res?.rateLimits || res?.rateLimitsByLimitId?.values?.codex || null
  if (!rl) return null
  return rl
}

export async function readWhamUsage(cred, { fetchImpl = fetch, signal } = {}) {
  const meta = extractTokenMeta(cred?.accessToken, cred?.idToken, cred?.accountId)
  const accountId = meta.accountId || sanitizeUpstreamAccountId(cred?.accountId)
  const isFedramp = cred?.isFedramp === true || meta.isFedramp === true
  const res = await fetchImpl(CHATGPT_WHAM_USAGE_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${cred.accessToken}`,
      ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
      ...(isFedramp ? { "X-OpenAI-Fedramp": "true" } : {}),
      originator: CODEX_ORIGINATOR,
      "User-Agent": CODEX_USER_AGENT,
    },
    signal,
  })
  if (!res.ok) return null
  return res.json().catch(() => null)
}

export async function listThreads(cred, { limit = 20, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  const res = await callAsbUnary(RPC_METHODS.LIST_THREADS, { limit }, cred, { fetchImpl, signal, grpcUrl })
  if (Array.isArray(res?.data?.values)) return res.data.values
  if (Array.isArray(res?.data)) return res.data
  return []
}

export function extractServerRequestId(idObj) {
  if (typeof idObj === "string") return idObj
  if (idObj && typeof idObj === "object") {
    if (typeof idObj.string === "string" && idObj.string) return idObj.string
    if (idObj.integer !== undefined && idObj.integer !== null) return String(idObj.integer)
  }
  return ""
}

export function sanitizeToolCallId(raw) {
  const s = String(raw || "").trim()
  if (!s) return `call_${crypto.randomBytes(12).toString("hex")}`
  const cleaned = s.replace(/[^a-zA-Z0-9_-]/g, "_")
  return cleaned.slice(0, 128) || `call_${crypto.randomBytes(12).toString("hex")}`
}

export function normalizeToolOutputItems(content) {
  const items = []
  if (typeof content === "string") {
    items.push({ inputText: { text: content } })
    return items
  }
  if (Array.isArray(content)) {
    const texts = []
    for (const part of content) {
      if (!part) continue
      if (typeof part === "string") {
        texts.push(part)
      } else if (typeof part.text === "string" && (!part.type || part.type === "text" || part.type === "input_text" || part.type === "output_text")) {
        texts.push(part.text)
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "input_image" && part.image_url) {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
        if (url) items.push({ inputImage: { imageUrl: url } })
      } else if (part.type === "image" && part.source?.type === "base64" && part.source?.data) {
        const mt = part.source.media_type || "image/png"
        items.push({ inputImage: { imageUrl: `data:${mt};base64,${part.source.data}` } })
      } else {
        texts.push(JSON.stringify(part))
      }
    }
    if (texts.length > 0) {
      items.unshift({ inputText: { text: texts.join("\n") } })
    }
  } else if (content !== null && content !== undefined) {
    items.push({ inputText: { text: JSON.stringify(content) } })
  }
  if (items.length === 0) {
    items.push({ inputText: { text: "" } })
  }
  return items
}

export async function respondDynamicToolCall(
  cred,
  { threadId, requestId, content, success = true, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  return callAsbUnary(
    RPC_METHODS.RESPOND_SERVER_REQUEST,
    {
      threadId,
      requestId: String(requestId),
      result: {
        dynamicToolCallResponse: {
          contentItems: { values: normalizeToolOutputItems(content) },
          success: Boolean(success),
        },
      },
    },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function rejectServerRequest(
  cred,
  { threadId, requestId, message = "Unsupported server request in stateless proxy", code = -32601, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL },
) {
  if (!threadId || !requestId) return
  try {
    await callAsbUnary(
      RPC_METHODS.RESPOND_SERVER_REQUEST,
      {
        threadId,
        requestId: String(requestId),
        error: { code, message },
      },
      cred,
      { fetchImpl, signal, grpcUrl },
    )
  } catch {
    // Best-effort rejection to avoid turn deadlock.
  }
}

export async function prewarmAeonChild(
  cred,
  {
    model = "gpt-6.2-sol",
    serviceTier,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    sandbox = "SANDBOX_MODE_DANGER_FULL_ACCESS",
    approvalPolicy = "ASK_FOR_APPROVAL_STRING_NEVER",
    disableApps = true,
    ephemeral = true,
    threadSource = "aeon_child",
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
  } = {},
) {
  const tier = normalizeServiceTier(serviceTier, null)
  const req = {
    ephemeral,
    threadSource,
    model,
    deferredEnvironment: true,
    enableTokenUsageProjection: true,
  }
  if (tier) req.serviceTier = { string: tier }
  if (sandbox) req.sandbox = sandbox
  if (approvalPolicy) req.approvalPolicy = { string: approvalPolicy }
  if (disableApps) {
    req.config = { features: { flags: { apps: false } } }
  }
  if (Array.isArray(dynamicTools) && dynamicTools.length > 0) {
    req.dynamicTools = { values: dynamicTools }
  }
  if (developerInstructions) req.developerInstructions = String(developerInstructions)
  if (baseInstructions) req.baseInstructions = String(baseInstructions)

  const res = await callAsbUnary(RPC_METHODS.PREWARM, req, cred, { fetchImpl, signal, grpcUrl })
  const threadId = res?.thread?.id
  if (!threadId) {
    throw new AsbRpcError("ASB ThreadService/Prewarm returned no thread.id", { body: res })
  }
  let appliedServiceTier = tier
  if (res?.serviceTier && typeof res.serviceTier === "object") {
    if (typeof res.serviceTier.string === "string" && res.serviceTier.string.trim()) {
      appliedServiceTier = normalizeServiceTier(res.serviceTier.string, null)
    } else if ("null" in res.serviceTier) {
      appliedServiceTier = null
    }
  }
  return { threadId, thread: res.thread, appliedServiceTier, raw: res }
}

export async function resumeThread(cred, threadId, { wait = true, sharedAccess = false, fetchImpl = fetch, signal, grpcUrl = ASB_GRPC_URL } = {}) {
  return callAsbUnary(
    RPC_METHODS.RESUME,
    { threadId, wait, sharedAccess },
    cred,
    { fetchImpl, signal, grpcUrl },
  )
}

export async function interruptTurn(cred, threadId, turnId, { fetchImpl = fetch, grpcUrl = ASB_GRPC_URL } = {}) {
  if (!threadId || !turnId) return
  try {
    await callAsbUnary(RPC_METHODS.INTERRUPT_TURN, { threadId, turnId }, cred, { fetchImpl, grpcUrl })
  } catch {
    // Best-effort cancellation cleanup.
  }
}

/**
 * Parses an application/x-ndjson ReadableStream from ThreadService/Attach
 * into decoded ASB stream envelope objects.
 */
export async function* iterNdjsonEnvelopes(body, { maxLineBytes = 4 * 1024 * 1024 } = {}) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buf = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (value) {
        buf += decoder.decode(value, { stream: !done })
        if (buf.length > maxLineBytes) {
          throw new Error(`ASB NDJSON line exceeded ${maxLineBytes} bytes`)
        }
      } else if (done) {
        buf += decoder.decode()
      }

      let nl
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        yield JSON.parse(line)
      }

      if (done) {
        const tail = buf.trim()
        if (tail) yield JSON.parse(tail)
        return
      }
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}

/**
 * Manages clean prewarmed standby aeon_child threads + stateful responseId -> threadId chains.
 * Standby threads are unused (0 turns), guaranteeing zero cross-conversation leakage.
 */
export class AeonChildSessionManager {
  constructor({
    maxStandby = 2,
    standbyTtlMs = 4 * 60 * 1000,
    maxChains = 200,
    pendingTtlMs = 10 * 60 * 1000,
    convTtlMs = 15 * 60 * 1000,
    maxConvThreads = 100,
  } = {}) {
    this.maxStandby = maxStandby
    this.standbyTtlMs = standbyTtlMs
    this.maxChains = maxChains
    this.pendingTtlMs = pendingTtlMs
    this.convTtlMs = convTtlMs
    this.maxConvThreads = maxConvThreads
    this.standby = [] // { key, threadId, appliedServiceTier, createdAt }
    this.chains = new Map() // responseId -> { threadId, model, updatedAt }
    this.replenishing = new Set()
    this.pendingTurns = new Map() // threadId -> PendingTurn
    this.pendingByCallId = new Map() // clientCallId -> PendingTurn
    this.convThreads = new Map() // prefixHash -> { threadId, accountId, model, appliedServiceTier, updatedAt, inFlight }
    this._epoch = 0
  }

  _key(cred, model, devInstructions = "", serviceTier = "") {
    const h = crypto
      .createHash("sha256")
      .update(`${credPrincipalKey(cred)}\0${model}\0${serviceTier || ""}\0${devInstructions || ""}`)
      .digest("hex")
      .slice(0, 16)
    return h
  }

  clear() {
    this._epoch++
    this.standby = []
    this.chains.clear()
    this.pendingTurns.clear()
    this.pendingByCallId.clear()
    this.convThreads.clear()
  }

  _prune() {
    const now = Date.now()
    this.standby = this.standby.filter((x) => now - x.createdAt < this.standbyTtlMs)
    if (this.chains.size > this.maxChains) {
      const oldest = [...this.chains.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k] of oldest.slice(0, this.chains.size - this.maxChains)) {
        this.chains.delete(k)
      }
    }
    for (const [tid, pending] of this.pendingTurns.entries()) {
      if (!pending.inFlight && now - pending.updatedAt > this.pendingTtlMs) {
        this.clearPendingTurn(tid)
      }
    }
    for (const [hash, entry] of this.convThreads.entries()) {
      if (!entry.inFlight && now - entry.updatedAt > this.convTtlMs) {
        this.convThreads.delete(hash)
      }
    }
    if (this.convThreads.size > this.maxConvThreads) {
      const oldest = [...this.convThreads.entries()]
        .filter(([, v]) => !v.inFlight)
        .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      for (const [k] of oldest.slice(0, Math.max(0, this.convThreads.size - this.maxConvThreads))) {
        this.convThreads.delete(k)
      }
    }
  }

  getChain(responseId, cred = null) {
    if (!responseId) return null
    const entry = this.chains.get(String(responseId)) || null
    if (!entry) return null
    if (cred && entry.principalKey && entry.principalKey !== credPrincipalKey(cred)) {
      return null
    }
    return entry
  }

  saveChain(responseId, threadId, model, cred = null) {
    if (!responseId || !threadId) return
    this.chains.set(String(responseId), {
      threadId,
      model,
      principalKey: cred ? credPrincipalKey(cred) : "",
      updatedAt: Date.now(),
    })
    this._prune()
  }

  deleteChain(responseId) {
    if (!responseId) return
    this.chains.delete(String(responseId))
  }

  registerPendingToolCalls({ cred, threadId, turnId, model, appliedServiceTier, calls, answeredRequestIds, toolMetaMap }) {
    if (!threadId || !Array.isArray(calls) || calls.length === 0) return null
    const existing = this.pendingTurns.get(threadId)
    const pending = existing || {
      threadId,
      turnId: turnId || "",
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      credAccountId: sanitizeUpstreamAccountId(cred?.accountId),
      principalKey: cred ? credPrincipalKey(cred) : "",
      calls: new Map(),
      answeredRequestIds: new Set(),
      toolMetaMap: toolMetaMap || null,
      inFlight: false,
      updatedAt: Date.now(),
    }
    pending.turnId = turnId || pending.turnId
    pending.model = model || pending.model
    pending.appliedServiceTier = appliedServiceTier ?? pending.appliedServiceTier
    if (cred) pending.principalKey = credPrincipalKey(cred)
    if (toolMetaMap && toolMetaMap.size > 0) pending.toolMetaMap = toolMetaMap
    pending.inFlight = false
    pending.updatedAt = Date.now()
    if (answeredRequestIds) {
      for (const rid of answeredRequestIds) pending.answeredRequestIds.add(rid)
    }
    for (const c of calls) {
      pending.calls.set(c.callId, {
        callId: c.callId,
        requestId: c.requestId,
        name: c.name,
        answered: false,
      })
      this.pendingByCallId.set(c.callId, pending)
    }
    this.pendingTurns.set(threadId, pending)
    this._prune()
    return pending
  }

  matchPendingToolResults(cred, toolResults) {
    this._prune()
    if (!Array.isArray(toolResults) || toolResults.length === 0) return null
    const reqPrincipal = credPrincipalKey(cred)
    for (let i = toolResults.length - 1; i >= 0; i--) {
      const cid = String(toolResults[i]?.callId || "")
      if (!cid) continue
      const pending = this.pendingByCallId.get(cid)
      if (!pending || pending.inFlight) continue
      if (pending.principalKey && pending.principalKey !== reqPrincipal) continue
      const callEntry = pending.calls.get(cid)
      if (callEntry && !callEntry.answered) {
        return pending
      }
    }
    return null
  }

  clearPendingTurn(threadId) {
    const pending = this.pendingTurns.get(threadId)
    if (!pending) return
    for (const cid of pending.calls.keys()) {
      if (this.pendingByCallId.get(cid) === pending) {
        this.pendingByCallId.delete(cid)
      }
    }
    this.pendingTurns.delete(threadId)
  }

  checkoutConversationThread(cred, prefixHash) {
    this._prune()
    if (!prefixHash) return null
    const entry = this.convThreads.get(prefixHash)
    if (!entry || entry.inFlight) return null
    const reqPrincipal = credPrincipalKey(cred)
    if (entry.principalKey && entry.principalKey !== reqPrincipal) return null
    if (!entry.principalKey && entry.accountId && cred?.accountId && entry.accountId !== sanitizeUpstreamAccountId(cred.accountId)) {
      return null
    }
    entry.inFlight = true
    entry.updatedAt = Date.now()
    return entry
  }

  saveConversationThread(prefixHash, { threadId, accountId, principalKey, cred, model, appliedServiceTier }) {
    if (!prefixHash || !threadId) return
    const cleanAcct = sanitizeUpstreamAccountId(accountId)
    const pk = principalKey || (cred ? credPrincipalKey(cred) : cleanAcct ? `a:${cleanAcct}\0` : "")
    this.convThreads.set(prefixHash, {
      threadId,
      accountId: cleanAcct,
      principalKey: pk,
      model: model || "",
      appliedServiceTier: appliedServiceTier ?? null,
      updatedAt: Date.now(),
      inFlight: false,
    })
    this._prune()
  }

  releaseConversationThread(prefixHash, { drop = false } = {}) {
    if (!prefixHash) return
    const entry = this.convThreads.get(prefixHash)
    if (!entry) return
    if (drop) this.convThreads.delete(prefixHash)
    else {
      entry.inFlight = false
      entry.updatedAt = Date.now()
    }
  }

  async _prewarmFresh(
    cred,
    { model, serviceTier, developerInstructions, baseInstructions, dynamicTools, fetchImpl, signal, grpcUrl },
  ) {
    try {
      const pre = await prewarmAeonChild(cred, {
        model,
        serviceTier,
        developerInstructions,
        baseInstructions,
        dynamicTools,
        fetchImpl,
        signal,
        grpcUrl,
      })
      return { ...pre, relaxedSandbox: false }
    } catch (err) {
      if (err?.httpStatus === 403 && !signal?.aborted) {
        const pre = await prewarmAeonChild(cred, {
          model,
          serviceTier,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          sandbox: null,
          approvalPolicy: null,
          fetchImpl,
          signal,
          grpcUrl,
        })
        return { ...pre, relaxedSandbox: true }
      }
      throw err
    }
  }

  async acquireThread(
    cred,
    {
      model,
      serviceTier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool = true,
      previousResponseId,
      fetchImpl = fetch,
      signal,
      grpcUrl = ASB_GRPC_URL,
    },
  ) {
    this._prune()
    const tier = normalizeServiceTier(serviceTier, null)
    const hasTools = Array.isArray(dynamicTools) && dynamicTools.length > 0
    if (previousResponseId) {
      const existing = this.getChain(previousResponseId, cred)
      if (existing) {
        try {
          await resumeThread(cred, existing.threadId, { wait: true, fetchImpl, signal, grpcUrl })
          return { threadId: existing.threadId, reused: true, chained: true, appliedServiceTier: tier, relaxedSandbox: false }
        } catch (err) {
          if (isThreadAccessOrMissingError(err)) {
            this.deleteChain(previousResponseId)
          } else {
            return { threadId: existing.threadId, reused: true, chained: true, appliedServiceTier: tier, relaxedSandbox: false }
          }
        }
      }
    }

    const canStandby = warmPool && !baseInstructions && !hasTools
    const key = this._key(cred, model, developerInstructions, tier || "")
    if (canStandby) {
      const idx = this.standby.findIndex((x) => x.key === key)
      if (idx >= 0) {
        const picked = this.standby.splice(idx, 1)[0]
        this._replenishAsync(cred, { model, serviceTier: tier, developerInstructions, fetchImpl, grpcUrl })
        return {
          threadId: picked.threadId,
          reused: true,
          chained: false,
          appliedServiceTier: picked.appliedServiceTier ?? tier,
          relaxedSandbox: Boolean(picked.relaxedSandbox),
        }
      }
    }

    const pre = await this._prewarmFresh(cred, {
      model,
      serviceTier: tier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      fetchImpl,
      signal,
      grpcUrl,
    })

    if (canStandby) {
      this._replenishAsync(cred, { model, serviceTier: tier, developerInstructions, fetchImpl, grpcUrl })
    }

    return {
      threadId: pre.threadId,
      reused: false,
      chained: false,
      appliedServiceTier: pre.appliedServiceTier,
      relaxedSandbox: pre.relaxedSandbox,
    }
  }

  _replenishAsync(cred, { model, serviceTier, developerInstructions, fetchImpl, grpcUrl }) {
    const tier = normalizeServiceTier(serviceTier, null)
    const key = this._key(cred, model, developerInstructions, tier || "")
    if (this.replenishing.has(key)) return
    if (this.standby.filter((x) => x.key === key).length >= 1) return
    if (this.standby.length >= this.maxStandby) return

    const epoch = this._epoch
    this.replenishing.add(key)
    this._prewarmFresh(cred, {
      model,
      serviceTier: tier,
      developerInstructions,
      fetchImpl,
      grpcUrl,
    })
      .then((res) => {
        if (epoch !== this._epoch) return
        this._prune()
        if (this.standby.length < this.maxStandby) {
          this.standby.push({
            key,
            threadId: res.threadId,
            appliedServiceTier: res.appliedServiceTier,
            relaxedSandbox: res.relaxedSandbox,
            createdAt: Date.now(),
          })
        }
      })
      .catch(() => {})
      .finally(() => {
        this.replenishing.delete(key)
      })
  }
}

export const defaultSessionManager = new AeonChildSessionManager()

/**
 * Full end-to-end streaming execution on an aeon_child thread:
 *   - Tool-call continuation path: Attach -> ThreadService/RespondServerRequest (resumes parked turn)
 *   - Standard turn path: Prewarm/Resume -> ThreadService/Attach (application/x-ndjson) -> ThreadService/AddUserMessage
 * Yields normalized events (deltas, native dynamic tool calls, usage, turn_completed).
 */
export async function* executeAeonChildStream(
  cred,
  {
    model = "gpt-6.2-sol",
    effort = "medium",
    serviceTier,
    inputItems,
    latestInputItems,
    developerInstructions,
    baseInstructions,
    dynamicTools,
    toolMetaMap,
    toolResults,
    conversationPrefixHash,
    outputSchema,
    reasoningSummary = true,
    warmPool = true,
    previousResponseId,
    threadId: explicitThreadId,
    toolCallSettleMs = 250,
    sessionManager = defaultSessionManager,
    fetchImpl = fetch,
    signal,
    grpcUrl = ASB_GRPC_URL,
    onDebugEvent,
  },
) {
  if ((!Array.isArray(inputItems) || inputItems.length === 0) && (!Array.isArray(toolResults) || toolResults.length === 0)) {
    throw new Error("AddUserMessage requires at least one input item")
  }

  const startedAt = Date.now()
  const requestedServiceTier = normalizeServiceTier(serviceTier, null)

  async function openAttach(tid, ctl) {
    const attachRes = await fetchImpl(grpcUrl, {
      method: "POST",
      headers: buildAsbHeaders(cred, "application/x-ndjson"),
      body: JSON.stringify({
        method: RPC_METHODS.ATTACH,
        request: { threadId: tid },
      }),
      signal: ctl.signal,
      redirect: "error",
    })

    if (!attachRes.ok) {
      const errText = await attachRes.text().catch(() => "")
      throw new AsbRpcError(`ASB ThreadService/Attach failed (HTTP ${attachRes.status}): ${errText.slice(0, 300)}`, {
        httpStatus: attachRes.status,
        body: errText,
        signIn: attachRes.status === 401 ? "expired" : undefined,
      })
    }

    const ct = (attachRes.headers.get("content-type") || "").split(";")[0].trim().toLowerCase()
    if (ct !== "application/x-ndjson" || !attachRes.body) {
      throw new AsbRpcError(`ASB ThreadService/Attach expected application/x-ndjson, got ${ct || "empty"}`, {
        httpStatus: attachRes.status,
      })
    }
    return attachRes
  }

  // Shared NDJSON envelope pump supporting both notifications and native dynamicToolCall serverRequests.
  async function* pumpAttachStream({ attachRes, attachCtl, threadId, turnIdRef, appliedServiceTier, answeredRequestIds, activeToolMetaMap }) {
    let latestUsage = null
    let reroutedModel = null
    let completed = false
    let parkedForTools = false
    const collectedToolCalls = []
    const seenNewReqIds = new Set()
    let settleTimer = null

    const clearSettle = () => {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }

    const schedulePark = () => {
      clearSettle()
      parkedForTools = true
      const delay = Math.max(0, Number(toolCallSettleMs) || 0)
      if (delay === 0) {
        attachCtl.abort()
      } else {
        settleTimer = setTimeout(() => {
          settleTimer = null
          attachCtl.abort()
        }, delay)
      }
    }

    try {
      for await (const env of iterNdjsonEnvelopes(attachRes.body)) {
        if (onDebugEvent) {
          try {
            onDebugEvent(env)
          } catch {}
        }

        if (env && typeof env === "object" && "error" in env) {
          const msg = env.error?.message || "ASB stream error"
          throw new AsbRpcError(msg, { code: env.error?.code, body: env.error })
        }

        // Native ServerRequest handling (dynamicTools -> itemToolCall)
        const sr = env?.result?.serverRequest
        if (sr && typeof sr === "object") {
          if (sr.itemToolCall) {
            const tc = sr.itemToolCall
            const reqId = extractServerRequestId(tc.id)
            if (reqId && (answeredRequestIds.has(reqId) || seenNewReqIds.has(reqId))) {
              continue
            }
            if (reqId) seenNewReqIds.add(reqId)
            const p = tc.params || {}
            if (p.turnId && !turnIdRef.value) turnIdRef.value = p.turnId
            const callId = sanitizeToolCallId(p.callId || reqId)
            const name = String(p.tool || "")
            const rawArgs = p.arguments
            let argumentsObj = {}
            let argumentsJson = "{}"
            if (typeof rawArgs === "string") {
              argumentsJson = rawArgs
              try {
                const parsed = JSON.parse(rawArgs)
                argumentsObj = parsed && typeof parsed === "object" ? parsed : {}
              } catch {
                argumentsObj = {}
              }
            } else if (rawArgs && typeof rawArgs === "object") {
              argumentsObj = rawArgs
              argumentsJson = JSON.stringify(rawArgs)
            }
            const toolCallEv = {
              type: "tool_call",
              index: collectedToolCalls.length,
              callId,
              requestId: reqId,
              name,
              namespace: p.namespace || "",
              argumentsObj,
              argumentsJson,
              toolMetaMap: activeToolMetaMap || null,
              threadId,
              turnId: p.turnId || turnIdRef.value || "",
            }
            collectedToolCalls.push(toolCallEv)
            yield toolCallEv
            schedulePark()
            continue
          }

          // Reject unexpected non-dynamic-tool approval requests so the cloud turn never hangs.
          const otherKey = Object.keys(sr)[0]
          const otherReqId = extractServerRequestId(sr[otherKey]?.id)
          if (otherReqId && !answeredRequestIds.has(otherReqId)) {
            answeredRequestIds.add(otherReqId)
            rejectServerRequest(cred, {
              threadId,
              requestId: otherReqId,
              message: "Use the provided client dynamic tools instead of built-in cloud sandbox tools.",
              fetchImpl,
              grpcUrl,
            }).catch(() => {})
          }
          continue
        }

        const notif = env?.result?.notification
        if (!notif || typeof notif !== "object") continue

        if (notif.error?.params) {
          const ep = notif.error.params
          const msg = ep.error?.message || ep.message || "Cloud turn error"
          const codexErrorInfo = extractCodexErrorInfo(ep.error || ep)
          const contextWindowExceeded = isContextWindowExceededError(msg, codexErrorInfo)
          yield { type: "error", message: msg, errorInfo: codexErrorInfo || null, contextWindowExceeded, raw: ep }
          if (!ep.willRetry) {
            throw new AsbRpcError(msg, { body: ep, codexErrorInfo, contextWindowExceeded })
          }
          continue
        }

        if (notif.turnStarted?.params) {
          const p = notif.turnStarted.params
          const tid = p.turn?.id || turnIdRef.value
          if (!turnIdRef.value && tid) turnIdRef.value = tid
          if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
          yield { type: "turn_started", threadId, turnId: turnIdRef.value, turn: p.turn }
          continue
        }

        if (notif.modelRerouted?.params) {
          const p = notif.modelRerouted.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          reroutedModel = p.toModel || reroutedModel
          yield {
            type: "model_rerouted",
            fromModel: p.fromModel || model,
            toModel: p.toModel || "",
            reason: p.reason || "",
          }
          continue
        }

        if (notif.itemReasoningSummaryPartAdded?.params) {
          const p = notif.itemReasoningSummaryPartAdded.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          yield {
            type: "reasoning_summary_part_added",
            itemId: p.itemId || "",
            summaryIndex: Number(p.summaryIndex || 0),
          }
          continue
        }

        if (notif.itemReasoningSummaryTextDelta?.params) {
          const p = notif.itemReasoningSummaryTextDelta.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (typeof p.delta === "string" && p.delta.length > 0) {
            yield {
              type: "reasoning_summary_delta",
              delta: p.delta,
              itemId: p.itemId || "",
              summaryIndex: Number(p.summaryIndex || 0),
            }
          }
          continue
        }

        if (notif.itemReasoningTextDelta?.params) {
          const p = notif.itemReasoningTextDelta.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (typeof p.delta === "string" && p.delta.length > 0) {
            yield {
              type: "reasoning_delta",
              delta: p.delta,
              itemId: p.itemId || "",
              contentIndex: Number(p.contentIndex || 0),
            }
          }
          continue
        }

        if (notif.itemAgentMessageDelta?.params) {
          const p = notif.itemAgentMessageDelta.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (typeof p.delta === "string" && p.delta.length > 0) {
            yield {
              type: "text_delta",
              delta: p.delta,
              itemId: p.itemId || "",
            }
          }
          continue
        }

        if (notif.itemCompleted?.params) {
          const p = notif.itemCompleted.params
          if (turnIdRef.value && p.turnId && p.turnId !== turnIdRef.value) continue
          if (p.item?.agentMessage) {
            yield {
              type: "agent_message_completed",
              itemId: p.item.agentMessage.id || "",
              text: p.item.agentMessage.text || "",
              phase: p.item.agentMessage.phase || null,
            }
          }
          continue
        }

        if (notif.threadTokenUsageUpdated?.params) {
          const last = notif.threadTokenUsageUpdated.params.tokenUsage?.last
          if (last) {
            latestUsage = {
              inputTokens: Number(last.inputTokens || 0),
              cachedInputTokens: Number(last.cachedInputTokens || 0),
              cacheWriteInputTokens: Number(last.cacheWriteInputTokens || 0),
              outputTokens: Number(last.outputTokens || 0),
              reasoningOutputTokens: Number(last.reasoningOutputTokens || 0),
              totalTokens:
                Number(last.totalTokens || 0) ||
                Number(last.inputTokens || 0) + Number(last.outputTokens || 0),
            }
            yield { type: "token_usage", usage: latestUsage }
          }
          continue
        }

        if (notif.turnCompleted?.params) {
          const p = notif.turnCompleted.params
          const tid = p.turn?.id
          if (turnIdRef.value && tid && tid !== turnIdRef.value) continue
          completed = true
          clearSettle()
          const turnError = p.turn?.error?.message || null
          const turnErrorInfo = extractCodexErrorInfo(p.turn?.error)
          const contextWindowExceeded = Boolean(turnError && isContextWindowExceededError(turnError, turnErrorInfo))
          yield {
            type: "turn_completed",
            threadId,
            turnId: tid || turnIdRef.value,
            status: p.turn?.status || "TURN_STATUS_COMPLETED",
            stopReason: collectedToolCalls.length > 0 ? "tool_calls" : "stop",
            toolCalls: collectedToolCalls,
            durationMs: Number(p.turn?.durationMs || Date.now() - startedAt),
            error: turnError,
            errorInfo: turnErrorInfo || null,
            contextWindowExceeded,
            usage: latestUsage,
            effectiveModel: reroutedModel || model,
            serviceTier: appliedServiceTier,
          }
          break
        }
      }
    } catch (err) {
      if (!parkedForTools || signal?.aborted) {
        throw err
      }
    } finally {
      clearSettle()
    }

    if (parkedForTools && collectedToolCalls.length > 0 && !completed) {
      sessionManager.registerPendingToolCalls({
        cred,
        threadId,
        turnId: turnIdRef.value,
        model: reroutedModel || model,
        appliedServiceTier,
        calls: collectedToolCalls,
        answeredRequestIds,
        toolMetaMap: activeToolMetaMap,
      })
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_IN_PROGRESS",
        stopReason: "tool_calls",
        toolCalls: collectedToolCalls,
        durationMs: Date.now() - startedAt,
        error: null,
        usage: latestUsage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
      return { parkedForTools: true, completed: false }
    }

    if (!completed && !attachCtl.signal.aborted) {
      yield {
        type: "turn_completed",
        threadId,
        turnId: turnIdRef.value,
        status: "TURN_STATUS_COMPLETED",
        stopReason: "stop",
        toolCalls: [],
        durationMs: Date.now() - startedAt,
        error: null,
        usage: latestUsage,
        effectiveModel: reroutedModel || model,
        serviceTier: appliedServiceTier,
      }
    }
    return { parkedForTools: false, completed: true }
  }

  // --- Path 1: Resume parked cloud turn by delivering client tool results via RespondServerRequest ---
  const matchedPending = sessionManager.matchPendingToolResults(cred, toolResults)
  if (matchedPending) {
    matchedPending.inFlight = true
    const attachCtl = new AbortController()
    const onParentAbort = () => attachCtl.abort()
    if (signal) {
      if (signal.aborted) attachCtl.abort()
      else signal.addEventListener("abort", onParentAbort, { once: true })
    }

    let resumed = false
    let parkedAgain = false
    const threadId = matchedPending.threadId
    const turnIdRef = { value: matchedPending.turnId || null }
    try {
      const attachRes = await openAttach(threadId, attachCtl)
      const byCallId = new Map(toolResults.map((r) => [String(r.callId), r]))
      const toAnswer = [...matchedPending.calls.values()].filter((c) => !c.answered)
      for (const entry of toAnswer) {
        const resItem = byCallId.get(entry.callId)
        entry.answered = true
        matchedPending.answeredRequestIds.add(entry.requestId)
        await respondDynamicToolCall(cred, {
          threadId,
          requestId: entry.requestId,
          content: resItem ? resItem.content : "Tool call was not executed by the client.",
          success: resItem ? !resItem.isError : false,
          fetchImpl,
          signal: attachCtl.signal,
          grpcUrl,
        })
      }
      resumed = true

      yield {
        type: "thread_ready",
        threadId,
        reused: true,
        resumedToolTurn: true,
        prewarmMs: Date.now() - startedAt,
        requestedServiceTier,
        appliedServiceTier: matchedPending.appliedServiceTier,
      }
      yield { type: "attached", threadId }

      const effectiveToolMetaMap = (toolMetaMap && toolMetaMap.size > 0) ? toolMetaMap : matchedPending.toolMetaMap
      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId,
        turnIdRef,
        appliedServiceTier: matchedPending.appliedServiceTier,
        answeredRequestIds: matchedPending.answeredRequestIds,
        activeToolMetaMap: effectiveToolMetaMap,
      })
      while (true) {
        const step = await pump.next()
        if (step.done) {
          parkedAgain = Boolean(step.value?.parkedForTools)
          break
        }
        yield step.value
      }

      if (!parkedAgain) {
        sessionManager.clearPendingTurn(threadId)
      }
      return
    } catch (err) {
      sessionManager.clearPendingTurn(threadId)
      // If RespondServerRequest/Attach failed BEFORE streaming began (e.g. cloud turn expired),
      // fall through cleanly to Path 2 stateless replay; otherwise propagate the live stream error.
      if (resumed || signal?.aborted || !Array.isArray(inputItems) || inputItems.length === 0) {
        throw err
      }
    } finally {
      if (signal) signal.removeEventListener("abort", onParentAbort)
      attachCtl.abort()
      if (signal?.aborted && !parkedAgain && threadId && turnIdRef.value) {
        interruptTurn(cred, threadId, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      }
    }
  }

  // --- Path 2: Standard turn (reuse matched multi-turn thread if safe, else Prewarm -> Attach -> AddUserMessage) ---
  let appliedServiceTier = requestedServiceTier
  let threadId = explicitThreadId
  let reused = false
  let checkedOutConvHash = null
  let effectiveInputItems = inputItems

  if (!threadId && !previousResponseId && conversationPrefixHash && Array.isArray(latestInputItems) && latestInputItems.length > 0) {
    const conv = sessionManager.checkoutConversationThread(cred, conversationPrefixHash)
    if (conv) {
      checkedOutConvHash = conversationPrefixHash
      threadId = conv.threadId
      reused = true
      appliedServiceTier = conv.appliedServiceTier
      effectiveInputItems = latestInputItems
      await resumeThread(cred, threadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
    }
  }

  const runTurnOnThread = async function* ({
    tid,
    isReused,
    tierApplied,
    itemsToSend,
    allowFallbackOnPreAdmitError,
    allowFallbackOnContextOverflow = false,
    sendDeveloperInstructions = false,
  }) {
    const attachCtl = new AbortController()
    const onParentAbort = () => attachCtl.abort()
    if (signal) {
      if (signal.aborted) attachCtl.abort()
      else signal.addEventListener("abort", onParentAbort, { once: true })
    }

    const turnIdRef = { value: null }
    let parkedForTools = false
    let admitted = false
    let emittedOutput = false
    try {
      const attachRes = await openAttach(tid, attachCtl)
      const clientUserMessageId = crypto.randomUUID()
      const addReq = {
        threadId: tid,
        clientUserMessageId,
        model,
        effort: normalizeEffort(effort, "medium"),
        input: { values: itemsToSend },
      }
      if (requestedServiceTier) {
        addReq.serviceTier = { string: requestedServiceTier }
      }
      if (reasoningSummary) {
        addReq.summary = { string: "REASONING_SUMMARY_STRING_AUTO" }
      }
      if (sendDeveloperInstructions && developerInstructions) {
        addReq.developerInstructions = String(developerInstructions)
      }
      if (outputSchema && typeof outputSchema === "object") {
        addReq.outputSchema = outputSchema
      }

      const addRes = await callAsbUnary(RPC_METHODS.ADD_USER_MESSAGE, addReq, cred, {
        fetchImpl,
        signal: attachCtl.signal,
        grpcUrl,
      })
      admitted = true
      turnIdRef.value = addRes?.turn?.id || null

      yield {
        type: "thread_ready",
        threadId: tid,
        reused: isReused,
        prewarmMs: Date.now() - startedAt,
        requestedServiceTier,
        appliedServiceTier: tierApplied,
      }
      yield { type: "attached", threadId: tid }
      yield {
        type: "admitted",
        threadId: tid,
        turnId: turnIdRef.value,
        admissionOutcome: addRes?.admissionOutcome || "",
        ownerCluster: addRes?.ownerCluster || "",
        clientUserMessageId,
      }

      const pump = pumpAttachStream({
        attachRes,
        attachCtl,
        threadId: tid,
        turnIdRef,
        appliedServiceTier: tierApplied,
        answeredRequestIds: new Set(),
        activeToolMetaMap: toolMetaMap,
      })
      while (true) {
        const step = await pump.next()
        if (step.done) {
          parkedForTools = Boolean(step.value?.parkedForTools)
          break
        }
        const ev = step.value
        if (
          ev.type === "text_delta" ||
          ev.type === "reasoning_delta" ||
          ev.type === "reasoning_summary_delta" ||
          ev.type === "tool_call" ||
          (ev.type === "agent_message_completed" && Boolean(ev.text))
        ) {
          emittedOutput = true
        }
        if (ev.type === "error" && ev.contextWindowExceeded && allowFallbackOnContextOverflow && !emittedOutput && !signal?.aborted) {
          // Defer yielding non-terminal error while we retry on a fresh Prewarm thread.
          continue
        }
        if (ev.type === "turn_completed" && ev.contextWindowExceeded && allowFallbackOnContextOverflow && !emittedOutput && !signal?.aborted) {
          return {
            admitted,
            parkedForTools: false,
            fallbackNeeded: true,
            contextOverflow: true,
            error: new AsbRpcError(ev.error || "Context window exceeded", {
              codexErrorInfo: ev.errorInfo,
              contextWindowExceeded: true,
            }),
          }
        }
        yield ev
      }
      return { admitted, parkedForTools }
    } catch (err) {
      if (allowFallbackOnPreAdmitError && !admitted && !signal?.aborted) {
        return { admitted: false, parkedForTools: false, fallbackNeeded: true, error: err }
      }
      if (allowFallbackOnContextOverflow && !emittedOutput && isContextWindowExceededError(err) && !signal?.aborted) {
        return { admitted, parkedForTools: false, fallbackNeeded: true, contextOverflow: true, error: err }
      }
      throw err
    } finally {
      if (signal) signal.removeEventListener("abort", onParentAbort)
      attachCtl.abort()
      if (signal?.aborted && !parkedForTools && tid && turnIdRef.value) {
        interruptTurn(cred, tid, turnIdRef.value, { fetchImpl, grpcUrl }).catch(() => {})
      }
    }
  }

  if (checkedOutConvHash && threadId) {
    try {
      const gen = runTurnOnThread({
        tid: threadId,
        isReused: true,
        tierApplied: appliedServiceTier,
        itemsToSend: effectiveInputItems,
        allowFallbackOnPreAdmitError: true,
        allowFallbackOnContextOverflow: true,
        sendDeveloperInstructions: false,
      })
      let outcome = null
      while (true) {
        const step = await gen.next()
        if (step.done) {
          outcome = step.value
          break
        }
        yield step.value
      }
      if (!outcome?.fallbackNeeded) {
        sessionManager.releaseConversationThread(checkedOutConvHash, { drop: Boolean(outcome?.parkedForTools) })
        return
      }
      // Cached thread expired, rejected, or hit cloud context overflow: drop it and fall back cleanly to fresh Prewarm.
      sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true })
      threadId = null
      reused = false
      effectiveInputItems = inputItems
    } catch (err) {
      sessionManager.releaseConversationThread(checkedOutConvHash, { drop: true })
      throw err
    }
  }

  let acquiredFromCache = false
  let chainedFromPrev = false
  let relaxedSandbox = false
  if (!threadId) {
    const acquired = await sessionManager.acquireThread(cred, {
      model,
      serviceTier: requestedServiceTier,
      developerInstructions,
      baseInstructions,
      dynamicTools,
      warmPool,
      previousResponseId,
      fetchImpl,
      signal,
      grpcUrl,
    })
    threadId = acquired.threadId
    reused = acquired.reused
    acquiredFromCache = Boolean(acquired.reused)
    chainedFromPrev = Boolean(acquired.chained)
    relaxedSandbox = Boolean(acquired.relaxedSandbox)
    if ("appliedServiceTier" in acquired) {
      appliedServiceTier = acquired.appliedServiceTier
    }
  } else {
    await resumeThread(cred, threadId, { wait: true, fetchImpl, signal, grpcUrl }).catch(() => {})
    reused = true
  }

  // Allow pre-admission fallback when reusing standby/chained threads (e.g. expired or 403/404)
  // or when a fresh thread with permissive sandbox hits HTTP 403 on workspace policy.
  const canRetryFresh = acquiredFromCache || (!reused && !relaxedSandbox)
  // Prewarm / standby / convThreads already carry developerInstructions; only pass on AddUserMessage for
  // explicitly resumed/chained threads that may update developer instructions between turns.
  const sendDevOnAdd = chainedFromPrev || Boolean(explicitThreadId)
  const gen = runTurnOnThread({
    tid: threadId,
    isReused: reused,
    tierApplied: appliedServiceTier,
    itemsToSend: effectiveInputItems,
    allowFallbackOnPreAdmitError: canRetryFresh,
    allowFallbackOnContextOverflow: false,
    sendDeveloperInstructions: sendDevOnAdd,
  })
  let outcome = null
  try {
    while (true) {
      const step = await gen.next()
      if (step.done) {
        outcome = step.value
        break
      }
      const ev = step.value
      if (ev.type === "turn_completed" && ev.contextWindowExceeded && chainedFromPrev && previousResponseId) {
        sessionManager.deleteChain(previousResponseId)
      }
      yield ev
    }
  } catch (err) {
    if (isContextWindowExceededError(err) && chainedFromPrev && previousResponseId) {
      sessionManager.deleteChain(previousResponseId)
    }
    throw err
  }

  if (!outcome?.fallbackNeeded) return

  const firstErr = outcome.error
  // Fresh thread non-403 failure should propagate immediately without an extra Prewarm.
  if (!acquiredFromCache && firstErr?.httpStatus !== 403) {
    throw firstErr
  }

  if (chainedFromPrev && previousResponseId) {
    sessionManager.deleteChain(previousResponseId)
  }

  // Retry once on a brand-new Prewarm. If a fresh thread itself hit 403, omit sandbox/approvalPolicy
  // overrides so workspace-managed defaults apply.
  const retryRelaxed = !acquiredFromCache && firstErr?.httpStatus === 403
  let retryPre
  try {
    retryPre = retryRelaxed
      ? await prewarmAeonChild(cred, {
          model,
          serviceTier: requestedServiceTier,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          sandbox: null,
          approvalPolicy: null,
          fetchImpl,
          signal,
          grpcUrl,
        })
      : await sessionManager._prewarmFresh(cred, {
          model,
          serviceTier: requestedServiceTier,
          developerInstructions,
          baseInstructions,
          dynamicTools,
          fetchImpl,
          signal,
          grpcUrl,
        })
  } catch (preErr) {
    throw firstErr || preErr
  }

  const retryGen = runTurnOnThread({
    tid: retryPre.threadId,
    isReused: false,
    tierApplied: retryPre.appliedServiceTier,
    itemsToSend: inputItems,
    allowFallbackOnPreAdmitError: false,
    allowFallbackOnContextOverflow: false,
    sendDeveloperInstructions: false,
  })
  try {
    while (true) {
      const step = await retryGen.next()
      if (step.done) break
      yield step.value
    }
  } catch (retryErr) {
    if (retryErr instanceof AsbRpcError && retryErr.httpStatus === 403) {
      const meta = extractTokenMeta(cred?.accessToken, cred?.idToken, cred?.accountId)
      const diagAcct = meta.accountId || sanitizeUpstreamAccountId(cred?.accountId) || "none"
      const diagPlan = cred?.plan || meta.plan || "unknown"
      throw new AsbRpcError(
        `${retryErr.message} [accountId=${diagAcct}, plan=${diagPlan}]`,
        {
          code: retryErr.code,
          httpStatus: retryErr.httpStatus,
          body: retryErr.body,
          signIn: retryErr.signIn,
        },
      )
    }
    throw retryErr
  }
}
