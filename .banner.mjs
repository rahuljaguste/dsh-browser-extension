import { chromium } from 'playwright-core'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = process.env.HOME_DIR
const port = Number(process.env.BRIDGE_PORT)
const extension = '/Users/rahuljaguste/ai/dsh-browser-extension/extension'
const state = JSON.parse(await readFile(join(home, 'storages/browser-companion.json'), 'utf8'))
const context = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), 'banner-')), {
  channel: 'chromium', headless: true, viewport: { width: 420, height: 840 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--no-first-run']
})
let [worker] = context.serviceWorkers(); if (!worker) worker = await context.waitForEvent('serviceworker')
await worker.evaluate(async ({ token, port }) => { await chrome.storage.local.set({ token, port }) }, { token: state.token, port })
const page = await context.newPage()
await page.setViewportSize({ width: 420, height: 840 })
await page.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`)
await page.waitForTimeout(4000)
console.log('warning hidden:', await page.evaluate(() => document.getElementById('versionWarning')?.hidden))
console.log('warning text:', await page.textContent('#versionWarning'))
console.log('status:', await page.textContent('#status'))
await page.screenshot({ path: '/tmp/banner.png' })
await context.close()
