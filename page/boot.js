(async () => {
  const DEFAULT_PORT = 14326
  const bar = document.getElementById("bar")
  const msg = document.getElementById("msg")
  const hint = document.getElementById("hint")
  const actions = document.getElementById("actions")
  const retryBtn = document.getElementById("retryBtn")
  const directBtn = document.getElementById("directBtn")

  const setBar = (pct, bad) => {
    if (bar) bar.style.width = `${pct}%`
    if (bar?.parentElement) bar.parentElement.classList.toggle("bad", !!bad)
  }
  const say = (text, bad) => {
    if (!msg) return
    msg.textContent = text
    msg.classList.toggle("bad", !!bad)
  }
  const withTimeout = (promise, ms) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))])

  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en"
  let theme = ""
  let port = DEFAULT_PORT
  let service = ""
  let pageVisible = true

  setBar(20)
  try {
    const info = await withTimeout(window.magpie?.ready, 1500)
    if (info) {
      if (typeof info.lang === "string" && info.lang) {
        lang = info.lang.toLowerCase().startsWith("zh") ? "zh" : "en"
      }
      if (typeof info.dark === "boolean") {
        theme = info.dark ? "dark" : "light"
        document.documentElement.setAttribute("data-theme", theme)
      }
    }
  } catch {}

  try {
    if (typeof window.magpie?.visible === "boolean") pageVisible = window.magpie.visible
    window.magpie?.onVisibility?.((v) => {
      pageVisible = Boolean(v)
    })
  } catch {}

  try {
    const opts = await withTimeout(window.magpie?.options?.get?.(), 1000)
    const n = Number(opts?.port)
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n
  } catch {}

  try {
    const s = window.magpie?.service
    if (typeof s === "string" && /^(https?:\/\/|\/)/.test(s)) {
      service = new URL(s, location.href).href
    }
  } catch {}

  let target = service || `http://127.0.0.1:${port}/`
  try {
    const u = new URL(target, location.href)
    u.searchParams.set("lang", lang)
    if (theme) u.searchParams.set("theme", theme)
    target = u.href
  } catch {}

  if (directBtn) {
    directBtn.href = target
    directBtn.textContent = lang === "zh" ? "直接打开" : "Open Directly"
  }
  if (retryBtn) {
    retryBtn.textContent = lang === "zh" ? "重试连接" : "Retry"
  }

  // Magpie's plugin page CSP sets connect-src 'none' and restricts img-src to /_magpie/plugin/<id>/.
  // Always prefer the same-origin _magpie/service/health.svg URL first when hosted under
  // /_magpie/plugin/<id>/ so Image() passes CSP and wakes Magpie's servePageService proxy;
  // fall back to service/127.0.0.1 when opened directly outside Magpie.
  function resolveServiceProbeUrls() {
    const urls = []
    const push = (u) => {
      if (u && !urls.includes(u)) urls.push(u)
    }
    try {
      const m = String(location.pathname || "").match(/^(\/_magpie\/plugin\/[^/]+\/)/)
      if (m) push(new URL(`${m[1]}_magpie/service/health.svg`, location.origin).href)
    } catch {}
    try {
      if (service) {
        const svcUrl = new URL("health.svg", service)
        if (svcUrl.origin === location.origin) push(svcUrl.href)
      }
    } catch {}
    try {
      push(new URL("_magpie/service/health.svg", location.href).href)
    } catch {}
    try {
      if (service) push(new URL("health.svg", service).href)
    } catch {}
    try {
      push(`http://127.0.0.1:${port}/health.svg`)
    } catch {}
    return urls
  }

  const probeUrls = resolveServiceProbeUrls()
  const probeUrl = (base, timeoutMs) =>
    new Promise((resolve) => {
      const img = new Image()
      let settled = false
      const finish = (ok) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        img.onload = null
        img.onerror = null
        resolve(ok)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      img.onload = () => finish(true)
      img.onerror = () => finish(false)
      img.src = `${base}${base.includes("?") ? "&" : "?"}t=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    })

  const probeOnce = async (timeoutMs = 3500) => {
    for (const base of probeUrls) {
      const ok = await probeUrl(base, timeoutMs)
      if (ok) return true
    }
    return false
  }

  const enterConsole = () => {
    setBar(100, false)
    if (hint) hint.hidden = true
    if (actions) actions.hidden = true
    say(lang === "zh" ? "控制台已就绪，正在进入…" : "Console ready, opening…", false)
    setTimeout(() => {
      try {
        location.replace(target)
      } catch {}
    }, 80)
  }

  let running = false
  let bgTimer = null

  const stopBgWatch = () => {
    if (bgTimer) {
      clearInterval(bgTimer)
      bgTimer = null
    }
  }

  const startConnectLoop = async () => {
    if (running) return
    running = true
    stopBgWatch()
    if (hint) hint.hidden = true
    if (actions) actions.hidden = true

    const maxAttempts = 20
    for (let i = 1; i <= maxAttempts; i++) {
      const pct = Math.min(86, 24 + i * 3)
      setBar(pct, false)
      say(
        i === 1
          ? lang === "zh"
            ? "正在连接本地控制台…"
            : "Connecting to local console…"
          : lang === "zh"
            ? `正在等待本地控制台启动 (${i}/${maxAttempts})…`
            : `Waiting for local console (${i}/${maxAttempts})…`,
        false,
      )
      const ok = await probeOnce(i <= 3 ? 2500 : 3500)
      if (ok) {
        running = false
        enterConsole()
        return
      }
      await new Promise((r) => setTimeout(r, i <= 5 ? 400 : 900))
    }

    running = false
    setBar(100, true)
    say(
      lang === "zh"
        ? `本地控制台暂未响应 (127.0.0.1:${port})`
        : `Local console unavailable (127.0.0.1:${port})`,
      true,
    )
    if (hint) {
      hint.textContent =
        lang === "zh"
          ? `插件本地服务可能仍在冷启动、端口 ${port} 被其他程序占用，或插件主机尚未唤醒。点击「重试连接」或重启 Magpie 即可恢复。`
          : `The plugin local service may still be starting, port ${port} may be busy, or the plugin host has not woken yet. Click Retry or restart Magpie.`
      hint.hidden = false
    }
    if (actions) actions.hidden = false

    // Keep watching quietly in the background while visible so recovery auto-enters cleanly.
    bgTimer = setInterval(async () => {
      if (!pageVisible || running) return
      const ok = await probeOnce(2500)
      if (ok) {
        stopBgWatch()
        enterConsole()
      }
    }, 3000)
  }

  retryBtn?.addEventListener("click", () => {
    startConnectLoop()
  })

  await startConnectLoop()
})()
