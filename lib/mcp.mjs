import { delegateTask } from "./delegation.mjs"
import { VALID_EFFORTS } from "./constants.mjs"
import { readFileSync } from "node:fs"

const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
export const supportedProtocols = ["2025-11-25", "2025-06-18", "2025-03-26"]

const delegateTool = {
  name: "dot_delegate",
  description: "Delegate a task to ChatGPT Dot and request parallel native subagents. Include authorized text snapshots, not local paths. In workspace_write mode review the returned replacements and apply them with the host's permitted file tools. Only agents in the agents array are confirmed by the upstream.",
  inputSchema: {
    type: "object",
    required: ["prompt"],
    additionalProperties: false,
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 32000 },
      count: { type: "integer", minimum: 1, maximum: 4, default: 2 },
      model: { type: "string", default: "gpt-6.3-astra" },
      effort: { type: "string", enum: VALID_EFFORTS, default: "ultra" },
      mode: { type: "string", enum: ["readonly", "workspace_write"], default: "readonly" },
      files: {
        type: "array", maxItems: 20, description: "Up to 512 KiB total. Supply an empty snapshot to propose a new file.",
        items: {
          type: "object", required: ["name", "content"], additionalProperties: false,
          properties: { name: { type: "string", description: "Unique basename" }, content: { type: "string" } },
        },
      },
    },
  },
}

// Stateless Streamable HTTP. Notifications have no JSON-RPC response.
export async function handleMcp(message, context, version = "2025-03-26") {
  // The March transport predates the required MCP-Protocol-Version header.
  if (version === "2025-03-26" && Array.isArray(message) && message.length) {
    const replies = []
    for (const request of message) {
      context.signal?.throwIfAborted()
      const reply = await handleRequest(request, context)
      if (reply) replies.push(reply)
    }
    return replies.length ? replies : null
  }
  return handleRequest(message, context)
}

async function handleRequest(message, context) {
  const { id, method, params } = message || {}
  const failure = (code, description) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: description } })
  const success = result => ({ jsonrpc: "2.0", id, result })
  if (message?.jsonrpc !== "2.0" || typeof method !== "string") return failure(-32600, "Invalid Request")
  if (id === undefined) return null
  if (typeof id !== "string" && !Number.isInteger(id)) return failure(-32600, "Invalid request ID")

  switch (method) {
    case "initialize":
      return success({
        protocolVersion: supportedProtocols.includes(params?.protocolVersion) ? params.protocolVersion : supportedProtocols[0],
        capabilities: { tools: {} }, serverInfo: { name, version },
      })
    case "ping":
      return success({})
    case "tools/list":
      return success({ tools: [delegateTool] })
    case "tools/call": {
      if (params?.name !== delegateTool.name) return failure(-32602, "Unknown tool")
      try {
        const result = await delegateTask(params.arguments || {}, context)
        return success({ content: [{ type: "text", text: JSON.stringify(result) }] })
      } catch (err) {
        return success({ isError: true, content: [{ type: "text", text: err.message }] })
      }
    }
    default:
      return failure(-32601, "Method not found")
  }
}
