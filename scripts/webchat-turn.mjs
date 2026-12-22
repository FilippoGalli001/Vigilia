// Sends one message through the Gateway's own WebChat (Control UI chat) in a
// headless browser with a fresh profile, and waits for the agent's reply.
// The one-time pairing URL comes from `openclaw dashboard --json` and is never
// printed. Requires a running local Gateway and a Chrome/Chromium executable.
//
//   node scripts/webchat-turn.mjs --openclaw <cmd> --message-file <path> [--shot out.png] [--probe]
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';

const { values } = parseArgs({ options: {
  openclaw: { type: 'string' }, message: { type: 'string' }, 'message-file': { type: 'string' },
  shot: { type: 'string' }, transcript: { type: 'string' }, session: { type: 'string' }, 'new-session': { type: 'boolean', default: false }, probe: { type: 'boolean', default: false }, timeout: { type: 'string', default: '300' },
  chrome: { type: 'string', default: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
} });
if (!values.openclaw) { console.error('--openclaw <launcher> is required'); process.exit(2); }
const text = values.message ?? (values['message-file'] ? readFileSync(values['message-file'], 'utf8') : '');

const raw = execFileSync('bash', [values.openclaw, 'dashboard', '--no-open', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const info = JSON.parse(raw.slice(raw.indexOf('{')));
const browser = await chromium.launch({ executablePath: values.chrome, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' })).newPage();
await page.goto(info.browserUrl, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(6000);
if (values['new-session']) { await page.goto(new URL('/new?agent=vigilia', info.httpUrl).href); await page.waitForTimeout(4000); }
else if (values.session) { await page.goto(new URL(`/chat/vigilia/${encodeURIComponent(values.session)}`, info.httpUrl).href); await page.waitForTimeout(4000); }

if (values.probe) {
  const found = await page.evaluate(() => Array.from(document.querySelectorAll('textarea, [contenteditable="true"], button, a[href]'))
    .slice(0, 80).map((e) => `${e.tagName.toLowerCase()} ${e.getAttribute('aria-label') ?? ''} ${e.getAttribute('placeholder') ?? ''} ${(e.textContent ?? '').trim().slice(0, 40)} ${e.getAttribute('href') ?? ''}`));
  console.log(page.url().replace(/[#?].*$/, ''), '\n' + found.join('\n'));
  if (values.shot) await page.screenshot({ path: values.shot });
  await browser.close();
  process.exit(0);
}

const box = page.locator('textarea, [contenteditable="true"]').first();
await box.waitFor({ timeout: 60_000 });
const before = await page.locator('body').innerText();
await box.fill(text);
await box.press('Enter');
const deadline = Date.now() + Number(values.timeout) * 1000;
let reply = '';
let quiet = 0;
let last = before;
while (Date.now() < deadline) {
  await page.waitForTimeout(3000);
  const now = await page.locator('body').innerText();
  const busy = await page.locator('button[aria-label*="Stop" i]').count();
  quiet = now === last && now !== before && busy === 0 ? quiet + 1 : 0;
  last = now;
  if (quiet >= 3) { reply = now; break; }
}
if (values.shot) await page.screenshot({ path: values.shot, fullPage: true });
if (values.transcript) {
  const main = await page.locator('main').first().innerText().catch(() => reply);
  writeFileSync(values.transcript, `WebChat transcript (Control UI, headless Chrome, ${new Date().toISOString()})\nSession: ${new URL(page.url()).pathname}\n\n${main}\n`);
}
await browser.close();
console.log(reply ? 'WebChat turn finished. Last lines:\n' + reply.split('\n').filter(Boolean).slice(-12).join('\n') : 'Timed out waiting for the reply.');
process.exit(reply ? 0 : 1);
