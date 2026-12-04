const dot = document.getElementById('dot')
const statusLine = document.getElementById('status')
const versionChip = document.getElementById('version')
const versionWarning = document.getElementById('versionWarning')
const tabTitle = document.getElementById('tabTitle')
const threadSelect = document.getElementById('threadSelect')
const newThreadButton = document.getElementById('newThread')
const errorBar = document.getElementById('error')
const approvalsBar = document.getElementById('approvals')
const transcript = document.getElementById('transcript')
const emptyState = document.getElementById('empty')
const jumpButton = document.getElementById('jump')
const pendingBar = document.getElementById('pending')
const form = document.getElementById('composer')
const input = document.getElementById('input')
const sendButton = document.getElementById('send')
const stopButton = document.getElementById('stop')
const attachButton = document.getElementById('attach')
const fileInput = document.getElementById('file')

const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024
const MAX_ATTACHMENTS = 6
// Must stay under the bridge's 64 MiB frame cap after base64 inflation.
const MAX_TOTAL_ATTACHMENT_BYTES = 40 * 1024 * 1024
const MAX_SHOTS = 4

let entries = []
let windowId = null
let tabId = null
let currentThreadId = null
let threadList = []
let pending = []
let previewQueue = []
const previewsByEntry = new Map()
let approvals = []
let connected = false
let agentStatus = 'idle'
let port = null
let hostVersion = null
let awaitingReply = null
let shotWatch = null

/* ─────────────────────────────── helpers ─────────────────────────────── */

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function showError(text) {
  if (!text) {
    errorBar.hidden = true
    errorBar.textContent = ''
    return
  }
  errorBar.hidden = false
  errorBar.textContent = text
}

function armReplyWatchdog() {
  clearTimeout(awaitingReply)
  awaitingReply = setTimeout(() => {
    showError('The Harness did not answer. If you just updated the companion, restart the desktop app so the Host plugin reloads, then reload this extension.')
  }, 9000)
}

function disarmReplyWatchdog() {
  if (awaitingReply) clearTimeout(awaitingReply)
  awaitingReply = null
}

/* ────────────────────────────── transcript ───────────────────────────── */

function toDisplay(list) {
  const out = []
  const byCall = new Map()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.role === 'tool') {
      const row = { ...entry, state: 'running', result: null }
      out.push(row)
      if (entry.callId) byCall.set(entry.callId, row)
      continue
    }
    if (entry.role === 'tool-result') {
      const target = entry.callId ? byCall.get(entry.callId) : undefined
      if (target) {
        target.state = entry.isError ? 'bad' : 'ok'
        target.result = entry.detail
      } else {
        out.push({ id: entry.id, role: 'tool', name: 'tool', detail: entry.detail, state: entry.isError ? 'bad' : 'ok' })
      }
      continue
    }
    out.push(entry)
  }
  return out
}

function toolRow(row) {
  const node = el('div', `tool ${row.state}`)
  node.append(el('span', 'mark'), el('span', 'name', row.name), el('span', 'detail', row.result || row.detail || ''))
  const detail = node.lastChild
  if (detail.textContent) detail.title = detail.textContent
  return node
}

function messageNode(entry) {
  const node = el('div', `msg ${entry.role}`)
  if (entry.text) {
    const lines = String(entry.text).split('\n')
    let paragraph = []
    const flush = () => {
      if (paragraph.length === 0) return
      node.append(el('div', null, paragraph.join('\n')))
      paragraph = []
    }
    for (const line of lines) {
      const match = /^\[Attached file: (.*?) — saved at (.*)\]$/.exec(line)
      if (match) {
        flush()
        const chip = el('div', 'file-chip', `📎 ${match[1]}`)
        chip.title = match[2]
        node.append(chip)
      } else {
        paragraph.push(line)
      }
    }
    flush()
  }
  if (entry.role === 'user' && Array.isArray(entry.attachments) && entry.attachments.length > 0) {
    const previews = previewsByEntry.get(entry.id) ?? []
    const thumbs = el('div', 'thumbs')
    entry.attachments.forEach((attachment, index) => {
      const preview = previews[index]
      if (attachment.kind === 'image' && preview?.dataUrl) {
        const image = document.createElement('img')
        image.src = preview.dataUrl
        image.alt = attachment.name || 'attachment'
        thumbs.append(image)
      } else {
        thumbs.append(el('div', 'file-chip', `📎 ${attachment.name || preview?.name || 'file'}`))
      }
    })
    node.append(thumbs)
  }
  return node
}

function renderTranscript() {
  const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80
  // Clearing the DOM resets scrollTop to 0. Keep the reader's place when they
  // are reading history; appended rows below cannot shift it.
  const previousScrollTop = transcript.scrollTop
  transcript.textContent = ''
  const display = toDisplay(entries)
  if (display.length === 0) {
    transcript.append(emptyState)
    jumpButton.hidden = true
    return
  }
  for (const entry of display) {
    if (entry.role === 'user' || entry.role === 'assistant') transcript.append(messageNode(entry))
    else if (entry.role === 'error') transcript.append(el('div', 'msg error', entry.text))
    else if (entry.role === 'image') transcript.append(shotNode(entry))
    else if (entry.role === 'question') transcript.append(questionCard(entry.question))
    else transcript.append(toolRow(entry))
  }
  if (nearBottom) {
    transcript.scrollTop = transcript.scrollHeight
    jumpButton.hidden = true
  } else {
    transcript.scrollTop = previousScrollTop
    jumpButton.hidden = false
  }
}

/* ─────────────────────────────── status ──────────────────────────────── */

function compareVersions(a, b) {
  const left = String(a ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  const right = String(b ?? '').split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function renderStatus() {
  dot.className = 'dot'
  const extensionVersion = versionChip.textContent ? versionChip.textContent.replace(/^v/, '') : ''
  const hostLabel = hostVersion && hostVersion !== 'unknown' ? hostVersion : 'unknown'
  if (!connected) {
    statusLine.textContent = 'Offline'
  } else if (extensionVersion && (!hostVersion || hostVersion === 'unknown' || compareVersions(hostVersion, extensionVersion) !== 0)) {
    // A pre-0.9.3 Host sends no version; a mismatch means one half is stale.
    dot.classList.add('working')
    const staleHost = !hostVersion || hostVersion === 'unknown' || compareVersions(hostVersion, extensionVersion) < 0
    statusLine.textContent = `Host ${hostLabel} · extension ${extensionVersion} — ${staleHost ? 'restart DSH' : 'reload the extension'}`
  } else if (agentStatus === 'working') {
    dot.classList.add('working')
    statusLine.textContent = 'Working…'
  } else {
    dot.classList.add('on')
    statusLine.textContent = 'Connected'
  }
  if (port) statusLine.title = `Port ${port}`

  // A stale Host is not a cosmetic warning: before 0.11 it ignores thread ids,
  // so every tab shares one transcript. Say that plainly, next to the chat.
  const staleHost = connected && extensionVersion && hostVersion && hostVersion !== 'unknown'
    && compareVersions(hostVersion, extensionVersion) < 0
  const staleExtension = connected && extensionVersion && hostVersion && hostVersion !== 'unknown'
    && compareVersions(hostVersion, extensionVersion) > 0
  versionWarning.hidden = !(staleHost || staleExtension)
  versionWarning.textContent = staleHost
    ? `DSH host ${hostVersion} is older than this extension (${extensionVersion}). Quit DSH with ⌘Q and reopen it — until then every tab shares one conversation.`
    : `The extension (${extensionVersion}) is older than DSH (${hostVersion}). Reload it in chrome://extensions.`
  stopButton.hidden = !(connected && agentStatus === 'working')
  sendButton.hidden = !stopButton.hidden
  sendButton.disabled = !connected
  stopButton.disabled = !connected
}

/* ─────────────────────────────── approvals ───────────────────────────── */

function renderApprovals() {
  approvalsBar.textContent = ''
  approvalsBar.hidden = approvals.length === 0
  for (const approval of approvals) {
    const card = el('div', 'approval')
    const head = el('div', 'approval-head')
    head.append(el('span', 'approval-title', 'Approval needed'), el('span', 'approval-tool', approval.toolName))
    const reason = el('p', 'approval-reason', approval.reason || 'This action needs your permission before it runs.')
    const actions = el('div', 'approval-actions')
    const allow = el('button', null, 'Allow once')
    allow.type = 'button'
    allow.addEventListener('click', () => answerApproval(approval.id, 'allow'))
    const deny = el('button', 'ghost', 'Deny')
    deny.type = 'button'
    deny.addEventListener('click', () => answerApproval(approval.id, 'deny'))
    actions.append(allow, deny)
    card.append(head, reason, actions)
    approvalsBar.append(card)
  }
}

async function answerApproval(id, decision) {
  const previous = approvals
  approvals = approvals.filter((entry) => entry.id !== id)
  renderApprovals()
  try {
    const reply = await chrome.runtime.sendMessage({
      type: 'chat/approval',
      threadId: currentThreadId,
      windowId,
      id,
      decision
    })
    if (reply && reply.ok === false) throw new Error(reply.error || 'Could not send the approval.')
  } catch (error) {
    approvals = previous
    renderApprovals()
    showError(String(error?.message ?? error))
  }
}

function shotCaption(entry) {
  const path = entry.path || ''
  return Number.isInteger(entry.tabId) ? `tab ${entry.tabId} · ${path}` : path
}

function shotNode(entry) {
  const figure = el('figure', 'shot')
  const image = document.createElement('img')
  image.src = entry.dataUrl
  image.alt = Number.isInteger(entry.tabId) ? `Screenshot of tab ${entry.tabId}` : 'Page screenshot'
  figure.append(image, el('figcaption', null, shotCaption(entry)))
  return figure
}

/** Keep the transcript bounded: only the newest screenshots stay inline. */
function appendImage(dataUrl, path, tabId = null) {
  const images = entries.filter((entry) => entry.role === 'image')
  const drop = new Set(images.slice(0, Math.max(0, images.length - (MAX_SHOTS - 1))).map((entry) => entry.id))
  const kept = entries.filter((entry) => !drop.has(entry.id))
  entries = [...kept, {
    id: `shot-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    role: 'image',
    dataUrl,
    path,
    tabId: Number.isInteger(tabId) ? tabId : null
  }]
  renderTranscript()
}

/* ─────────────────────────────── questions ───────────────────────────── */

/**
 * `ask_user_question` blocks the agent until a batch of answers arrives. Each
 * card is one batch; a single single-select question answers on click, anything
 * larger gets an explicit submit so a stray click cannot skip the rest.
 */
function questionCard(payload) {
  const card = el('div', 'question')
  const head = el('div', 'question-head')
  head.append(el('span', 'question-title', 'Question'))
  const only = payload.questions[0]
  if (payload.questions.length === 1 && only?.header) head.append(el('span', 'question-header', only.header))
  card.append(head)

  const answers = new Map()
  for (const question of payload.questions) answers.set(question.id, { selected: new Set(), custom: '' })

  const submitBatch = () => {
    answerQuestion(payload.id, payload.questions.map((question) => {
      const entry = answers.get(question.id)
      return {
        id: question.id,
        selected: [...entry.selected],
        ...(entry.custom.trim() ? { custom: entry.custom.trim() } : {})
      }
    }))
  }

  for (const question of payload.questions) {
    const block = el('div', 'q-block')
    block.append(el('p', 'question-text', question.question))
    if (typeof question.detail === 'string' && question.detail.length > 0) {
      block.append(el('pre', 'q-detail', question.detail))
    }

    if (Array.isArray(question.options) && question.options.length > 0) {
      const options = el('div', 'q-options')
      for (const option of question.options) {
        const button = el('button', 'q-option')
        button.type = 'button'
        button.append(el('span', null, option.label))
        if (option.description) button.append(el('span', 'q-desc', option.description))
        button.addEventListener('click', () => {
          const entry = answers.get(question.id)
          if (question.multiSelect) {
            if (entry.selected.has(option.label)) entry.selected.delete(option.label)
            else entry.selected.add(option.label)
            button.classList.toggle('selected', entry.selected.has(option.label))
            return
          }
          for (const sibling of options.children) sibling.classList.remove('selected')
          entry.selected = new Set([option.label])
          button.classList.add('selected')
          if (payload.questions.length === 1) submitBatch()
        })
        options.append(button)
      }
      block.append(options)
    }

    const custom = document.createElement('input')
    custom.className = 'q-custom'
    custom.type = 'text'
    custom.placeholder = 'Other answer…'
    custom.addEventListener('input', () => {
      answers.get(question.id).custom = custom.value
    })
    block.append(custom)
    card.append(block)
  }

  const actions = el('div', 'q-actions')
  const answer = el('button', null, 'Answer')
  answer.type = 'button'
  answer.addEventListener('click', submitBatch)
  const skip = el('button', 'ghost', 'Skip')
  skip.type = 'button'
  skip.addEventListener('click', () => {
    answerQuestion(payload.id, payload.questions.map((question) => ({ id: question.id, selected: [] })))
  })
  actions.append(answer, skip)
  card.append(actions)
  return card
}

function questionEntries(payloads) {
  return (Array.isArray(payloads) ? payloads : []).map((payload) => ({
    id: `q-${payload.id}`,
    role: 'question',
    question: payload
  }))
}

async function answerQuestion(id, batch) {
  const previous = entries
  entries = entries.filter((entry) => !(entry.role === 'question' && entry.question.id === id))
  renderTranscript()
  try {
    const reply = await chrome.runtime.sendMessage({
      type: 'chat/answer',
      threadId: currentThreadId,
      windowId,
      id,
      answers: batch
    })
    if (reply && reply.ok === false) throw new Error(reply.error || 'Could not send the answer.')
  } catch (error) {
    entries = previous
    renderTranscript()
    showError(String(error?.message ?? error))
  }
}

/* ─────────────────────────────── files ──────────────────────────────── */

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('Cannot read the file.'))
    reader.readAsDataURL(file)
  })
}

function pendingBytes() {
  return pending.reduce((total, attachment) => total + (attachment.size ?? 0), 0)
}

async function addFiles(fileList) {
  for (const file of [...(fileList ?? [])]) {
    if (pending.length >= MAX_ATTACHMENTS) {
      showError(`Up to ${MAX_ATTACHMENTS} attachments per message.`)
      break
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      showError(`${file.name} is larger than 12 MB.`)
      continue
    }
    if (pendingBytes() + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
      showError('Attachments are limited to 40 MB per message.')
      continue
    }
    try {
      const dataUrl = await readAsDataUrl(file)
      const comma = dataUrl.indexOf(',')
      if (comma < 0) continue
      pending.push({
        name: file.name || 'attachment',
        mediaType: file.type || 'application/octet-stream',
        size: file.size,
        data: dataUrl.slice(comma + 1),
        dataUrl
      })
    } catch (error) {
      showError(String(error?.message ?? error))
    }
  }
  renderPending()
}

function renderPending() {
  pendingBar.textContent = ''
  pendingBar.hidden = pending.length === 0
  pending.forEach((attachment, index) => {
    const chip = el('span', 'chip')
    if (attachment.mediaType.startsWith('image/')) {
      const image = document.createElement('img')
      image.src = attachment.dataUrl
      image.alt = attachment.name
      chip.append(image)
    }
    const remove = el('button', null, '×')
    remove.type = 'button'
    remove.title = 'Remove'
    remove.addEventListener('click', () => {
      pending.splice(index, 1)
      renderPending()
    })
    chip.append(el('span', 'name', attachment.name), remove)
    pendingBar.append(chip)
  })
}

/* ────────────────────────── screenshot fallback ──────────────────────── */

function watchForCapture(entry) {
  if (entry?.role !== 'tool' || entry.name !== 'browser_screenshot') return
  const before = entries.filter((entry) => entry.role === 'image').length
  clearTimeout(shotWatch)
  shotWatch = setTimeout(async () => {
    if (entries.filter((entry) => entry.role === 'image').length > before) return
    try {
      const result = await chrome.runtime.sendMessage({ type: 'capture' })
      if (result?.ok && result.dataUrl) {
        appendImage(result.dataUrl, 'captured by the panel', result.tabId ?? null)
      }
    } catch {
      // The worker may be restarting.
    }
  }, 2000)
}

/* ─────────────────────────────── composer ───────────────────────────── */

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const text = input.value.trim()
  if (!text && pending.length === 0) return
  showError(null)
  if (pendingBytes() > MAX_TOTAL_ATTACHMENT_BYTES) {
    showError('Attachments are limited to 40 MB per message.')
    return
  }
  const attachments = pending.map((attachment) => ({
    name: attachment.name,
    mediaType: attachment.mediaType,
    data: attachment.data
  }))
  const previews = pending.map((attachment) => ({ name: attachment.name, dataUrl: attachment.dataUrl }))
  const reply = await chrome.runtime.sendMessage({
    type: 'chat/send',
    windowId,
    text,
    attachments
  })
  if (!reply?.ok) {
    showError(reply?.error || 'Cannot send: the companion is not connected.')
    return
  }
  if (reply.threadId && reply.threadId !== currentThreadId) {
    // The worker bound this tab to a fresh conversation for our first message.
    currentThreadId = reply.threadId
    renderTabBar()
  }
  input.value = ''
  input.style.height = 'auto'
  previewQueue.push(...previews)
  pending = []
  renderPending()
  armReplyWatchdog()
})

stopButton.addEventListener('click', async () => {
  stopButton.disabled = true
  await chrome.runtime.sendMessage({ type: 'chat/cancel', threadId: currentThreadId, windowId })
  setTimeout(() => {
    stopButton.disabled = false
  }, 800)
})

input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    form.requestSubmit()
  }
})

input.addEventListener('input', () => {
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight, 132)}px`
})

attachButton.addEventListener('click', () => fileInput.click())
fileInput.addEventListener('change', async () => {
  await addFiles(fileInput.files)
  fileInput.value = ''
})

input.addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.files ?? [])]
  if (files.length > 0) {
    event.preventDefault()
    void addFiles(files)
  }
})

document.addEventListener?.('dragover', (event) => event.preventDefault())
document.addEventListener?.('drop', (event) => {
  const files = [...(event.dataTransfer?.files ?? [])]
  if (files.length > 0) {
    event.preventDefault()
    void addFiles(files)
  }
})

for (const chipButton of document.querySelectorAll('.suggestion')) {
  chipButton.addEventListener('click', () => {
    input.value = chipButton.dataset.prompt || ''
    input.focus()
  })
}

jumpButton.addEventListener('click', () => {
  transcript.scrollTop = transcript.scrollHeight
  jumpButton.hidden = true
})

transcript.addEventListener('scroll', () => {
  const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80
  jumpButton.hidden = nearBottom
})

/* ──────────────────────────────── wiring ─────────────────────────────── */

async function refreshConnection() {
  try {
    const state = await chrome.runtime.sendMessage({ type: 'panel/state' })
    if (!state) return
    connected = Boolean(state.connected)
    port = state.port
    hostVersion = state.hostVersion ?? null
    versionChip.textContent = `v${state.version}`
    if (!connected) statusLine.textContent = state.lastError || 'Offline'
    renderStatus()
  } catch {
    statusLine.textContent = 'Reload the extension'
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'chat/list') {
    if (Array.isArray(message.threads)) {
      threadList = message.threads
      renderTabBar()
    }
    return false
  }
  if (message?.type === 'panel/tab') {
    // Another tab became active. Only follow tabs in this panel's own window.
    if (Number.isInteger(message.windowId) && windowId !== null && message.windowId !== windowId) return false
    const nextThread = message.threadId ?? null
    const sameTab = message.tabId === tabId
    if (message.tab) {
      tabTitle.textContent = message.tab.title || message.tab.url || ''
      tabTitle.title = message.tab.url || ''
      tabId = message.tab.id ?? tabId
    }
    if (nextThread === currentThreadId) return false
    if (sameTab) {
      // This tab was just bound to a fresh thread by our own first message:
      // adopt it and let the in-flight send populate the transcript. Reopening
      // here would race the send and could wipe the reply.
      currentThreadId = nextThread
      renderTabBar()
      return false
    }
    void openThread(nextThread)
    return false
  }
  // Every other chat frame belongs to one thread; ignore the ones that are not
  // the conversation this panel is showing.
  if (message?.threadId && message.threadId !== currentThreadId && message.threadId !== 'default') return false
  if (message?.type === 'chat/state') {
    disarmReplyWatchdog()
    entries = Array.isArray(message.entries) ? message.entries : []
    agentStatus = message.status || 'idle'
    // Approvals survive a worker restart because the Host includes them in
    // every snapshot; replacing the list keeps cards from leaking across turns.
    if (Array.isArray(message.approvals)) {
      approvals = message.approvals
      renderApprovals()
    }
    if (Array.isArray(message.questions)) {
      entries = [
        ...entries.filter((entry) => entry.role !== 'question'),
        ...questionEntries(message.questions)
      ]
    }
    renderTranscript()
    renderStatus()
    return false
  }
  if (message?.type === 'chat/entry') {
    disarmReplyWatchdog()
    const entry = message.entry
    if (entry?.role === 'user' && Array.isArray(entry.attachments) && entry.attachments.length > 0) {
      previewsByEntry.set(entry.id, previewQueue.splice(0, entry.attachments.length))
    }
    entries = [...entries, entry].slice(-300)
    watchForCapture(entry)
    renderTranscript()
    return false
  }
  if (message?.type === 'chat/status') {
    disarmReplyWatchdog()
    agentStatus = message.status || 'idle'
    renderStatus()
    return false
  }
  if (message?.type === 'chat/approval' && message.approval) {
    approvals = [...approvals.filter((entry) => entry.id !== message.approval.id), message.approval]
    renderApprovals()
    return false
  }
  if (message?.type === 'chat/question' && message.question) {
    entries = [
      ...entries.filter((entry) => !(entry.role === 'question' && entry.question.id === message.question.id)),
      ...questionEntries([message.question])
    ]
    renderTranscript()
    return false
  }
  if (message?.type === 'chat/question/clear') {
    entries = entries.filter((entry) => !(entry.role === 'question' && entry.question.id === message.id))
    renderTranscript()
    return false
  }
  if (message?.type === 'chat/approval/clear') {
    approvals = approvals.filter((entry) => entry.id !== message.id)
    renderApprovals()
    return false
  }
  if (message?.type === 'screenshot' && message.dataUrl) {
    appendImage(message.dataUrl, message.path, message.tabId ?? null)
    return false
  }
  if (message?.type === 'chat/error') {
    disarmReplyWatchdog()
    previewQueue = []
    // Use the Host's status when present: a rejected send is idle, but a
    // failed cancel leaves the turn running and the user needs Stop back.
    agentStatus = typeof message.status === 'string' ? message.status : 'idle'
    showError(message.message)
    renderStatus()
    return false
  }
  return false
})

/* ─────────────────────────────── threads ─────────────────────────────── */

function renderTabBar() {
  threadSelect.textContent = ''
  const known = new Set(threadList.map((thread) => thread.id))
  const options = [...threadList]
  if (currentThreadId && !known.has(currentThreadId)) options.unshift({ id: currentThreadId, title: null })
  for (const thread of options) {
    const option = document.createElement('option')
    option.value = thread.id
    option.textContent = thread.title || 'New conversation'
    threadSelect.append(option)
  }
  if (options.length === 0) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = 'No conversation yet'
    threadSelect.append(option)
  }
  threadSelect.value = currentThreadId ?? ''
  threadSelect.disabled = options.length === 0
}

function renderTab(state) {
  if (state.tab) {
    tabId = state.tab.id
    tabTitle.textContent = state.tab.title || state.tab.url || ''
    tabTitle.title = state.tab.url || ''
  } else {
    tabId = null
    tabTitle.textContent = ''
  }
  if (Array.isArray(state.threads)) threadList = state.threads
  const next = state.threadId ?? null
  if (next !== currentThreadId) {
    void openThread(next)
  } else {
    renderTabBar()
  }
}

/** Switch the panel to one thread (or to the empty state for `null`). */
async function openThread(threadId) {
  currentThreadId = threadId ?? null
  entries = []
  previewsByEntry.clear()
  previewQueue = []
  approvals = []
  agentStatus = 'idle'
  renderTranscript()
  renderApprovals()
  renderTabBar()
  if (!currentThreadId) {
    renderStatus()
    return
  }
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'chat/open', threadId: currentThreadId })
    if (reply?.ok && reply.threadId === currentThreadId) {
      entries = Array.isArray(reply.entries) ? reply.entries : []
      approvals = Array.isArray(reply.approvals) ? reply.approvals : []
      if (Array.isArray(reply.questions) && reply.questions.length > 0) {
        entries = [...entries, ...questionEntries(reply.questions)]
      }
      const restored = Array.isArray(reply.images) && reply.images.length > 0
        ? reply.images
        : (reply.screenshot?.dataUrl
            ? [{
                id: 'shot-open',
                role: 'image',
                dataUrl: reply.screenshot.dataUrl,
                path: reply.screenshot.path,
                tabId: reply.screenshot.tabId ?? null
              }]
            : [])
      if (restored.length > 0) entries = [...entries, ...restored]
      agentStatus = reply.status || 'idle'
      renderTranscript()
      renderApprovals()
    }
  } catch {
    // The worker is starting; the next snapshot recovers.
  }
  renderStatus()
}

async function boot() {
  renderStatus()
  renderTabBar()
  await refreshConnection()
  try {
    const win = await chrome.windows.getCurrent()
    windowId = win?.id ?? null
  } catch {
    windowId = null
  }
  try {
    const state = await chrome.runtime.sendMessage({ type: 'panel/state', windowId })
    if (state) {
      if (state.version) versionChip.textContent = `v${state.version}`
      hostVersion = state.hostVersion ?? hostVersion
      renderTab(state)
    }
  } catch {
    // The worker is starting; polling recovers.
  }
}

threadSelect.addEventListener('change', () => {
  const threadId = threadSelect.value
  if (!threadId || threadId === currentThreadId) return
  void (async () => {
    await chrome.runtime.sendMessage({ type: 'panel/thread', windowId, threadId })
    await openThread(threadId)
  })()
})

newThreadButton.addEventListener('click', () => {
  void (async () => {
    const reply = await chrome.runtime.sendMessage({ type: 'panel/newThread', windowId })
    if (reply?.ok && reply.threadId) await openThread(reply.threadId)
  })()
})

void boot()
setInterval(refreshConnection, 2500)

/* ────────────────────────────── panel presence ───────────────────────── */
function announcePresence(open = true) {
  try {
    void chrome.runtime.sendMessage({ type: 'panel/presence', open }).catch(() => {})
  } catch {
    // The worker may be restarting.
  }
}

announcePresence(true)
const presenceTimer = setInterval(() => announcePresence(true), 10_000)
window.addEventListener('pagehide', () => {
  clearInterval(presenceTimer)
  announcePresence(false)
})
