// Inlined in the console's closure so file handles never leave this page.
const taskModel = $("taskModel")
const taskEffort = $("taskEffort")
let taskFiles = []
let taskController
let taskFollowup

function renderTaskEfforts() {
  const model = appState.models.find(m => m.id === taskModel.value)
  const efforts = model?.efforts?.length ? model.efforts : ["medium", "high", "max"]
  const preferred = taskModel.value === "gpt-6.3-astra" ? "ultra" : "max"
  taskEffort.replaceChildren(...efforts.map(value => new Option(value === "ultra" ? "Ultra" : value, value)))
  taskEffort.value = efforts.includes(preferred) ? preferred : efforts.at(-1)
}

function renderTaskModels() {
  if (taskController || taskFollowup) return
  const current = taskModel.value
  const effort = taskEffort.value
  const models = appState.models.filter(m => !m.imageOutput && /^gpt-\d/.test(m.id))
  taskModel.replaceChildren(...models.map(m => new Option(m.id, m.id)))
  const preferred = current || "gpt-6.3-astra"
  if (models.some(m => m.id === preferred)) taskModel.value = preferred
  renderTaskEfforts()
  if (current === taskModel.value && [...taskEffort.options].some(o => o.value === effort)) taskEffort.value = effort
}
taskModel.onchange = renderTaskEfforts

function setTaskFiles(files) {
  taskFiles = files
  $("taskFiles").textContent = files.map(file => file.name).join("、")
  $("taskClear").hidden = !files.length
  $("taskFileHint").textContent = files.length && !files[0].createWritable ? "当前窗口支持复制或下载修改，直接写回请在 Chrome 或 Edge 中打开控制台。" : ""
}

$("taskClear").onclick = () => setTaskFiles([])
$("taskInput").onchange = event => {
  setTaskFiles([...event.target.files])
  event.target.value = ""
}
$("taskPick").onclick = async () => {
  if (window.showOpenFilePicker && window.isSecureContext && window.top === window.self) {
    try {
      setTaskFiles(await window.showOpenFilePicker({ multiple: true }))
      return
    } catch (error) {
      if (error.name === "AbortError") return
    }
  }
  $("taskInput").click()
}

async function readSnapshot(file) {
  const bytes = await file.arrayBuffer()
  const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  if (content.includes("\0")) throw new Error("请选择 UTF-8 文本文件")
  return { name: file.name, content }
}

async function taskSnapshots() {
  if (taskFiles.length > 20) throw new Error("最多选择 20 个文件")
  const files = await Promise.all(taskFiles.map(item => item.getFile ? item.getFile() : item))
  if (files.reduce((sum, file) => sum + file.size, 0) > 524288) throw new Error("文件合计不能超过 512 KB")
  return Promise.all(files.map(readSnapshot))
}

function taskElement(parent, tag, text, className = "") {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  parent.append(node)
  return node
}

function showReplacement(article, change, original, handle) {
  if (!original || original.content === change.content) return
  const details = taskElement(article, "details", "")
  taskElement(details, "summary", "查看修改 · " + change.name)
  taskElement(details, "strong", "原文")
  taskElement(details, "pre", original.content)
  taskElement(details, "strong", "修改后")
  taskElement(details, "pre", change.content)
  const actions = taskElement(details, "div", "", "task-actions")
  if (handle?.createWritable) {
    const apply = taskElement(actions, "button", "确认覆盖 " + change.name, "btn primary sm")
    apply.type = "button"
    taskElement(actions, "span", "写回时请暂停其他编辑器的自动保存。", "pref-note")
    apply.onclick = async () => {
      apply.disabled = true
      let writer
      try {
        writer = await handle.createWritable({ mode: "exclusive" })
        // Writes are staged until close(). Check for external saves after staging.
        await writer.write(change.content)
        const current = await readSnapshot(await handle.getFile())
        if (current.content !== original.content) throw new Error("原文件已变化，请重新提交任务")
        await writer.close()
        apply.textContent = "已写入 " + change.name
      } catch (error) {
        await writer?.abort().catch(() => {})
        toast(error.message)
        apply.disabled = false
      }
    }
  }
  const download = taskElement(actions, "button", "下载副本", "btn sm")
  download.type = "button"
  download.onclick = () => {
    const link = document.createElement("a")
    link.href = URL.createObjectURL(new Blob([change.content], { type: "text/plain" }))
    link.download = change.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  }
  const copy = taskElement(actions, "button", "复制内容", "btn sm")
  copy.type = "button"
  copy.onclick = () => copyText(change.content)
}

async function streamTask(body, signal, onEvent) {
  // A retry after admission could launch a second group of agents.
  const response = await fetch("/api/ui/delegate", {
    method: "POST", headers: { "Content-Type": "application/json", "X-UI-Token": UI_TOKEN },
    body: JSON.stringify(body), signal,
  })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error || "请求失败 " + response.status)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    pending += decoder.decode(value, { stream: true })
    const lines = pending.split("\n")
    pending = lines.pop()
    for (const line of lines) {
      if (line) onEvent(JSON.parse(line))
    }
  }
}

$("taskStop").onclick = () => taskController?.abort()
$("taskReset").onclick = () => {
  taskFollowup = undefined
  taskModel.disabled = false
  $("taskPrompt").value = ""
  $("taskHistory").replaceChildren()
  $("taskHistory").hidden = true
  $("taskReset").hidden = true
  $("taskRun").textContent = "分派任务"
  $("taskHint").textContent = "并行分派 · 代码修改与审查"
  $("taskStatus").textContent = ""
  setTaskFiles([])
  renderTaskModels()
}

$("taskForm").onsubmit = async event => {
  event.preventDefault()
  if (taskController) return
  const prompt = $("taskPrompt").value.trim()
  if (!prompt) return
  const mode = $("taskMode").value
  const count = Number($("taskCount").value)
  const handles = [...taskFiles]
  const status = $("taskStatus")
  taskController = new AbortController()
  $("taskFields").disabled = true
  $("taskRun").disabled = true
  $("taskReset").hidden = true
  $("taskStop").hidden = false
  status.textContent = "正在提交…"
  $("taskHint").textContent = "执行中"
  const article = document.createElement("article")
  $("taskHistory").hidden = false
  $("taskHistory").prepend(article)
  taskElement(article, "strong", prompt)
  const rows = new Map()
  try {
    const files = await taskSnapshots()
    const body = { prompt, model: taskModel.value, effort: taskEffort.value, count, files, mode, followup: taskFollowup }
    let result
    await streamTask(body, taskController.signal, event => {
      if (event.type === "error") throw new Error(event.message)
      if (event.type === "progress") status.textContent = event.text
      if (event.type === "result") result = event
      if (event.type !== "agent") return
      const agent = event.agent
      const row = rows.get(agent.id) || taskElement(article, "div", "", "task-agent")
      rows.set(agent.id, row)
      const label = { started: "执行中", interacted: "协作中", completed: "已完成", failed: "失败" }[agent.status] || agent.status
      row.textContent = [agent.path || agent.id, agent.model, agent.effort, label].filter(Boolean).join(" · ")
      row.title = agent.id
      row.dataset.status = agent.status
      status.textContent = "已收到 " + rows.size + " 个子代理的进度"
    })
    if (!result) throw new Error("连接中断，未收到汇总")
    taskFollowup = result.followup
    taskModel.disabled = !!taskFollowup
    $("taskPrompt").value = ""
    const completed = result.agents.filter(a => a.status === "completed").length
    const summary = rows.size ? "上游报告完成 " + completed + " / " + rows.size : "未收到子代理活动记录"
    status.textContent = result.model + " · 请求 " + result.requestedEffort + " · " + summary
    $("taskHint").textContent = summary
    taskElement(article, "div", result.summary, "task-answer")
    if (mode === "workspace_write") {
      for (const change of result.changes) {
        const index = files.findIndex(file => file.name === change.name)
        showReplacement(article, change, files[index], handles[index])
      }
    }
    $("taskRun").textContent = taskFollowup ? "继续追问" : "分派任务"
  } catch (error) {
    const message = taskController.signal.aborted ? "已停止等待，云端任务可能仍在运行" : error.message
    taskElement(article, "div", message, "task-error")
    status.textContent = ""
    $("taskHint").textContent = "任务中断"
  } finally {
    taskController = null
    $("taskFields").disabled = false
    $("taskRun").disabled = false
    $("taskStop").hidden = true
    $("taskReset").hidden = false
  }
}
