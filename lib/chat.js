/**
 * Host-side chat: one dedicated DSH Session that the browser side panel talks to.
 *
 * The panel is only a client. The agent, the model, the tools and the permissions
 * all stay in DSH; this module creates the Session, admits prompts, and maps the
 * Session's durable event log into transcript entries the panel can render.
 *
 * Durable events arrive as the agent commits them (`user/message`,
 * `assistant/message`, `tool/call`, `tool/result`, `turn/start`, `turn/end`), so
 * assistant text appears per step rather than per token. Token-level streaming
 * lives in the Host's transient attempt stream, which is not part of the log.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/** Tool policies for the sidebar Session. Shell and file mutations are the risk. */
const TOOL_POLICIES = {
  open: [],
  // plugin_manager every call asks for danger-full-access approval and can
  // install Host code; a browser chat has no reason to hold it.
  'no-shell': ['bash', 'pwsh', 'write', 'edit', 'terminal', 'str_replace_editor', 'plugin_manager'],
  'browser-only': ['bash', 'pwsh', 'write', 'edit', 'terminal', 'str_replace_editor', 'plugin_manager', 'read', 'read_image', 'glob', 'grep']
}

const MAX_ENTRIES = 300
const MAX_TEXT = 12000
/** Hard limits on what the extension may push through the bridge. */
const MAX_MESSAGE_CHARS = 32_000
const MAX_ATTACHMENTS = 6
const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024
/** The whole `chat/send` frame is base64-inflated and capped at 64 MiB by ws.js. */
const MAX_TOTAL_ATTACHMENT_BYTES = 40 * 1024 * 1024

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

function clip(text, max = MAX_TEXT) {
  const value = String(text ?? '')
  return value.length > max ? value.slice(0, max) + '\n… (truncated)' : value
}

function preview(value, max = 140) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

/**
 * Map one durable Session event into panel entries.
 * Pure so the shapes can be tested without a running Harness.
 * @returns {{ entries: object[], status?: 'working'|'idle' }}
 */
export function mapSessionEvent(sessionId, event) {
  const data = event?.data ?? {}
  switch (event?.type) {
    case 'user/message': {
      // Injected context (runtime-context, skill-catalog, time-context) is a
      // user/message too. Only real prompts belong in the transcript.
      const kind = data.source?.kind
      if (kind !== undefined && kind !== 'user' && kind !== 'user-rpc') return { entries: [] }
      const parts = data.content ?? data.message?.content ?? []
      const text = textOf(parts)
      const attachments = Array.isArray(parts)
        ? parts
            .filter((part) => part && (part.type === 'image' || part.type === 'file'))
            .map((part) => part.type === 'file'
              ? { kind: 'file', name: part.name ?? part.attachment?.name ?? 'file' }
              : { kind: 'image', name: part.name ?? 'image' })
        : []
      if (!text.trim() && attachments.length === 0) return { entries: [] }
      return { entries: [{ id: `u${event.seq}`, seq: event.seq, role: 'user', text: clip(text), attachments }] }
    }
    case 'assistant/message': {
      const message = data.message ?? {}
      const text = textOf(message.content ?? data.content)
      if (!text.trim()) return { entries: [] }
      return { entries: [{ id: `a${event.seq}`, seq: event.seq, role: 'assistant', text: clip(text) }] }
    }
    case 'tool/call': {
      return {
        entries: [{
          id: `t${event.seq}`,
          seq: event.seq,
          role: 'tool',
          callId: data.callId ?? null,
          name: String(data.name ?? 'tool'),
          detail: preview(data.arguments),
          state: 'running'
        }]
      }
    }
    case 'tool/result': {
      const message = data.message ?? {}
      const callId = message.toolCallId ?? data.callId ?? null
      const text = textOf(message.content)
      return {
        entries: [{
          id: `r${event.seq}`,
          seq: event.seq,
          role: 'tool-result',
          callId,
          isError: message.isError === true || data.isError === true,
          detail: preview(text)
        }]
      }
    }
    case 'turn/start':
      return { entries: [], status: 'working' }
    case 'turn/end':
      return { entries: [], status: 'idle' }
    case 'assistant/attempt': {
      const stream = data.stream
      const failed = stream?.error ?? data.error
      if (!failed) return { entries: [] }
      const message = failed.message ?? failed
      return {
        entries: [{
          id: `e${event.seq}`,
          seq: event.seq,
          role: 'error',
          text: clip(typeof message === 'string' ? message : (message.message ?? String(message)))
        }]
      }
    }
    default:
      return { entries: [] }
  }
}

/**
 * @param {object} options
 * @param {import('@deepseek-ai/cordis').Context} options.ctx
 * @param {string} options.cwd - working directory for the companion Session.
 * @param {number} [options.maxEntries]
 */
export function createChat({
  ctx,
  cwd,
  attachmentDir,
  toolPolicy = 'no-shell',
  maxEntries = MAX_ENTRIES,
  maxTotalAttachmentBytes = MAX_TOTAL_ATTACHMENT_BYTES,
  questionTimeoutMs = 5 * 60 * 1000,
  isExtensionConnected = () => true,
  stateFile: stateFileOption
}) {
  const filesDir = attachmentDir
    ?? join(process.env.DSH_HOME ? process.env.DSH_HOME : join(homedir(), '.dsh'), 'browser-companion', 'attachments')
  const state = {
    sessionId: null,
    status: 'idle',
    entries: [],
    error: null
  }
  const stateFile = stateFileOption
    ?? join(process.env.DSH_HOME ? process.env.DSH_HOME : join(homedir(), '.dsh'), 'browser-companion', 'chat.json')
  const approvals = new Map()
  const restricted = new WeakSet()
  const denyPattern = TOOL_POLICIES[toolPolicy] ?? TOOL_POLICIES['no-shell']
  const listeners = new Set()
  let creating = null
  let disposed = false

  function emit(message) {
    for (const listener of listeners) {
      try {
        listener(message)
      } catch {
        // A panel listener must never break the session.
      }
    }
  }

  function pushEntries(entries) {
    if (entries.length === 0) return
    state.entries.push(...entries)
    if (state.entries.length > maxEntries) state.entries = state.entries.slice(-maxEntries)
    for (const entry of entries) emit({ type: 'chat/entry', entry })
  }

  function setStatus(status) {
    if (status === state.status) return
    state.status = status
    emit({ type: 'chat/status', status })
  }

  /** Resolve the controller lazily: it is mounted by the API stack, not by us. */
  function controller() {
    const service = ctx.get('sessionController')
    if (!service) throw new Error('The Harness session controller is not available in this profile.')
    return service
  }

  async function persistSession(sessionId) {
    try {
      await mkdir(join(stateFile, '..'), { recursive: true, mode: 0o700 })
      await writeFile(stateFile, JSON.stringify({ sessionId, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 })
    } catch (error) {
      console.warn('[browser-companion] cannot persist the chat session:', error?.message ?? String(error))
    }
  }

  async function loadPersistedSession() {
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'))
      if (parsed && typeof parsed.sessionId === 'string' && parsed.sessionId.length > 0) {
        state.sessionId = parsed.sessionId
        return parsed.sessionId
      }
    } catch {
      // First run.
    }
    return null
  }

  async function ensureSession() {
    if (state.sessionId) return state.sessionId
    if (!creating) {
      creating = (async () => {
        const created = await controller().create({ cwd })
        state.sessionId = created.sessionId
        await persistSession(created.sessionId)
        try {
          await applyToolPolicy()
        } catch {
          // A policy that cannot be applied must not block the first message.
        }
        emit({ type: 'chat/session', sessionId: created.sessionId })
        return created.sessionId
      })().finally(() => {
        creating = null
      })
    }
    return await creating
  }

  /**
   * Apply the sidebar tool policy to the chat agent's own scope.
   *
   * `restrict()` rejects names the profile does not mount, so each tool is
   * denied individually and unknown ones are skipped. Runs before the prompt so
   * the turn's request is assembled without the denied schemas.
   */
  async function applyToolPolicy() {
    if (!denyPattern || denyPattern.length === 0) return
    if (!state.sessionId) return

    // `agents` only knows live Agents. A Session restored from chat.json has no
    // live Agent until something resumes it; sessionController.resolveAgent()
    // owns that resume path. If the Agent still cannot be reached, fail closed:
    // this policy is the prompt-injection boundary for the sidebar Session.
    const agents = ctx.get('agents')
    let agent = typeof agents?.get === 'function' ? agents.get(state.sessionId) : undefined
    if (!agent) {
      const sessions = ctx.get('sessionController')
      if (typeof sessions?.resolveAgent === 'function') {
        try {
          // The API returns `{ agent } | { error }`, not a bare Agent.
          const resolved = await sessions.resolveAgent(state.sessionId)
          agent = resolved?.agent ?? (resolved?.ctx ? resolved : undefined)
        } catch {
          agent = undefined
        }
      }
    }
    if (!agent) {
      throw new Error(
        `Cannot apply tool policy "${toolPolicy}" to the chat Session. ` +
        'Refusing to send without it; set `toolPolicy: open` only if you accept the full profile tools.'
      )
    }
    if (restricted.has(agent)) return

    const scope = agent.ctx
    if (!scope?.tools?.restrict) {
      throw new Error(`Cannot apply tool policy "${toolPolicy}": the chat Session has no tool scope.`)
    }

    // Restrict one tool at a time: restrict() rejects names this profile does not
    // mount, and a single unknown name must not drop the whole policy. If the
    // scope can report which tools are mounted, a mounted tool that still could
    // not be restricted is a real failure, not a no-op.
    const mounted = typeof scope.tools.get === 'function'
      ? denyPattern.filter((name) => {
          try {
            return Boolean(scope.tools.get(name))
          } catch {
            return false
          }
        })
      : []
    const applied = []
    for (const name of denyPattern) {
      try {
        scope.tools.restrict({ deny: [name] })
        applied.push(name)
      } catch {
        // Not mounted here; nothing to deny.
      }
    }
    const missed = mounted.filter((name) => !applied.includes(name))
    if (missed.length > 0) {
      throw new Error(`Cannot apply tool policy "${toolPolicy}" to mounted tool(s): ${missed.join(', ')}.`)
    }
    restricted.add(agent)
    if (applied.length > 0) {
      console.warn(`[browser-companion] chat tool policy "${toolPolicy}" denies: ${applied.join(', ')}`)
    }
  }

  /**
   * Rebuild the transcript from the durable log. This is what makes the panel
   * survive an app restart: the Session outlives the process, the in-memory
   * entries do not.
   */
  async function backfill() {
    if (state.entries.length > 0) return
    const sessionId = state.sessionId ?? (await loadPersistedSession())
    if (!sessionId) return
    try {
      // Read the durable log directly: a page cursor of -1 means "no events"
      // to the paginator, so the query observation is the honest source here.
      const query = ctx.get('sessionQuery')
      if (!query?.observeSession) throw new Error('The Harness session query service is not available.')
      const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
      try {
        const events = Array.isArray(observation.events) ? observation.events : []
        const restored = []
        for (const event of events) {
          const mapped = mapSessionEvent(sessionId, event)
          restored.push(...mapped.entries)
        }
        if (restored.length > 0) {
          state.entries = restored.slice(-maxEntries)
          emit({ type: 'chat/restored', entries: state.entries })
        }
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    } catch (error) {
      // A deleted or unreadable session starts over instead of failing the panel.
      const message = String(error?.message ?? error)
      if (/not-found|not found/i.test(message)) {
        state.sessionId = null
        state.entries = []
      } else {
        console.warn('[browser-companion] cannot replay the chat history:', message)
      }
    }
  }

  /** Load persisted identity and replay history once per process. */
  let prepared = null
  function prepare() {
    if (!prepared) prepared = backfill().catch(() => {})
    return prepared
  }

  async function cancel() {
    if (!state.sessionId) return
    // If cancellation fails the turn may still be running, so leave the status
    // untouched: the error frame carries it and the panel keeps Stop available.
    await controller().cancel({ sessionId: state.sessionId })
    setStatus('idle')
    settleApprovals('rejected')
    settleQuestions('The turn was cancelled before the question was answered.')
  }

  function onSessionEvent(session, event) {
    if (disposed) return
    if (!state.sessionId || session?.id !== state.sessionId) return
    const mapped = mapSessionEvent(state.sessionId, event)
    pushEntries(mapped.entries)
    if (mapped.status) setStatus(mapped.status)
    // A closed turn leaves no decision to collect: retire stale approval cards
    // instead of waiting for the five-minute timeout.
    if (event?.type === 'turn/end') {
      settleApprovals('rejected')
      settleQuestions('The turn ended before the question was answered.')
    }
  }

  const offSessionEvent = ctx.on('session/event', onSessionEvent, { global: true })

  /**
   * Approvals: when the app window is elsewhere, the panel is the only human
   * surface for this Session. Requests are forwarded there and fail closed if
   * nobody answers.
   */
  // `prepend` matters: the API layer registers its own answerer when the app
  // boots, which forwards these requests to the web GUI. Without prepending, the
  // GUI claims them first and the panel never sees them.
  const offApproval = ctx.on('approval/request', async (request, next) => {
    if (!request?.agent || request.agent.id !== state.sessionId) return await next()
    if (!isExtensionConnected()) return await next()
    const id = randomUUID()
    const approval = {
      id,
      toolName: String(request.toolName ?? 'tool'),
      reason: typeof request.reason === 'string' ? request.reason : ''
    }
    return await new Promise((resolve) => {
      let timer = null
      const finish = (decision) => {
        if (timer) clearTimeout(timer)
        timer = null
        request.signal?.removeEventListener?.('abort', onAbort)
        approvals.delete(id)
        emit({ type: 'chat/approval/clear', id })
        resolve(decision)
      }
      const onAbort = () => finish('rejected')
      timer = setTimeout(() => finish('rejected'), 5 * 60 * 1000)
      timer.unref?.()
      if (request.signal?.aborted) {
        finish('rejected')
        return
      }
      request.signal?.addEventListener?.('abort', onAbort, { once: true })
      approvals.set(id, {
        approval,
        resolve: (decision) => finish(decision === 'allow' ? 'allowed-once' : 'rejected')
      })
      emit({ type: 'chat/approval', approval })
    })
  }, { prepend: true })

  /** Resolve one pending approval from the panel. */
  function answerApproval(id, decision) {
    const waiting = approvals.get(id)
    if (!waiting) return false
    waiting.resolve(decision)
    return true
  }

  /** Resolve every pending approval, e.g. on cancel or disposal. */
  function settleApprovals(decision) {
    for (const [id, waiting] of approvals) {
      approvals.delete(id)
      waiting.resolve(decision)
    }
  }

  /**
   * `ask_user_question` blocks the turn until a human answers. The panel is the
   * only human surface for this Session, so the batch is forwarded there and the
   * Host's `user-questions/request` waterfall waits for it.
   */
  const questions = new Map()

  const offQuestions = ctx.on('user-questions/request', async (request, next) => {
    if (!request?.agent || request.agent.id !== state.sessionId) return await next()
    if (!isExtensionConnected()) return await next()
    const id = randomUUID()
    const payload = {
      id,
      questions: (Array.isArray(request.questions) ? request.questions : []).map((item) => ({
        id: String(item?.id ?? ''),
        question: String(item?.question ?? ''),
        ...(item?.header ? { header: String(item.header) } : {}),
        ...(typeof item?.detail === 'string' && item.detail ? { detail: item.detail } : {}),
        ...(item?.intent !== undefined ? { intent: item.intent } : {}),
        ...(Array.isArray(item?.options)
          ? {
              options: item.options.map((option) => ({
                label: String(option?.label ?? ''),
                ...(option?.description ? { description: String(option.description) } : {})
              }))
            }
          : {}),
        ...(item?.multiSelect === true ? { multiSelect: true } : {}),
        ...(typeof item?.detail === 'string' && item.detail.length > 0 ? { detail: item.detail } : {}),
        ...(item?.intent === undefined ? {} : { intent: item.intent })
      }))
    }

    return await new Promise((resolve, reject) => {
      let timer = null
      const clearTimer = () => {
        if (timer) clearTimeout(timer)
        timer = null
      }
      const finish = (answers) => {
        clearTimer()
        request.signal?.removeEventListener?.('abort', onAbort)
        questions.delete(id)
        emit({ type: 'chat/question/clear', id })
        resolve({ answers })
      }
      const cancel = (error) => {
        clearTimer()
        request.signal?.removeEventListener?.('abort', onAbort)
        if (!questions.has(id)) return
        questions.delete(id)
        emit({ type: 'chat/question/clear', id })
        reject(error)
      }
      const onAbort = () => cancel(new Error('ask_user_question was aborted before the user answered'))
      questions.set(id, { payload, finish, cancel })
      if (request.signal?.aborted) {
        onAbort()
        return
      }
      request.signal?.addEventListener?.('abort', onAbort, { once: true })
      // A question is a blocking waterfall. Without a deadline, closing the
      // panel or ignoring the card would hang the turn forever.
      timer = setTimeout(() => cancel(new Error('The user did not answer the question in time.')), questionTimeoutMs)
      timer.unref?.()
      emit({ type: 'chat/question', question: payload })
    })
  }, { prepend: true })

  /** Accept one answer batch from the panel; false when the id is unknown. */
  function answerQuestion(id, answers) {
    const waiting = questions.get(id)
    if (!waiting) return false
    const normalized = (Array.isArray(answers) ? answers : []).map((answer) => ({
      id: String(answer?.id ?? ''),
      selected: Array.isArray(answer?.selected) ? answer.selected.map(String) : [],
      ...(typeof answer?.custom === 'string' && answer.custom.trim().length > 0
        ? { custom: answer.custom }
        : {})
    }))
    const offered = new Map(waiting.payload.questions.map((question) => [question.id, question]))
    if (normalized.length !== offered.size) return false
    const seen = new Set()
    for (const answer of normalized) {
      const question = offered.get(answer.id)
      if (!question || seen.has(answer.id)) return false
      if (new Set(answer.selected).size !== answer.selected.length) return false
      const labels = new Set((Array.isArray(question.options) ? question.options : []).map((option) => option.label))
      if (answer.selected.some((label) => !labels.has(label))) return false
      if (!question.multiSelect && answer.selected.length > 1) return false
      seen.add(answer.id)
    }
    if (seen.size !== offered.size) return false
    waiting.finish(normalized)
    return true
  }

  /**
   * Retire open question cards. Reject rather than resolving empty selections:
   * DSH treats an empty answer as an explicit human skip, which the user never
   * gave.
   */
  function settleQuestions(reason = 'The question was cancelled before the user answered.') {
    for (const [, waiting] of questions) {
      waiting.cancel(new Error(reason))
    }
  }

  /** Fail closed when the extension disconnects with cards still pending. */
  function handleExtensionDisconnect() {
    settleApprovals('rejected')
    settleQuestions('The browser companion disconnected before the question was answered.')
  }

  /**
   * Build prompt parts: text first, then encoded images (admitted by the
   * attachment store) and generic files (saved verbatim, surfaced to the model
   * as a readable path).
   */
  async function buildContent(text, attachments) {
    const parts = []
    const trimmed = String(text ?? '').trim()
    if (trimmed.length > MAX_MESSAGE_CHARS) {
      throw new Error(`Messages are limited to ${MAX_MESSAGE_CHARS} characters.`)
    }
    if (trimmed) parts.push({ type: 'text', text: trimmed })
    if (attachments.length > MAX_ATTACHMENTS) {
      throw new Error(`At most ${MAX_ATTACHMENTS} attachments per message.`)
    }
    // Validate the whole batch before writing anything: a later attachment
    // tripping a limit must not leave earlier files orphaned on disk.
    const validated = []
    let totalBytes = 0
    for (const attachment of attachments) {
      const name = typeof attachment?.name === 'string' && attachment.name ? attachment.name : 'attachment'
      const data = typeof attachment?.data === 'string' ? attachment.data : ''
      if (!data) continue
      if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new Error(`"${name}" is not valid base64.`)
      }
      const bytes = Buffer.from(data, 'base64')
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new Error(`"${name}" is larger than 12 MB.`)
      }
      totalBytes += bytes.length
      if (totalBytes > maxTotalAttachmentBytes) {
        const limit = maxTotalAttachmentBytes >= 1024 * 1024
          ? `${Math.round(maxTotalAttachmentBytes / (1024 * 1024))} MB`
          : `${maxTotalAttachmentBytes} bytes`
        throw new Error(`Attachments are limited to ${limit} per message.`)
      }
      const mediaType = typeof attachment?.mediaType === 'string' ? attachment.mediaType : 'application/octet-stream'
      validated.push({ name, data, bytes, mediaType })
    }

    for (const item of validated) {
      if (item.mediaType.startsWith('image/')) {
        parts.push({ type: 'image', data: item.data, mediaType: item.mediaType, name: item.name })
        continue
      }
      // The prompt path accepts only upload receipts for generic files, and a
      // receipt belongs to the client upload RPC. Save the bytes ourselves and
      // hand the model the same thing it would get anyway: a readable path.
      await mkdir(filesDir, { recursive: true, mode: 0o700 })
      const safe = basename(item.name).replace(/[^\w.\-() ]+/g, '_').slice(0, 80) || 'attachment'
      const path = join(filesDir, `${Date.now()}-${randomBytes(3).toString('hex')}-${safe}`)
      await writeFile(path, item.bytes, { mode: 0o600 })
      parts.push({ type: 'text', text: `[Attached file: ${item.name} — saved at ${path}]` })
    }
    return parts
  }

  async function send(text, attachments = []) {
    state.error = null
    const parts = await buildContent(text, Array.isArray(attachments) ? attachments : [])
    if (parts.length === 0) throw new Error('Type a message or attach a file.')
    const sessionId = await ensureSession()
    await applyToolPolicy()
    setStatus('working')
    const requestId = `companion-${randomUUID()}`
    try {
      await controller().prompt(
        { sessionId, content: parts, requestId },
        new AbortController().signal
      )
    } catch (error) {
      setStatus('idle')
      state.error = String(error?.message ?? error)
      throw error
    }
    return snapshot()
  }

  function snapshot() {
    return {
      sessionId: state.sessionId,
      status: state.status,
      entries: [...state.entries],
      approvals: [...approvals.values()].map((entry) => entry.approval),
      questions: [...questions.values()].map((entry) => entry.payload),
      error: state.error
    }
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function dispose() {
    disposed = true
    listeners.clear()
    settleApprovals('cancelled')
    settleQuestions('The browser companion is shutting down before the question was answered.')
    try {
      offSessionEvent?.()
      offApproval?.()
      offQuestions?.()
    } catch {
      // The scope may already be gone.
    }
  }

  return {
    send,
    cancel,
    answerApproval,
    answerQuestion,
    handleExtensionDisconnect,
    snapshot,
    subscribe,
    dispose,
    ensureSession,
    prepare,
    backfill
  }
}
