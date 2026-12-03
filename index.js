/**
 * DSH Browser Extension — Host half.
 *
 * Registers the `browser_*` tools and runs the loopback bridge that a Chrome
 * extension dials. The extension half lives in `./extension`; a browser tab is
 * never required for the tools to exist, only for them to succeed.
 *
 * Failure here must never take the harness down: the bridge catches listen
 * errors and reports them through `browser_status` instead of throwing at boot.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createBridge } from './lib/bridge.js'
import { createThreads } from './lib/threads.js'
import { registerBrowserTools } from './lib/tools.js'

/** Plugin name registered with the Loader. */
export const name = 'browser-companion'

/** Host services this plugin consumes. */
export const inject = ['tools']

/** The running Host half's version, so a stale process is visible from outside. */
function pluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/** A blank YAML value (`port:`) coerces to 0; only accept real numbers. */
function numberConfig(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const port = numberConfig(config.port, 8787)
  const commandTimeoutMs = numberConfig(config.commandTimeoutMs, null)
  const allowEvaluate = config.allowEvaluate === true
  const bridge = createBridge({
    port,
    ...(typeof config.token === 'string' && config.token.length > 0 ? { token: config.token } : {}),
    ...(commandTimeoutMs !== null ? { commandTimeoutMs } : {}),
    allowEvaluate,
    pluginVersion: pluginVersion()
  })

  ctx.effect(() => {
    void bridge.start()
    return () => bridge.stop()
  })

  const threads = createThreads({
    ctx,
    cwd: typeof config.chatCwd === 'string' && config.chatCwd.length > 0 ? config.chatCwd : homedir(),
    ...(typeof config.attachmentDir === 'string' && config.attachmentDir.length > 0 ? { attachmentDir: config.attachmentDir } : {}),
    ...(typeof config.toolPolicy === 'string' ? { toolPolicy: config.toolPolicy } : {}),
    // The DSH web GUI also answers approvals/questions. Only claim them while a
    // side panel is actually open; a connected socket with the panel closed
    // must not starve the GUI.
    isExtensionConnected: () => {
      const status = bridge.status()
      return status.connected && status.panelOpen === true
    }
  })

  ctx.effect(() => {
    const off = threads.subscribe((message) => bridge.broadcast(message))
    void threads.load()
    return () => {
      off()
      threads.dispose()
    }
  })

  bridge.setDisconnectHandler(() => threads.disconnectAll())

  /** Resolve the thread a frame belongs to; older panels send no id. */
  function threadIdOf(message) {
    return typeof message?.threadId === 'string' && message.threadId.length > 0 ? message.threadId : 'default'
  }

  /** A thread snapshot plus the picker's thread list. */
  function panelSnapshot(threadId) {
    return { ...threads.snapshot(threadId), threads: threads.list() }
  }

  bridge.setChatHandler(async (message) => {
    if (message.type === 'chat/list') return { type: 'chat/list', threads: threads.list() }
    const threadId = threadIdOf(message)
    if (message.type === 'chat/open') {
      // Snapshot from the open result directly: re-snapshotting would create a
      // registry row for a tab that has not sent anything yet.
      const opened = await threads.open(threadId)
      return { ...opened, threads: threads.list() }
    }
    if (message.type === 'chat/cancel') {
      await threads.cancel(threadId)
      return panelSnapshot(threadId)
    }
    if (message.type === 'chat/approval') {
      if (!threads.answerApproval(threadId, message.id, message.decision)) {
        throw new Error('That approval is no longer pending.')
      }
      return panelSnapshot(threadId)
    }
    if (message.type === 'chat/answer') {
      if (!threads.answerQuestion(threadId, message.id, message.answers)) {
        throw new Error('That answer is no longer valid. Reopen the card and try again.')
      }
      return panelSnapshot(threadId)
    }
    await threads.send(threadId, message.text, message.attachments)
    return panelSnapshot(threadId)
  }, (message) => threads.statusOf(threadIdOf(message)))

  ctx.effect(() => {
    const disposers = registerBrowserTools(ctx, bridge, {
      allowEvaluate,
      ...(typeof config.screenshotDir === 'string' ? { screenshotDir: config.screenshotDir } : {})
    })
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // A disposed scope may already have unregistered it.
        }
      }
    }
  })
}
