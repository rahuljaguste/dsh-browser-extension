/**
 * Tool-level tests with a fake bridge: no Chrome, no Harness.
 * Covers the screenshot write path and its file permissions.
 */
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerBrowserTools } from '../lib/tools.js'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ✓ ${name}`)
  else {
    failures += 1
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const dir = await mkdtemp(join(tmpdir(), 'companion-tools-'))
const shots = join(dir, 'shots')
const calls = []
const offers = []
const broadcasts = []
const onePixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let downloadFailure = null
const bridge = {
  async call(method, params) {
    calls.push({ method, params })
    if (method === 'tab.screenshot') return { dataUrl: onePixel, url: 'https://example.com/', title: 'Example', tabId: 4242 }
    if (method === 'file.download') {
      if (downloadFailure) throw new Error(downloadFailure)
      return { downloadId: 7 }
    }
    if (method === 'tabs.list') return [{ id: 1, title: 'Example', url: 'https://example.com/', active: true }]
    return { ok: true }
  },
  offerFile({ filename, mimeType, data }) {
    offers.push({ filename, mimeType, data })
    return { id: 'f1', filename, url: 'http://127.0.0.1:8787/download/abcdefghijklmnop', bytes: data.length }
  },
  broadcast(message) {
    broadcasts.push(message)
  },
  status() {
    return {
      bridge: 'listening',
      connected: true,
      port: 8787,
      token: 'test-token',
      client: { name: 'probe', version: '0.5.0' },
      lastError: 'stale connection to https://example.com/?token=supersecret'
    }
  }
}

const definitions = new Map()
const registerBrowserTools_ctx = {
  tools: {
    register(definition) {
      definitions.set(definition.name, definition)
      return () => definitions.delete(definition.name)
    }
  }
}

registerBrowserTools(registerBrowserTools_ctx, bridge, { screenshotDir: shots })
const call = async (name, args = {}) => await definitions.get(name).execute(args, {})

console.log('tools')
check('registers the browser tools', definitions.size >= 14, `${definitions.size}`)

const shot = await call('browser_screenshot')
const fileInfo = await stat(shot.path)
check('screenshot lands in the configured directory', shot.path.startsWith(shots))
check('screenshot file is owner-only (0600)', (fileInfo.mode & 0o777) === 0o600, (fileInfo.mode & 0o777).toString(8))
const dirInfo = await stat(shots)
check('screenshot directory is owner-only (0700)', (dirInfo.mode & 0o777) === 0o700, (dirInfo.mode & 0o777).toString(8))
check('screenshot content is a PNG', (await readFile(shot.path)).subarray(1, 4).toString() === 'PNG')
check('screenshot file name is prefixed with the tab id', shot.path.includes('shot-tab-4242-'), shot.path)
check('capture is mirrored to the panel', broadcasts.some((message) => message.type === 'screenshot'))

const status = await call('browser_status')
check('status reports the connection', status.connected === true && status.port === 8787)
check('status masks the pairing token', status.token === '••••••••' && !('credentials' in status))
check('status points at the owner-only token file', /browser-companion\.json$/.test(status.tokenFile))
check(
  'status redacts URLs in lastError',
  status.lastError.includes('token=REDACTED') && !status.lastError.includes('supersecret'),
  status.lastError
)

await call('browser_tabs')
check('tabs call reaches the bridge', calls.some((entry) => entry.method === 'tabs.list'))

const saved = await call('browser_save_file', { filename: 'report.md', content: '# Hello' })
check('save writes UTF-8 content', offers[0]?.data.toString('utf8') === '# Hello')
check('save reports the download', saved.downloaded === true && saved.downloadId === 7 && saved.filename === 'report.md')

await call('browser_save_file', { filename: 'pixel.png', contentBase64: onePixel.split(',')[1], mimeType: 'image/png' })
check('save accepts base64 bytes', offers[1]?.data.length > 0 && offers[1]?.mimeType === 'image/png')

const badSave = await call('browser_save_file', { filename: 'x.txt' }).then(() => '').catch((error) => error.message)
check('save requires content', /exactly one of content/.test(badSave), badSave)

const blockedSave = await call('browser_save_file', { filename: 'evil.command', content: 'x' })
  .then(() => '', (error) => error.message)
check('save refuses executable and script file types', /Refusing to save/.test(blockedSave), blockedSave)

const dottedSave = await call('browser_save_file', { filename: 'evil.command.', content: 'x' })
  .then(() => '', (error) => error.message)
check('save ignores trailing dots when checking file types', /Refusing to save/.test(dottedSave), dottedSave)

downloadFailure = 'User gesture required'
const failedDownload = await call('browser_save_file', { filename: 'x.txt', content: 'x' })
check(
  'a download failure is reported instead of a false disconnect',
  failedDownload.downloaded === false &&
    /User gesture required/.test(failedDownload.note) &&
    !/not connected/i.test(failedDownload.note),
  failedDownload.note
)
downloadFailure = null

const refused = await call('browser_click', {}).then(() => '').catch((error) => error.message)
check('click without a target explains itself', /ref|selector/.test(refused), refused)

console.log(failures === 0 ? '\nALL TOOL CHECKS PASSED' : `\n${failures} TOOL CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
