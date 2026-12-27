import { chromium } from 'playwright'

/** Launch Chromium: Playwright's own build, or the binary in CHROME_PATH if set. */
export function launch() {
  const executablePath = process.env.CHROME_PATH || undefined
  return chromium.launch({
    executablePath,
    args: executablePath ? ['--no-sandbox', '--disable-gpu', '--no-zygote', '--single-process'] : [],
  })
}
