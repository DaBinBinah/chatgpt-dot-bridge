(async () => {
  const DEFAULT_PORT = 14326
  const bar = document.getElementById("bar")
  const msg = document.getElementById("msg")
  const go = document.getElementById("go")
  const setBar = (pct, bad) => {
    if (bar) bar.style.width = `${pct}%`
    if (bar?.parentElement) bar.parentElement.classList.toggle("bad", !!bad)
  }
  const say = (text, bad) => {
    if (!msg) return
    msg.textContent = text
    msg.classList.toggle("bad", !!bad)
  }

  let lang = String(navigator.language || "zh").toLowerCase().startsWith("zh") ? "zh" : "en"
  let theme = ""
  let port = DEFAULT_PORT
  let service = ""

  setBar(25)
  try {
    const info = await window.magpie?.ready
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
    const opts = await window.magpie?.options?.get?.()
    const n = Number(opts?.port)
    if (Number.isInteger(n) && n > 0 && n < 65536) port = n
  } catch {}

  try {
    const s = window.magpie?.service
    if (typeof s === "string" && /^https?:\/\//.test(s)) service = s
  } catch {}

  let target = service || `http://127.0.0.1:${port}/`
  try {
    const u = new URL(target, location.href)
    u.searchParams.set("lang", lang)
    if (theme) u.searchParams.set("theme", theme)
    target = u.href
  } catch {}

  setBar(85)
  say(lang === "zh" ? "控制台已就绪，正在进入…" : "Console ready, opening…")
  if (go) go.setAttribute("content", `0;url=${target}`)
  setTimeout(() => {
    try {
      location.replace(target)
    } catch {}
  }, 180)
})()
