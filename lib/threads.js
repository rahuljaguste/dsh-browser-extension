/**
 * Threads: one DSH Session per browser tab, created on demand.
 *
 * A thread is a `createChat` instance with its own session id, transcript and
 * pending prompts. This manager owns the registry (title + recency), creates
 * instances lazily, tags every outbound frame with its `threadId`, and keeps
 * the registry on disk so tabs survive a restart.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createChat } from './chat.js'

const MAX_THREADS = 100

function stateRoot() {
  return process.env.DSH_HOME ? join(process.env.DSH_HOME, 'browser-companion') : join(homedir(), '.dsh', 'browser-companion')
}

/**
 * @param {object} options
 * @param {import('@deepseek-ai/cordis').Context} options.ctx
 * @param {string} options.cwd
 * @param {string} [options.baseDir]
 */
export function createThreads(options) {
  const { ctx, cwd } = options
  const baseDir = options.baseDir ?? stateRoot()
  const threadsDir = join(baseDir, 'threads')
  const registryFile = join(baseDir, 'threads.json')

  /** id -> chat instance */
  const chats = new Map()
  /** id -> { title, updatedAt } */
  const meta = new Map()
  const listeners = new Set()
  let loading = null

  function emit(message) {
    for (const listener of listeners) {
      try {
        listener(message)
      } catch {
        // A panel listener must never break a thread.
      }
    }
  }

  function touch(id) {
    const entry = meta.get(id)
    if (entry) entry.updatedAt = new Date().toISOString()
  }

  async function persist() {
    try {
      await mkdir(baseDir, { recursive: true, mode: 0o700 })
      const entries = [...meta.entries()]
        .sort((a, b) => String(b[1].updatedAt).localeCompare(String(a[1].updatedAt)))
        .slice(0, MAX_THREADS)
      const document = { version: 1, threads: Object.fromEntries(entries) }
      await writeFile(registryFile, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    } catch (error) {
      console.warn('[browser-companion] cannot persist the thread registry:', error?.message ?? String(error))
    }
  }

  async function load() {
    if (loading) return await loading
    loading = (async () => {
      try {
        const parsed = JSON.parse(await readFile(registryFile, 'utf8'))
        for (const [id, entry] of Object.entries(parsed?.threads ?? {})) {
          if (typeof id !== 'string' || id.length === 0) continue
          meta.set(id, {
            title: typeof entry?.title === 'string' ? entry.title : null,
            updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString()
          })
        }
      } catch {
        // First run, or an unreadable registry: start empty.
      }
    })()
    return await loading
  }

  /** Create (or return) the chat instance for one thread id. */
  function get(id) {
    const existing = chats.get(id)
    if (existing) return existing

    if (!meta.has(id)) meta.set(id, { title: null, updatedAt: new Date().toISOString() })
    const chat = createChat({
      ctx,
      cwd,
      ...(options.attachmentDir === undefined ? {} : { attachmentDir: options.attachmentDir }),
      ...(options.toolPolicy === undefined ? {} : { toolPolicy: options.toolPolicy }),
      ...(options.isExtensionConnected === undefined ? {} : { isExtensionConnected: options.isExtensionConnected }),
      stateFile: join(threadsDir, `${id}.json`)
    })
    chats.set(id, chat)
    chat.subscribe((message) => {
      const entry = meta.get(id)
      if (message.type === 'chat/entry') {
        if (entry && !entry.title && message.entry?.role === 'user' && typeof message.entry.text === 'string') {
          entry.title = message.entry.text.replace(/\s+/g, ' ').trim().slice(0, 40) || null
        }
        touch(id)
        if (entry?.title) void persist()
      }
      if (message.type === 'chat/status') touch(id)
      emit({ ...message, threadId: id })
    })
    return chat
  }

  function snapshot(id) {
    return {
      threadId: id,
      title: meta.get(id)?.title ?? null,
      ...get(id).snapshot()
    }
  }

  function list() {
    return [...meta.entries()]
      .map(([id, entry]) => ({ id, title: entry.title, updatedAt: entry.updatedAt }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }

  function statusOf(id) {
    if (typeof id !== 'string' || id.length === 0) return 'idle'
    return chats.get(id)?.snapshot().status ?? 'idle'
  }

  async function open(id) {
    await load()
    // A tab always has a derived id; until its first message there is nothing
    // to replay and no reason to occupy a row in the picker.
    if (!meta.has(id) && !existsSync(join(threadsDir, `${id}.json`))) {
      return { threadId: id, title: null, sessionId: null, status: 'idle', entries: [], approvals: [], questions: [], error: null }
    }
    await get(id).prepare()
    return snapshot(id)
  }

  async function send(id, text, attachments) {
    await load()
    await get(id).send(text, attachments)
    return snapshot(id)
  }

  async function cancel(id) {
    const chat = chats.get(id)
    if (!chat) {
      return { threadId: id, title: meta.get(id)?.title ?? null, sessionId: null, status: 'idle', entries: [], approvals: [], questions: [], error: null }
    }
    await chat.cancel()
    return snapshot(id)
  }

  function answerApproval(id, approvalId, decision) {
    return get(id).answerApproval(approvalId, decision)
  }

  function answerQuestion(id, questionId, answers) {
    return get(id).answerQuestion(questionId, answers)
  }

  function disconnectAll() {
    for (const chat of chats.values()) chat.handleExtensionDisconnect()
  }

  function dispose() {
    for (const chat of chats.values()) chat.dispose()
    chats.clear()
    listeners.clear()
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    get,
    list,
    snapshot,
    statusOf,
    open,
    send,
    cancel,
    answerApproval,
    answerQuestion,
    disconnectAll,
    dispose,
    subscribe,
    load
  }
}
