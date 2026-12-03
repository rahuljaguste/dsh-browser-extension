/**
 * Thread manager tests: one DSH Session per thread, tagged frames, registry.
 * Fakes the Cordis context; no Harness and no browser.
 */
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createThreads } from '../lib/threads.js'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ✓ ${name}`)
  else {
    failures += 1
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const sessionListeners = []
const created = []
const prompts = []
const ctx = {
  get(name) {
    if (name === 'sessionController') {
      return {
        async create(request) {
          created.push(request)
          return { sessionId: `session-${created.length}` }
        },
        async prompt(request) {
          prompts.push(request)
          return { accepted: true }
        },
        async cancel() {
          return { accepted: true }
        },
        async page() {
          return { records: [] }
        }
      }
    }
    if (name === 'sessionQuery') {
      return { async observeSession() { return { events: [], [Symbol.dispose]() {} } } }
    }
    if (name === 'agents') {
      return {
        get: () => ({
          id: 'x',
          ctx: { tools: { restrict: () => () => {}, get: () => undefined } }
        })
      }
    }
    return undefined
  },
  on(name, handler) {
    if (name === 'session/event' || name === 'approval/request' || name === 'user-questions/request') {
      sessionListeners.push({ name, handler })
    }
    return () => {}
  },
  tools: { schemas: () => [] }
}

const baseDir = await mkdtemp(join(tmpdir(), 'threads-'))
const threads = createThreads({ ctx, cwd: '/tmp', baseDir })
const events = []
threads.subscribe((message) => events.push(message))

const empty = await threads.open('tab-fresh')
check('opening an untouched tab yields an empty thread', empty.entries.length === 0 && empty.title === null)
check('an untouched thread is not listed', !threads.list().some((thread) => thread.id === 'tab-fresh'))

const first = await threads.open('tab-a')
check('open reports an empty thread', first.threadId === 'tab-a' && first.status === 'idle' && first.entries.length === 0)

// A Session is created on the first message, not on open.
await threads.send('tab-a', 'first tab question', [])
check('the first message creates a session', created.length === 1 && prompts.length === 1)

const emit = (sessionId, event) => {
  for (const { name, handler } of sessionListeners) {
    if (name === 'session/event') handler({ id: sessionId }, event)
  }
}
emit('session-1', { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'first tab question' }], source: { kind: 'user' } } })
emit('session-1', { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first tab answer' }] } } })

const tagged = events.filter((message) => message.type === 'chat/entry')
check('events are tagged with their thread', tagged.length === 2 && tagged.every((message) => message.threadId === 'tab-a'), JSON.stringify(tagged))
check('the first user message titles the thread', threads.list().some((thread) => thread.id === 'tab-a' && thread.title === 'first tab question'), JSON.stringify(threads.list()))

await threads.open('tab-b')
await threads.send('tab-b', 'second tab question', [])
check('a second thread gets its own session', created.length === 2)
check('prompts carry the right session', prompts.at(-1).sessionId === 'session-2', JSON.stringify(prompts.at(-1)))
emit('session-2', { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'second tab question' }], source: { kind: 'user' } } })

await new Promise((resolve) => setTimeout(resolve, 150))
const listed = threads.list()
check('both threads are listed', listed.length === 2 && listed.every((thread) => thread.title), JSON.stringify(listed))
check('the most recently used thread sorts first', listed[0].id === 'tab-b', JSON.stringify(listed))

const registry = JSON.parse(await readFile(join(baseDir, 'threads.json'), 'utf8'))
check('the registry persists titles', registry.threads['tab-a']?.title === 'first tab question', JSON.stringify(registry))

const snapshot = threads.snapshot('tab-a')
check('snapshots stay per-thread', snapshot.entries.length === 2 && snapshot.entries[1].text === 'first tab answer', JSON.stringify(snapshot.entries))
check('another thread has its own transcript', threads.snapshot('tab-b').entries.length === 1)

threads.dispose()
console.log(failures === 0 ? '\nALL THREAD CHECKS PASSED' : `\n${failures} THREAD CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
