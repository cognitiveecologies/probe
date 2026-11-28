import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * npx tsx src/snap.ts <url> <out.png> [step ...]
 *
 * A scripted screenshot with no agent (and no Claude usage): same browser as
 * the probe (Chrome, 1440×900 at 2×), every POST/PUT/PATCH/DELETE blocked.
 * Steps run in order:
 *   click:<text>      click the first visible element with that text
 *   css:<selector>    click a CSS selector
 *   type:<text>       type into the focused element
 *   key:<key>         press a key
 *   wait:<ms>         wait
 *   scroll:<px>       scroll the page (or the largest scrollable box)
 */
const [url, out, ...steps] = process.argv.slice(2);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' });
await ctx.route('**/*', (r) => (['GET', 'HEAD', 'OPTIONS'].includes(r.request().method()) ? r.continue() : r.abort()));
const page = await ctx.newPage();
await page.goto(url, { waitUntil: 'networkidle' }).catch(() => {});
await page.waitForTimeout(4000);
for (const s of steps) {
  const i = s.indexOf(':');
  const k = s.slice(0, i), v = s.slice(i + 1);
  if (k === 'click') await page.getByText(v, { exact: false }).first().click({ timeout: 8000 });
  else if (k === 'css') await page.locator(v).first().click({ timeout: 8000 });
  else if (k === 'type') await page.keyboard.type(v, { delay: 30 });
  else if (k === 'key') await page.keyboard.press(v);
  else if (k === 'wait') await page.waitForTimeout(Number(v));
  else if (k === 'scroll')
    await page.evaluate((px) => {
      const els = [...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(e).overflowY));
      const el = els.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0];
      if (el) el.scrollBy(0, px); else window.scrollBy(0, px);
    }, Number(v));
  await page.waitForTimeout(800);
}
mkdirSync(dirname(out), { recursive: true });
await page.screenshot({ path: out });
console.log('saved', out);
await browser.close();
