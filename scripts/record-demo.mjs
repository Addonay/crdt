// Records docs/demo.gif from the running app (needs ffmpeg on PATH).
//   npm run build && npm run preview &   then   node scripts/record-demo.mjs
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch } from './launch.mjs'

const URL = process.env.APP_URL ?? 'http://localhost:4173/'
const OUT = process.env.OUT ?? 'docs/demo.gif'
const dir = mkdtempSync(join(tmpdir(), 'demo-'))
const browser = await launch()
const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: 1 })

await page.goto(URL)
const frames = []
let recording = true
const recorder = (async () => {
  while (recording) {
    const file = join(dir, `f${String(frames.length).padStart(4, '0')}.png`)
    await page.screenshot({ path: file, clip: { x: 0, y: 0, width: 1280, height: 810 } })
    frames.push({ file, at: performance.now() })
  }
})()
const wait = (ms) => page.waitForTimeout(ms)

await page.evaluate(() => {
  document.querySelector('#delay').value = '900'
  document.querySelector('#delay').dispatchEvent(new Event('input'))
})
await wait(2600)
await page.click('#conflict')
await wait(4300)
// Hover the deleted "quick" in the inspector to show its tombstone.
const tomb = page.locator('#sequence .deleted span').first()
await tomb.hover()
await wait(1800)
await page.locator('#sequence .run-carol span').first().hover()
await wait(1800)
recording = false
await recorder
await browser.close()

// Write an ffmpeg concat list with each frame's real duration.
let list = ''
for (let k = 0; k < frames.length; k++) {
  const next = frames[k + 1]?.at ?? frames[k].at + 1500
  list += `file '${frames[k].file}'\nduration ${((next - frames[k].at) / 1000).toFixed(3)}\n`
}
list += `file '${frames[frames.length - 1].file}'\n`
writeFileSync(join(dir, 'list.txt'), list)
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(dir, 'list.txt'),
  '-vf', 'fps=12,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle',
  OUT], { stdio: 'inherit' })
rmSync(dir, { recursive: true, force: true })
console.log(`wrote ${OUT} from ${frames.length} frames`)
