// Drives the built app in a real browser: the seed text syncs, a staged
// conflict merges the same way in all three editors, real keystrokes sync, and
// random typing under a slow, reordering network still converges.
//
//   npm run build && npm run preview &   then   node scripts/e2e.mjs
import { launch } from './launch.mjs'

const URL = process.env.APP_URL ?? 'http://localhost:4173/'
const browser = await launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))

const texts = () => page.$$eval('.cm-content', (els) => els.map((e) => e.innerText))
const settled = () => page.waitForFunction(() => document.querySelector('#badge')?.dataset.state === 'ok', null, { timeout: 30000 })
const check = (cond, msg) => {
  if (!cond) {
    console.error(`✗ ${msg}`)
    process.exitCode = 1
  } else console.log(`✓ ${msg}`)
}

await page.goto(URL)
await page.waitForFunction(() => document.querySelectorAll('.cm-content')[2]?.innerText.endsWith('dog.'), null, { timeout: 15000 })
await settled()
check((await texts()).every((t) => t === 'The quick brown fox jumps over the lazy dog.'), 'seed text reaches every editor')

await page.click('#conflict')
await page.waitForTimeout(1500)
await settled()
let t = await texts()
check(t.every((x) => x === t[0]) && t[0] === 'The red sly brown fox jumps over the lazy dog.', `staged conflict merges identically: "${t[0]}"`)
check((await page.textContent('#traces')).includes('tie broken by agent name'), 'merge inspector explains the tie-break')

await page.click('.peer:nth-child(2) .cm-content')
await page.keyboard.press('End')
await page.keyboard.type(' Typed by bob.')
await settled()
t = await texts()
check(t.every((x) => x === t[0] && x.includes('Typed by bob.')), 'real keystrokes sync to every editor')

await page.fill('#delay', '1500')
await page.dispatchEvent('#delay', 'input')
await page.fill('#jitter', '100')
await page.dispatchEvent('#jitter', 'input')
await page.click('#monkey')
await page.waitForTimeout(5000)
await page.click('#monkey')
await settled()
t = await texts()
check(t.every((x) => x === t[0]) && t[0].length > 60, `random typing on a slow, reordering network converges (${t[0].length} chars)`)

check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`)
await browser.close()
