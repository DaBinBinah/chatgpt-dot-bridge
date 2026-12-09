import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OAUTH_CLIENT_ID, OAUTH_TOKEN_URL } from "./constants.mjs"

export function defaultCodexAuthPath() {
  if (process.env.CODEX_AUTH_PATH?.trim()) {
    return path.resolve(process.env.CODEX_AUTH_PATH.trim())
  }
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex")
  return path.join(codexHome, "auth.json")
}

export function decodeJwtPayload(jwt) {
  if (!jwt || typeof jwt !== "string") return null
  const parts = jwt.split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
  } catch {
    return null
  }
}

export function extractTokenMeta(accessToken, idToken, explicitAccountId = "") {
  const accessPayload = decodeJwtPayload(accessToken) || {}
  const idPayload = decodeJwtPayload(idToken) || {}
  const authClaim =
    accessPayload["https://api.openai.com/auth"] ||
    idPayload["https://api.openai.com/auth"] ||
    {}
  const profileClaim =
    accessPayload["https://api.openai.com/profile"] ||
    idPayload["https://api.openai.com/profile"] ||
    {}

  const accountId =
    explicitAccountId ||
    authClaim.chatgpt_account_id ||
    accessPayload.account_id ||
    idPayload.account_id ||
    ""

  const email =
    profileClaim.email ||
    idPayload.email ||
    accessPayload.email ||
    ""

  const plan =
    authClaim.chatgpt_plan_type ||
    authClaim.plan_type ||
    ""

  const expSec = Number(accessPayload.exp)
  const expires = Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : 0
  const userId = authClaim.chatgpt_user_id || authClaim.user_id || idPayload.sub || accessPayload.sub || ""

  return { accountId, email, plan, expires, userId }
}

export function parseCodexAuthText(rawText, sourceLabel = "auth.json") {
  let parsed
  try {
    parsed = JSON.parse(String(rawText || ""))
  } catch {
    throw new Error(`${sourceLabel} is not valid JSON`)
  }
  const tokens = parsed?.tokens && typeof parsed.tokens === "object" ? parsed.tokens : parsed
  const accessToken = String(tokens?.access_token || tokens?.access || "").trim()
  const refreshToken = String(tokens?.refresh_token || tokens?.refresh || "").trim()
  const idToken = String(tokens?.id_token || "").trim()
  const explicitAccountId = String(tokens?.account_id || parsed?.account_id || "").trim()

  if (!accessToken) {
    throw new Error(`${sourceLabel} does not contain tokens.access_token`)
  }

  const meta = extractTokenMeta(accessToken, idToken, explicitAccountId)
  return {
    accessToken,
    refreshToken,
    idToken,
    accountId: meta.accountId,
    email: meta.email,
    plan: meta.plan,
    expires: meta.expires,
    userId: meta.userId,
    lastRefresh: parsed?.last_refresh || "",
    source: sourceLabel,
  }
}

// Read only when the user explicitly imports their Codex login; the result is stored as the
// plugin's own credential and the file is not consulted again.
export function readLocalCodexAuth(filePath = defaultCodexAuthPath()) {
  if (!fs.existsSync(filePath)) return null
  try {
    return parseCodexAuthText(fs.readFileSync(filePath, "utf8"), filePath)
  } catch {
    return null
  }
}

export async function refreshOAuthToken(refreshToken, fetchImpl = fetch, signal) {
  if (!refreshToken) {
    const err = new Error("No refresh token available")
    err.signIn = "expired"
    throw err
  }
  const res = await fetchImpl(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: OAUTH_CLIENT_ID,
      refresh_token: refreshToken,
    }),
    signal,
  })
  const text = await res.text()
  let data = {}
  try {
    data = JSON.parse(text)
  } catch {}
  if (!res.ok) {
    const msg = data?.error_description || data?.error?.message || data?.error || `HTTP ${res.status}`
    const err = new Error(`OpenAI OAuth refresh failed: ${msg}`)
    if (res.status === 400 || res.status === 401 || /invalid_grant|revoked|expired/i.test(String(msg))) {
      err.signIn = "expired"
    }
    throw err
  }
  const accessToken = String(data.access_token || "").trim()
  const nextRefresh = String(data.refresh_token || refreshToken).trim()
  const idToken = String(data.id_token || "").trim()
  if (!accessToken) {
    throw new Error("OpenAI OAuth refresh returned no access_token")
  }
  const meta = extractTokenMeta(accessToken, idToken)
  const expires =
    meta.expires ||
    (Number.isFinite(Number(data.expires_in)) ? Date.now() + Number(data.expires_in) * 1000 : Date.now() + 3600 * 1000)

  return {
    accessToken,
    refreshToken: nextRefresh,
    idToken,
    accountId: meta.accountId,
    email: meta.email,
    plan: meta.plan,
    expires,
    userId: meta.userId,
  }
}

/**
 * Resolve a live upstream credential from the plugin's own stored sign-in only.
 * Imported Codex CLI logins never spend the owning app's rotating refresh_token.
 */
export async function resolveUpstreamCredential(storedAuth, { fetchImpl = fetch, signal } = {}) {
  const now = Date.now()
  if (!storedAuth || !(storedAuth.access || storedAuth.key)) return null

  const md = storedAuth.metadata && typeof storedAuth.metadata === "object" ? storedAuth.metadata : {}
  const accessToken = String(storedAuth.access || storedAuth.key || "").trim()
  const borrowed = md.source === "codex-cli" || md.source === "magpie-codex"
  const refreshToken = borrowed ? "" : String(storedAuth.refresh || md.refreshToken || "").trim()
  const idToken = String(md.idToken || "").trim()
  const meta = extractTokenMeta(accessToken, idToken, String(storedAuth.accountId || md.accountId || "").trim())
  const accountId = String(md.accountId || "").trim() || meta.accountId
  const expires = Number(storedAuth.expires || 0) || meta.expires

  if (expires > 0 && expires - now < 120_000 && refreshToken) {
    const refreshed = await refreshOAuthToken(refreshToken, fetchImpl, signal)
    return {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      idToken: refreshed.idToken || idToken,
      accountId: refreshed.accountId || accountId,
      email: refreshed.email || meta.email,
      plan: refreshed.plan || meta.plan,
      expires: refreshed.expires,
      refreshed: true,
    }
  }

  return {
    accessToken,
    refreshToken,
    idToken,
    accountId,
    email: meta.email || md.email || "",
    plan: meta.plan || md.plan || "",
    expires,
    refreshed: false,
  }
}
