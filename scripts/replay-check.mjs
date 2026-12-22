// Browser check of the recorded replays, with Playwright and a real Chrome.
// No model, no Gateway, no account: it serves saved frames only.
//
//   node scripts/replay-check.mjs --out <dir> [--pack] [--video] [--chrome <path>]
//
// --pack   first packs this folder with `npm pack` into a temporary directory
//          and serves the replay from the unpacked copy, to prove the replay
//          works from what would be distributed.
// --video  also saves one raw capture of the replay playing, 1440×900.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { scrollsSideways, timelineProblems } from './page-checks.mjs';

const { values } = parseArgs({ options: {
  out: { type: 'string' }, port: { type: 'string', default: '18964' }, pack: { type: 'boolean', default: false }, video: { type: 'boolean', default: false },
  chrome: { type: 'string', default: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
} });
if (!values.out) { console.error('--out <dir> is required'); process.exit(2); }
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN = 'evidence/recorded-run-2026-12-17-b';
const CTX = 'evidence/context-check-2026-12-17';
const EXPECTED = [8, 11, 19, 21, 25, 33, 40, 44, 47, 52];

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${String(detail).slice(0, 200)}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (f) => createHash('sha256').update(readFileSync(f)).digest('hex');

// ---- where the replay is served from
let root = here;
let tmp = null;
if (values.pack) {
  tmp = mkdtempSync(join(tmpdir(), 'vigilia-pack-'));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tgz = execFileSync(npm, ['pack', '--silent', '--pack-destination', tmp], { cwd: here, encoding: 'utf8', shell: process.platform === 'win32' }).trim().split('\n').at(-1).trim();
  // Relative names only: some tar builds read "C:" as a remote host.
  execFileSync('tar', ['-xzf', tgz], { cwd: tmp });
  root = join(tmp, 'package');
  check('packed folder holds the replay and no private runtime', existsSync(join(root, RUN, 'frames')) && existsSync(join(root, CTX, 'frames')) && !existsSync(join(root, '.local-runtime')) && !existsSync(join(root, 'node_modules')), root);
  const same = readdirSync(join(here, RUN, 'frames')).every((f) => sha(join(here, RUN, 'frames', f)) === sha(join(root, RUN, 'frames', f)));
  check('packed frames are byte-identical to the recording', same && readdirSync(join(root, RUN, 'frames')).length === 52);
}

function serve(rec, port) {
  const p = spawn(process.execPath, [join(root, 'scripts', 'dashboard.ts'), '--recorded', join(root, rec), '--port', String(port)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  return { p, err: () => err };
}
const port = Number(values.port);
const base = `http://127.0.0.1:${port}/`;
const ctxBase = `http://127.0.0.1:${port + 1}/`;
const run = serve(RUN, port);
const ctx = serve(CTX, port + 1);
for (let i = 0; i < 50; i++) { try { await fetch(base); await fetch(ctxBase); break; } catch { await sleep(150); } }

const browser = await chromium.launch({ executablePath: values.chrome, headless: true });
const errors = [];
async function open(url, viewport = { width: 1440, height: 900 }, extra = {}) {
  const c = await browser.newContext({ viewport, locale: 'en-US', deviceScaleFactor: 1, ...extra });
  const page = await c.newPage();
  page.on('pageerror', (e) => errors.push(`${viewport.width}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) errors.push(`${viewport.width} console: ${m.text()}`); });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app[data-state="ready"]');
  await page.waitForTimeout(250);
  return { page, ctx: c };
}
const text = (page, sel) => page.locator(sel).first().textContent().then((t) => (t ?? '').trim());
const tag = (page) => text(page, '#chapterTag');
const waitTag = (page, re, timeout = 6000) => page.waitForFunction((src) => new RegExp(src).test(document.getElementById('chapterTag').textContent), re.source, { timeout });
const api = async (q) => { const r = await fetch(`${base}api/view${q}`); return { status: r.status, body: await r.json().catch(() => null) }; };

try {
  // ---- opening: the confirmed dinner, before anyone is late
  const { page } = await open(`${base}?motion=reduced`);
  check('opens on chapter 1, the confirmed plan before any delay', /^Chapter 1 of 10/.test(await tag(page)) && await text(page, '#event') === 'Plan confirmed: everything at 20:00.' && await page.locator('#serve').getAttribute('data-status') === 'confirmed', await tag(page));
  // Everything a viewer reads, except the time axis, whose ticks run past dinner.
  const visible = await page.evaluate(() => [...document.querySelectorAll('.hero,#decision,#people,.bar,#markers,#legend,#chapterList,#recording .rp-head')].map((e) => e.innerText).join(' '));
  check('nothing on the opening screen gives the ending away', !/20:10|approve|option B|withdrawn|not start/i.test(visible), visible.match(/[\s\S]{0,40}(20:10|approve|option B|withdrawn|not start)[\s\S]{0,10}/i)?.[0] ?? '');
  check('header keeps the source and the simulated dinner clock, no repeated Recorded run badge', await text(page, '#source') === 'Recorded OpenClaw run' && /simulated/.test(await text(page, '#clockMode')) && !/Recorded run/.test(await text(page, '#chips')));
  check('read-only replay has no approve buttons', await page.locator('[data-choose]').count() === 0);
  await page.screenshot({ path: join(out, '1440x900-chapter-01.png') });

  // ---- chapters
  const frames = [];
  for (let n = 1; n <= 10; n++) frames.push((await api(`?chapter=${n}`)).body.recording.index);
  check('ten chapters at the verified frames', JSON.stringify(frames) === JSON.stringify(EXPECTED), frames.join(','));
  await page.click('#rpNext');
  await waitTag(page, /^Chapter 2 of 10/);
  check('Next goes to chapter 2 and the link follows', /chapter=2/.test(page.url()) && await text(page, '#event') === 'Jo is 20 minutes late. Nothing in the kitchen changes.', page.url());
  await page.click('#rpPrev');
  await waitTag(page, /^Chapter 1 of 10/);
  check('Previous goes back to chapter 1', /chapter=1/.test(page.url()));
  await page.keyboard.press('ArrowRight');
  await waitTag(page, /^Chapter 2 of 10/);
  await page.keyboard.press('Shift+ArrowRight');
  await waitTag(page, /^After chapter 2 · frame 12 of 52/);
  check('arrow keys step chapters, Shift+arrow steps frames', /frame=12/.test(page.url()));

  // ---- direct links
  const shots = [];
  for (let n = 1; n <= 10; n++) {
    await page.goto(`${base}?chapter=${n}&motion=reduced`, { waitUntil: 'networkidle' });
    await waitTag(page, new RegExp(`^Chapter ${n} of 10`));
    await page.waitForTimeout(300);
    const problems = await timelineProblems(page);
    shots.push({ n, problems });
    await page.screenshot({ path: join(out, `1440x900-chapter-${String(n).padStart(2, '0')}.png`) });
  }
  const bad = shots.filter((s) => s.problems.length);
  check('1440×900: every chapter keeps bar text readable, markers off the text', !bad.length, bad.map((s) => `ch${s.n}: ${s.problems.join('; ')}`).join(' | '));
  await page.goto(`${base}?chapter=4&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(page, /^Chapter 4 of 10/);
  const tags4 = await page.$$eval('.person', (els) => els.map((e) => `${e.querySelector('h3').firstChild.textContent.trim()}: ${e.querySelector('.p-tag').textContent}`));
  check('chapter 4 (frame 21): Sam late, rolls first, new cards for Alex and Bea only', await text(page, '#event') === 'Sam is 20 minutes late. The rolls go first, so dinner and tart stay at 20:00.' && await text(page, '#cardsLine') === 'New cards for Alex and Bea.' && tags4.some((t) => /^Lee: Plan unchanged since 19:10/.test(t)), tags4.join(' | '));
  await page.goto(`${base}?chapter=5&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(page, /^Chapter 5 of 10/);
  check('chapter 5 (frame 25): reminder already delivered to Bea at 19:25', /Reminder · 19:25/.test(await text(page, '[data-person="bea"] .notice.reminder')));
  await page.goto(`${base}?frame=24&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(page, /^After chapter 4 · frame 24 of 52/);
  check('frame 24 stays a moment in between: reminder due, not delivered', /moment in between/.test(await text(page, '#chapterTitle')) && /Reminder due, not delivered yet/.test(await text(page, '[data-person="bea"] .pending')) && await page.locator('[data-person="bea"] .notice.reminder').count() === 0);
  await page.screenshot({ path: join(out, '1440x900-frame-24-in-between.png') });

  // ---- bad links
  for (const [q, re] of [['chapter=99', /no chapter 99/], ['chapter=abc', /not a number/], ['frame=0', /not a number|no frame/], ['frame=1e3', /not a number/], ['frame=53', /no frame 53/]]) {
    await page.goto(`${base}?${q}&motion=reduced`, { waitUntil: 'networkidle' });
    await waitTag(page, /^Chapter 1 of 10/);
    check(`bad link ?${q} is refused and the replay opens on chapter 1`, re.test(await text(page, '#rpNote')) && !page.url().includes(q), `${await text(page, '#rpNote')} · ${page.url()}`);
  }
  const apiBad = await Promise.all(['?frame=0', '?frame=-1', '?frame=1e3', '?chapter=11', '?chapter=x'].map((q) => api(q)));
  check('server refuses frame and chapter numbers out of range (400)', apiBad.every((r) => r.status === 400 && r.body.code === 'bad_link'), apiBad.map((r) => r.status).join(','));

  // ---- play, pause, last chapter, restart
  await page.goto(`${base}?dwell=2&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(page, /^Chapter 1 of 10/);
  await page.click('#rpPlay');
  await waitTag(page, /^Chapter 2 of 10/, 5000);
  await page.click('#rpPlay');
  check('Play moves to the next chapter; the button then reads Pause, then Play again', await text(page, '#rpPlay') === 'Play');
  await sleep(3000);
  check('Pause holds the chapter', /^Chapter 2 of 10/.test(await tag(page)), await tag(page));
  await page.click('#rpPlay');
  await waitTag(page, /^Chapter 3 of 10/, 5000);
  await page.click('#rpPlay');
  check('Play resumes from where it paused', /^Chapter 3 of 10/.test(await tag(page)));
  await page.goto(`${base}?chapter=9&dwell=2&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(page, /^Chapter 9 of 10/);
  await page.click('#rpPlay');
  await waitTag(page, /^Chapter 10 of 10/, 5000);
  await sleep(3000);
  check('Play stops on the last chapter', /^Chapter 10 of 10/.test(await tag(page)) && await page.locator('#app').getAttribute('data-playing') === 'ended' && await text(page, '#rpPlay') === 'Play' && await page.locator('#rpNext').isDisabled());
  await page.click('#rpRestart');
  await waitTag(page, /^Chapter 1 of 10/);
  check('Restart goes back to chapter 1', /chapter=1/.test(page.url()));

  // ---- what each chapter must make clear
  const at = async (q) => { await page.goto(`${base}?${q}&motion=reduced`, { waitUntil: 'networkidle' }); await page.waitForTimeout(250); };
  const blocked = [];
  for (const f of [17, 18, 19, 52]) { await at(`frame=${f}`); blocked.push(await page.locator('#ocLine').getAttribute('data-blocked')); }
  check('OpenClaw line counts blocked attempts as observed: 0, 1, 2, 2 at frames 17, 18, 19, 52', blocked.join(',') === '0,1,2,2', blocked.join(','));
  await at('chapter=3');
  check('OpenClaw line stays visible with the panel closed', !(await page.locator('#proof').evaluate((d) => d.open)) && /OpenClaw blocked 2 delivery attempts/.test(await text(page, '#ocLine')) && /computer time/.test(await text(page, '#ocLine')));
  await at('chapter=7');
  const later = await text(page, '#ocLine');
  check('after the block moment the count stays, as quiet history', await page.locator('#ocLine').getAttribute('data-blocked') === '2' && await page.locator('#ocLine .oc-blocked').count() === 0 && /· 2 stale attempts blocked earlier$/.test(later), later.slice(-80));
  await at('chapter=3');
  await page.click('#proof summary');
  const box = await text(page, '.blocked-box');
  check('details highlight the two blocks, with the reason and its source', await page.locator('#proofBody tr.blocked').count() === 2 && /Stale instruction/.test(box) && /log-excerpt\.jsonl/.test(box) && /does not say who/.test(box), box.slice(0, 160));
  check('details tell computer time from dinner clock', /computer time/.test(await text(page, '.proof .has-blocks h3')) && /dinner clock/.test(await text(page, '.proof h3')));
  await page.locator('#proof .has-blocks').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(out, '1440x900-chapter-03-details-open.png') });
  await page.click('#proof summary');

  await at('chapter=7');
  check('chapter 7: one event and one question', await text(page, '#event') === 'The rolls need 10 more minutes.' && await text(page, '#ask') === 'Move dinner, or serve the tart later?');
  check('chapter 7: Preview A is active, Preview B is offered', await text(page, '[data-preview="A"]') === 'Previewing A' && await text(page, '[data-preview="B"]') === 'Preview B' && await page.locator('[data-preview="A"]').getAttribute('aria-pressed') === 'true');
  await page.click('[data-preview="B"]');
  await page.waitForTimeout(200);
  check('Preview B switches the timeline preview, plan row untouched', await text(page, '[data-preview="B"]') === 'Previewing B' && /B ·/.test(await text(page, '.row.secondary .bar.s-preview')) && await page.locator('.row.primary .bar.s-held').count() === 2);
  const legend = await text(page, '#legend');
  check('timeline legend in plain words', /Previewing B/.test(legend) && /Past planned end, not marked done/.test(legend) && !/rev \d/.test(legend), legend);
  await at('chapter=8');
  const optB = await text(page, '.opt[data-option="B"]');
  check('chapter 8: B waits for Bea and cannot be approved', /Waiting for Bea/.test(optB) && /B cannot be approved until Bea answers/.test(optB) && /no answer yet/.test(await text(page, '[data-person="bea"] .notice.question')), optB);
  await at('chapter=9');
  check('chapter 9: Bea\'s answer is history, not an open question', await page.locator('[data-person="bea"] .notice.answered').count() === 1 && await page.locator('[data-person="bea"] .notice.question').count() === 0);
  check('chapter 9: 20:10 is still a proposal', await page.locator('#serve').getAttribute('data-status') === 'proposed' && /Not confirmed yet/.test(await text(page, '#serveNote')) && await text(page, '#ask') === 'Move everything to 20:10?');
  await at('chapter=10');
  check('chapter 10: 20:10 confirmed by the host', await page.locator('#serve').getAttribute('data-status') === 'confirmed' && await text(page, '#serveNote') === 'Confirmed by the host at 19:41.' && await text(page, '#cardsLine') === 'New cards for the host, Alex and Bea.');
  check('chapter 10: roast past its planned end, not called done', /past planned end, not marked done/.test(await text(page, '[data-person="alex"] li.elapsed')) && await page.locator('.row.primary .bar.elapsed').count() === 1);
  await at('chapter=1');
  check('chapter 1: roast still within its interval', await page.locator('.bar.elapsed').count() === 0);

  // ---- other sizes
  const small = await open(`${base}?chapter=7&motion=reduced`, { width: 1280, height: 720 });
  for (const n of [1, 4, 7, 9, 10]) {
    await small.page.goto(`${base}?chapter=${n}&motion=reduced`, { waitUntil: 'networkidle' });
    await waitTag(small.page, new RegExp(`^Chapter ${n} of 10`));
    await small.page.waitForTimeout(300);
    const p = await timelineProblems(small.page);
    check(`1280×720 chapter ${n}: labels readable, no sideways scroll`, !p.length && !(await scrollsSideways(small.page)), p.join('; '));
    await small.page.screenshot({ path: join(out, `1280x720-chapter-${String(n).padStart(2, '0')}.png`) });
  }
  const tl = await small.page.locator('#tl').boundingBox();
  check('1280×720: timeline starts above the fold', tl.y < 300, `top ${Math.round(tl.y)}`);
  const mobile = await open(`${base}?chapter=7&motion=reduced`, { width: 390, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  for (const n of [1, 7, 9, 10]) {
    await mobile.page.goto(`${base}?chapter=${n}&motion=reduced`, { waitUntil: 'networkidle' });
    await waitTag(mobile.page, new RegExp(`^Chapter ${n} of 10`));
    await mobile.page.waitForTimeout(300);
    const p = await timelineProblems(mobile.page);
    check(`390×844 chapter ${n}: no sideways scroll, now and service labels apart, bar text uncovered`, !p.length && !(await scrollsSideways(mobile.page)), p.join('; '));
    await mobile.page.screenshot({ path: join(out, `mobile-390x844-chapter-${String(n).padStart(2, '0')}.png`), fullPage: true });
  }
  const play = await mobile.page.locator('#rpPlay').boundingBox();
  const list = await mobile.page.evaluate(() => { const l = document.getElementById('chapterList'); return { scroll: l.scrollWidth > l.clientWidth, overflow: getComputedStyle(l).overflowX }; });
  check('mobile: replay buttons are touch-sized and the chapter list scrolls inside itself', play.height >= 36 && list.overflow === 'auto', `${Math.round(play.height)}px ${JSON.stringify(list)}`);

  // ---- the separate context check
  const c = await open(`${ctxBase}?motion=reduced`);
  check('context check opens on its confirmed plan (derived chapters)', /^Chapter 2 of 4/.test(await tag(c.page)), await tag(c.page));
  await c.page.goto(`${ctxBase}?chapter=3&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(c.page, /^Chapter 3 of 4/);
  check('context check: Jo, same words, nothing changes', await text(c.page, '#event') === 'Jo is 20 minutes late. Nothing in the kitchen changes.');
  await c.page.screenshot({ path: join(out, 'context-1440x900-chapter-03-jo.png') });
  await c.page.goto(`${ctxBase}?chapter=4&motion=reduced`, { waitUntil: 'networkidle' });
  await waitTag(c.page, /^Chapter 4 of 4/);
  const ctags = await c.page.$$eval('.person', (els) => els.map((e) => `${e.querySelector('h3').firstChild.textContent.trim()}: ${e.querySelector('.p-tag').textContent}`));
  check('context check: Luca, same words, rolls first, only Alex and Bea get new cards', await text(c.page, '#event') === 'Luca is 20 minutes late. The rolls go first, so dinner and tart stay at 20:00.' && await text(c.page, '#cardsLine') === 'New cards for Alex and Bea.' && ctags.some((t) => /^Lee: Plan unchanged/.test(t)), ctags.join(' | '));
  await c.page.screenshot({ path: join(out, 'context-1440x900-chapter-04-luca.png') });

  check('no JavaScript errors', errors.length === 0, errors.slice(0, 5).join(' | '));

  // ---- one raw capture of the replay playing
  if (values.video) {
    const vdir = mkdtempSync(join(tmpdir(), 'vigilia-video-'));
    const vctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, recordVideo: { dir: vdir, size: { width: 1440, height: 900 } } });
    const vp = await vctx.newPage();
    const t0 = Date.now();
    await vp.goto(`${base}?play=1&dwell=4`, { waitUntil: 'networkidle' });
    await vp.waitForFunction(() => document.getElementById('app').dataset.playing === 'ended', null, { timeout: 90000 });
    await vp.waitForTimeout(2500);
    const seconds = (Date.now() - t0) / 1000;
    const video = vp.video();
    await vctx.close();
    const target = join(out, 'raw-replay-1440x900.webm');
    rmSync(target, { force: true });
    renameSync(await video.path(), target);
    rmSync(vdir, { recursive: true, force: true });
    check('raw capture of the full replay, 30–45 s', seconds >= 30 && seconds <= 45 && existsSync(target), `${seconds.toFixed(1)} s`);
  }
} catch (e) {
  check('replay check ran to the end', false, String(e?.stack ?? e));
} finally {
  await browser.close();
  run.p.kill();
  ctx.p.kill();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
if (run.err().trim() || ctx.err().trim()) console.log('dashboard stderr:', (run.err() + ctx.err()).trim().slice(0, 800));
const failed = results.filter((r) => !r.ok);
writeFileSync(join(out, 'replay-check.json'), JSON.stringify({ label: 'Replay check on saved frames (recorded OpenClaw run and context check); no model, no Gateway', servedFrom: values.pack ? 'npm pack copy in a temporary folder' : 'package folder', at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 1));
console.log(`\n${results.length - failed.length}/${results.length} replay checks passed`);
process.exit(failed.length ? 1 : 0);
