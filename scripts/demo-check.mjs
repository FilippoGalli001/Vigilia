// Browser check of the exported static demo, as a visitor would get it.
//
//   node scripts/demo-check.mjs --dir dist/demo --out .runtime/demo-review
//
// The exported folder is copied out of the project to a fresh temporary folder
// and served from there, under a sub-path, by the plain static server: if the
// page needed anything else from the repository, it would fail here. Then, at
// 1440×900 (keyboard), 1280×720 (mouse) and 390×844 (touch), it checks:
// - no request leaves the static server, nothing fails to load, no JS error;
// - the first screen: one title, one dinner clock, the benefit, the service
//   time and the next action in view; at 1280×720 the three lanes and the
//   first line about messages without scrolling; a header that stays small;
// - the replay walks chapters 1→13 (frames 8→84): each chapter's input,
//   summary and relay lines, the transcript shown once, the active chapter
//   button whole, the link to the cook cards and back without changing chapter;
// - the delay experiment: every minute against the engine run in Node, the
//   thresholds 5/6 and 20/21, both options at 30, reset, tab return; reading,
//   slider and bands apart; the chart's bars, labels and markers neither cut
//   nor covered, one origin for axis, lanes and markers, the roast readable;
// - no sideways scrolling, no covered or cut labels on the run's timeline.
// Screenshots and report.md go to --out.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { clockLabel } from '../src/clock.ts';
import { delayOutcome, EVENING, exampleSpec, solve } from '../src/scenario.ts';
import { scrollsSideways, timelineProblems } from './page-checks.mjs';

const { values } = parseArgs({ options: {
  dir: { type: 'string', default: 'dist/demo' }, out: { type: 'string' }, port: { type: 'string', default: '18972' },
  base: { type: 'string', default: '/vigilia/' },
  chrome: { type: 'string', default: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
} });
if (!values.out) { console.error('Usage: node scripts/demo-check.mjs --dir dist/demo --out <dir>'); process.exit(2); }
const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${detail}` : ''}`); };

// ---------------------------------------------------------------- the exported folder, alone

const src = resolve(values.dir);
const manifest = JSON.parse(readFileSync(join(src, 'build.json'), 'utf8'));
const listed = new Set(manifest.files.map((f) => f.path));
const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [relative(src, join(d, n)).replaceAll('\\', '/')]));
const present = walk(src);
const extra = present.filter((p) => !listed.has(p) && !['build.json', '.vigilia-demo'].includes(p));
const badHash = manifest.files.filter((f) => createHash('sha256').update(readFileSync(join(src, f.path))).digest('hex') !== f.sha256);
check('the folder holds exactly the files of its manifest, unchanged', !extra.length && !badHash.length && manifest.files.every((f) => present.includes(f.path)), extra.concat(badHash.map((f) => f.path)).join(', '));
const story = JSON.parse(readFileSync(join(src, 'data/story.json'), 'utf8'));

const tmp = mkdtempSync(join(tmpdir(), 'vigilia-demo-'));
const site = join(tmp, 'site');
cpSync(src, site, { recursive: true });
const base = `/${values.base.replace(/^\/+|\/+$/g, '')}/`;
const origin = `http://127.0.0.1:${values.port}`;
const root = `${origin}${base}`;
const server = spawn(process.execPath, [join(here, 'serve-static.mjs'), '--dir', site, '--base', base, '--port', values.port], { stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise((ok, no) => { server.stdout.once('data', ok); server.once('exit', no); });

const status = async (path, init) => (await fetch(`${origin}${path}`, { redirect: 'manual', ...init })).status;
check('served only under the sub-path, read-only', await status(base) === 200 && await status('/') === 404 && await status(base.slice(0, -1)) === 301
  && await status(`${base}../package.json`) === 404 && await status(`${base}data/run.json`, { method: 'POST' }) === 405, `${root}`);

// ---------------------------------------------------------------- the engine, in Node, for comparison

const spec = exampleSpec();
const at = (m) => clockLabel(spec.origin, m);
const EFFECT = { none: 'No change', 'standing-order': 'Reorder within the standing orders', 'host-choice': 'The host decides' };
const expected = Array.from({ length: 31 }, (_, d) => {
  const o = delayOutcome(d);
  const after = o.options[0] ?? o.before;
  // The page lists options only when the host must choose; a standing-order reorder has one, applied.
  return { d, effect: EFFECT[o.effect], tart: `${at(after.placements.tart[0])}–${at(after.placements.tart[1])}`, options: o.effect === 'host-choice' ? o.options.map((x) => x.summary) : [] };
});
const b30 = delayOutcome(30).options.find((x) => x.id === 'B');
const tartService70 = solve({ ...EVENING, tartReady: EVENING.tartReady + 30, tartService: 70 });
check('engine in Node: unchanged at 5, reordered at 6, together at 20:00 at 20, host choice at 21, B at 30 = tart served 20:10 and valid',
  expected[5].effect === EFFECT.none && expected[6].effect === EFFECT['standing-order'] && expected[20].effect === EFFECT['standing-order']
  && expected[21].effect === EFFECT['host-choice'] && delayOutcome(20).options[0].courses.main === 60 && b30?.courses.dessert === 70
  && tartService70?.tartService === 70 && tartService70.dinner === b30.courses.main, b30?.summary);

// ---------------------------------------------------------------- the browser

const browser = await chromium.launch({ executablePath: values.chrome, headless: true });
const VIEWS = [
  { name: '1440', viewport: { width: 1440, height: 900 }, drive: 'keyboard' },
  { name: '1280', viewport: { width: 1280, height: 720 }, drive: 'mouse' },
  { name: '390', viewport: { width: 390, height: 844 }, drive: 'touch', isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
];
const shots = [];
// Bars glide to their new place on each change: measure and photograph only once they stop.
const settle = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'), null, { timeout: 5000 });
const shot = async (page, view, name, full = false) => {
  const file = `${view.name}-${name}.png`;
  await settle(page);
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(out, file), fullPage: full });
  shots.push(file);
};

// Geometry helpers, in the page. "seen": has size, lies in the viewport below the sticky header, and is what is
// drawn at its own centre. "copies": visible text nodes holding a phrase, optionally only inside some elements
// (a transcript line shown twice counts 2; the same words in a chapter title or a cook's card are not a transcript).
const GEO = `window.__geo = {
  header: () => document.querySelector('.d-top').getBoundingClientRect(),
  meets: (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top,
  seen: (el) => {
    if (!el || !el.checkVisibility({ checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    const top = document.querySelector('.d-top').getBoundingClientRect().bottom;
    if (r.width < 1 || r.height < 1 || r.top < top - 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.right > innerWidth + 1) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (el === hit || el.contains(hit));
  },
  copies: (phrase, within) => {
    let n = 0;
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      const el = w.currentNode.parentElement;
      if (w.currentNode.data.includes(phrase) && el.checkVisibility({ checkVisibilityCSS: true }) && (!within || el.closest(within))) n++;
    }
    return n;
  },
};`;

for (const view of VIEWS) {
  const ctx = await browser.newContext({ viewport: view.viewport, isMobile: view.isMobile, hasTouch: view.hasTouch, deviceScaleFactor: view.deviceScaleFactor ?? 1, serviceWorkers: 'block' });
  await ctx.addInitScript(GEO);
  const outside = [];
  const failed = [];
  const methods = new Set();
  await ctx.route('**/*', (route) => {
    const url = route.request().url();
    methods.add(route.request().method());
    if (!url.startsWith(root)) { outside.push(url.slice(0, 80)); return route.abort(); }
    return route.continue();
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`console ${m.type()}: ${m.text()}`); });
  page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
  const v = (s) => `${view.name}: ${s}`;
  // On a phone the layout viewport grows to fit wide content, so innerWidth alone would hide it.
  const wide = async () => (await scrollsSideways(page)) || (await page.evaluate(() => document.documentElement.scrollWidth)) > view.viewport.width + 1;

  // How each viewport moves: keys at 1440, clicks at 1280, taps at 390.
  const press = async (sel, key) => {
    if (view.drive === 'touch') return page.tap(sel);
    if (view.drive === 'mouse' || !key) return page.click(sel);
    await page.focus('body');
    return page.keyboard.press(key);
  };
  const follow = async (sel) => {
    if (view.drive === 'touch') await page.tap(sel);
    else if (view.drive === 'mouse') await page.click(sel);
    else { await page.focus(sel); await page.keyboard.press('Enter'); }
    await page.waitForTimeout(1100); // smooth scrolling
  };
  const toTab = async (id) => {
    if (view.drive === 'keyboard') { await page.focus(id === 'tabDelay' ? '#tabRun' : '#tabDelay'); await page.keyboard.press(id === 'tabDelay' ? 'ArrowRight' : 'ArrowLeft'); }
    else if (view.drive === 'touch') await page.tap(`#${id}`);
    else await page.click(`#${id}`);
  };
  const state = () => page.evaluate(() => ({
    frame: Number(/frame (\d+) of/.exec(document.getElementById('frameNow').textContent)?.[1]),
    chapter: Number(document.querySelector('#chapterList [aria-current]')?.dataset.chapter ?? 0),
    title: document.getElementById('chapterTitle').textContent,
    when: document.getElementById('trWhen').textContent,
    transcript: document.getElementById('trBody').innerText,
    msgs: document.querySelectorAll('#trBody .tr-msg').length,
    statuses: [...document.querySelectorAll('#trBody .tr-status')].map((s) => s.className.split(' ')[1]),
    url: location.search,
  }));
  const waitFrame = (n) => page.waitForFunction((n) => document.getElementById('frameNow').textContent.includes(`frame ${n} of`), n, { timeout: 8000 });
  // The current chapter: its button whole and named, its title written once (not repeated in the list).
  const pillProblem = () => page.evaluate(() => {
    const b = document.querySelector('#chapterList [aria-current]');
    if (!b) return 'no active chapter button';
    const r = b.getBoundingClientRect();
    const row = document.getElementById('chapterList').getBoundingClientRect();
    if (r.left < row.left - 1 || r.right > row.right + 1 || r.left < 0 || r.right > innerWidth) return 'active button outside its row';
    if (b.scrollWidth > b.clientWidth + 1) return 'active button text overflows';
    for (const c of b.children) {
      const x = c.getBoundingClientRect();
      if (c.checkVisibility() && (x.left < r.left - 1 || x.right > r.right + 1)) return `text outside the button: ${c.textContent}`;
    }
    if (!b.getAttribute('aria-label')?.startsWith(`Chapter ${b.dataset.chapter}, `)) return 'no accessible name';
    if (document.getElementById('chapterList').textContent.includes(document.getElementById('chapterTitle').textContent)) return 'title repeated in the chapter list';
    return '';
  });

  // ------------------------------------------------ first open
  await page.goto(root, { waitUntil: 'networkidle' });
  await page.waitForSelector('#trBody .tr-step');
  await settle(page);
  let s = await state();
  check(v('opens on chapter 1, frame 8, with its transcript, not on the finale'), s.frame === 8 && s.chapter === 1 && /Chapter 1 of 13/.test(s.when), `${s.frame} · ${s.when}`);
  const labels = await page.evaluate(() => [...document.querySelectorAll('.d-pill')].map((p) => p.textContent.trim()));
  check(v('both labels are shown: recorded run, simulated clock; Telegram transcript'), labels.includes('Recorded OpenClaw run · Simulated dinner clock')
    && (await page.textContent('#transcript h2')).trim() === 'Telegram transcript');
  const once = await page.evaluate(() => ({
    top: getComputedStyle(document.querySelector('#app > .top')).display,
    clocks: [...document.querySelectorAll('body *')].filter((e) => !e.children.length && /dinner clock\s*\d{1,2}:\d{2}/i.test(e.textContent) && e.checkVisibility()).length,
    dinnerAt8: __geo.copies('Dinner at 8'),
    oc: document.getElementById('ocLine').textContent,
  }));
  check(v('one title and one dinner clock; the summary keeps the OpenClaw action without computer time'), once.top === 'none' && once.clocks === 1 && once.dinnerAt8 === 0
    && /Last action: /.test(once.oc) && !/computer time/.test(once.oc), JSON.stringify(once));
  const legend = await page.evaluate(() => ({ text: document.getElementById('legend').textContent, tasks: !!document.querySelector('#legend .k-tasks'), plan: !!document.querySelector('#legend .k-plan') }));
  check(v('replay legend: color identifies the task, no single ochre swatch for the plan'), legend.tasks && !legend.plan && legend.text.includes('Color identifies the task') && legend.text.includes('Under way'), legend.text);
  if (view.name !== '390') check(v('no covered or cut label on the run timeline at chapter 1'), !(await timelineProblems(page)).length, (await timelineProblems(page)).join('; '));
  check(v('no sideways scrolling, replay'), !(await wide()));
  const first = await page.evaluate(() => {
    const g = __geo;
    const lanes = [...document.querySelectorAll('#tracks .lane')];
    const msg = document.querySelector('#trBody .tr-out .tr-text, #trBody .tr-out .tr-msg');
    return {
      header: +(g.header().height / innerHeight).toFixed(3),
      lanes: lanes.length,
      lanesIn: lanes.length > 0 && lanes.every((l) => l.getBoundingClientRect().bottom <= innerHeight + 1),
      msgIn: !!msg && g.seen(msg), msg: msg?.textContent.trim(),
      lede: g.seen(document.querySelector('#runPanel .d-lede')), serve: g.seen(document.getElementById('serveTime')), next: g.seen(document.getElementById('rpNext')),
      limits: g.seen(document.getElementById('limitsLink')), cards: g.seen(document.querySelector('#trBody [data-jump="cooks"]')),
      ledeText: document.querySelector('#runPanel .d-lede').textContent,
    };
  });
  check(v('the intro says the benefit, without counting people, and links to the limits'), first.ledeText.startsWith('One oven. Dinner at 20:00. OpenClaw updates only the cooks whose plans change.') && first.limits, first.ledeText);
  check(v('the sticky header stays small (at most 12% of the height)'), first.header <= 0.12, String(first.header));
  if (view.name === '390') check(v('first screen: the benefit, the service time and the next action are in view'), first.lede && first.serve && first.next, JSON.stringify(first));
  else check(v('first screen, no scrolling: the three lanes and the first line about messages'), first.lanes === 3 && first.lanesIn && first.msgIn && first.msg === 'No Telegram message yet.' && first.cards, JSON.stringify(first));
  check(v('chapter 1: the active button is whole and named, the title is not repeated'), !(await pillProblem()), await pillProblem());
  check(v('the transcript is shown once: no second, compact copy'), !(await page.$('#trCompact, .tr-compact')) && (await page.evaluate(() => __geo.copies('The host confirms the plan.'))) === 1);
  check(v('chapter 1: the host action is labelled Host console, not shown as a Telegram line'), /^Host console/i.test((await page.textContent('#trBody .tr-in .tr-k')).trim()) && !(await page.$('#trBody .tr-in .tr-bubble')));
  await shot(page, view, 'run-ch01');

  // The cook cards, and back, without changing chapter.
  await follow('#trBody [data-jump="cooks"]');
  // The heading in view below the header and the first card started (at the foot of the page it cannot reach the top).
  const jump = await page.evaluate(() => { const h = document.getElementById('peopleTitle').getBoundingClientRect(); const card = document.querySelector('#people .person').getBoundingClientRect(); return { below: h.top >= __geo.header().bottom - 1, inView: h.bottom <= innerHeight && card.top < innerHeight - 40, focus: document.activeElement?.id }; });
  s = await state();
  check(v('"cook cards" leads to the Cooks section, below the header, same chapter'), jump.below && jump.inView && jump.focus === 'cooks' && s.frame === 8, JSON.stringify(jump));
  await shot(page, view, 'run-ch01-cooks');
  await follow('#cooks .d-back');
  const back = await page.evaluate(() => { const r = document.getElementById('recording').getBoundingClientRect(); return { below: r.top >= __geo.header().bottom - 1, high: r.top < innerHeight / 2, focus: document.activeElement?.id }; });
  s = await state();
  check(v('"Back to the story" returns to the same chapter'), back.below && back.high && back.focus === 'recording' && s.frame === 8, JSON.stringify(back));
  if (view.drive === 'keyboard') {
    for (let i = 0; i < 8 && !(await page.evaluate(() => document.activeElement?.classList.contains('ch-pill'))); i++) await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => { const e = document.activeElement; const cs = getComputedStyle(e); return e.classList.contains('ch-pill') && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2; });
    check(v('keyboard focus is visible on the chapter buttons'), ring);
  }

  // ------------------------------------------------ chapters 1→13
  const path = [s.frame];
  const off = [];
  for (let c = 2; c <= 13; c++) {
    await press('#rpNext', 'ArrowRight');
    const want = story.chapters[c - 1];
    await waitFrame(want.frame);
    s = await state();
    path.push(s.frame);
    const said = want.input.kind === 'telegram' ? `${want.input.role}: ${want.input.said}` : want.input.text;
    const shown = await page.evaluate((p) => __geo.copies(p, '[class^="tr-"], [class*=" tr-"]'), want.input.kind === 'telegram' ? want.input.said : want.input.text);
    if (!(s.chapter === c && s.transcript.includes(said) && s.msgs === want.relay.length && want.relay.every((m) => s.transcript.includes(m.text))
      && s.statuses.join() === want.relay.map((m) => m.status).join())) off.push(`chapter ${c}: beat`);
    if (shown !== 1) off.push(`chapter ${c}: input shown ${shown} times`);
    const pill = await pillProblem();
    if (pill) off.push(`chapter ${c}: ${pill}`);
    if (c === 8) {
      check(v('chapter 8 (frame 65) is named for its shared cause'), s.title === 'Two duplicate card updates blocked', s.title);
      await page.click('#proof > summary');
      const note = await page.textContent('#proofBody .blocked-box');
      check(v('the trace says whom the two blocked cards were for: Bea, then Alex'), note.includes("Each logged reason names its card: Bea's, then Alex's.") && !note.includes('does not say who'));
      await page.click('#proof > summary');
      await page.evaluate(() => scrollTo(0, 0));
    }
    if ([3, 7, 9, 10, 11, 13].includes(c)) {
      await settle(page);
      if (c === 3 && view.name !== '390') check(v('no covered or cut label on the run timeline at chapter 3'), !(await timelineProblems(page)).length, (await timelineProblems(page)).join('; '));
      await shot(page, view, `run-ch${String(c).padStart(2, '0')}`);
    }
  }
  check(v(`chapters 1→13 by ${view.drive}: frames ${path.join('→')}`), path.join() === story.chapters.map((c) => c.frame).join());
  check(v('every chapter: its input once, its summary and relay lines, the active button whole, the title not repeated'), !off.length, off.join('; '));
  const sent = story.chapters.flatMap((c) => c.relay);
  check(v('relay lines over the run: 7 messages, 5 accepted, 2 uncertain, 3 Alex, 4 Bea, none in Lee or General'), sent.length === 7
    && sent.filter((m) => m.status === 'accepted').length === 5 && sent.filter((m) => m.recipient === 'alex').length === 3
    && sent.filter((m) => m.recipient === 'bea').length === 4 && !sent.some((m) => !['alex', 'bea'].includes(m.recipient)));
  check(v('Next stops at the last chapter'), await page.isDisabled('#rpNext'));

  // After the finale: reachable, never the first thing shown.
  await page.click('#framesBox > summary');
  await press('#tailBtn');
  await waitFrame(story.tail.from);
  s = await state();
  check(v('the technical tail starts at frame 88, behind "After the finale"'), s.frame === 88 && /After the finale/.test(s.when) && s.msgs === 0, s.when);
  await page.click('#framesBox > summary');
  await press('#rpRestart');
  await waitFrame(8);
  await press('#rpNext', 'ArrowRight');
  await press('#rpNext', 'ArrowRight');
  await waitFrame(26);
  const before = (await state()).frame;

  // The limits, from the intro's link.
  await page.evaluate(() => scrollTo(0, 0));
  await follow('#limitsLink');
  const lim = await page.evaluate(() => ({ open: document.getElementById('limits').open, focus: document.activeElement?.tagName, seen: __geo.seen(document.querySelector('#limits > summary')) }));
  const limits = await page.textContent('#limitsList');
  check(v('the intro link opens the limits'), lim.open && lim.focus === 'SUMMARY' && lim.seen
    && ['One person played every role', 'set up in WebChat', 'local test harness', 'one Gateway restart', 'three for Alex, four for Bea', 'Five were confirmed', 'not resent', "Lee's topic or in General", 'cap of seven'].every((w) => limits.includes(w)), JSON.stringify(lim));
  await shot(page, view, 'run-limits');
  await page.evaluate(() => scrollTo(0, 0));

  // ------------------------------------------------ the delay experiment
  await toTab('tabDelay');
  await page.waitForSelector('#dlBands .dl-band');
  await settle(page);
  const shownTab = await page.evaluate(() => ({ run: document.getElementById('runPanel').hidden, delay: document.getElementById('delayPanel').hidden, url: location.search, focus: document.activeElement?.id }));
  check(v('the tab switches to the experiment, in the URL too'), shownTab.run && !shownTab.delay && shownTab.url.includes('mode=delay') && (view.drive !== 'keyboard' || shownTab.focus === 'tabDelay'), JSON.stringify(shownTab));
  const pill = await page.textContent('#delayPanel .d-pill');
  check(v('labelled as a simulation with the same engine, OpenClaw not running'), pill.trim() === 'Interactive simulation · Same scheduling engine'
    && (await page.textContent('#dlAbout')).includes('OpenClaw is not running'));
  const bands = await page.$$eval('#dlBands .dl-band', (b) => b.map((x) => x.textContent));
  check(v('short bands from the engine: 0–5 No change, 6–20 Reorder, 21–30 Host decides'), bands.join('|') === '0–5 No change|6–20 Reorder|21–30 Host decides', bands.join('|'));
  const reading = await page.evaluate(() => ({ label: document.querySelector('label[for=dlRange]').textContent, now: document.getElementById('dlNow').textContent }));
  check(v('the reading says "Sam’s delay: On time" at 0'), reading.label === 'Sam’s delay' && reading.now === 'On time', JSON.stringify(reading));

  const read = () => page.evaluate(() => ({
    value: Number(document.getElementById('dlRange').value),
    effect: document.getElementById('dlEffect').textContent,
    head: document.getElementById('dlVerdictHead').textContent,
    detail: document.getElementById('dlDetail').textContent,
    tart: document.querySelector('#dlTable tbody tr:first-child td:nth-child(4)')?.textContent,
    options: [...document.querySelectorAll('#dlOptions .o-title')].map((x) => x.textContent),
    who: document.getElementById('dlWho').textContent,
    url: location.search,
  }));
  const matches = (r) => { const e = expected[r.value]; return r.effect === e.effect && r.tart === e.tart && r.options.join('|') === e.options.join('|'); };
  const setTo = async (d) => {
    if (view.drive === 'keyboard') {
      await page.focus('#dlRange');
      await page.keyboard.press('Home');
      for (let i = 0; i < d; i++) await page.keyboard.press('ArrowRight');
    } else {
      const now = (await read()).value;
      const sel = d > now ? '#dlPlus' : '#dlMinus';
      for (let i = 0; i < Math.abs(d - now); i++) await (view.drive === 'touch' ? page.tap(sel) : page.click(sel));
    }
    await settle(page);
    return read();
  };
  // Reading, slider (with room for its focus ring) and bands never meet; band text is never cut.
  const controlProblems = () => page.evaluate(() => {
    const out = [];
    const range = document.getElementById('dlRange').getBoundingClientRect();
    const ring = { left: range.left - 6, right: range.right + 6, top: range.top - 6, bottom: range.bottom + 6 };
    for (const el of document.querySelectorAll('.dl-read > *')) if (__geo.meets(el.getBoundingClientRect(), ring)) out.push(`"${el.textContent}" meets the slider`);
    for (const b of document.querySelectorAll('.dl-band')) {
      const br = b.getBoundingClientRect();
      if (__geo.meets(br, range)) out.push('a band under the slider');
      for (const c of b.children) { const r = c.getBoundingClientRect(); if (c.scrollWidth > c.clientWidth + 1 || r.right > br.right + 1 || r.bottom > br.bottom + 1) out.push(`band text cut: ${c.textContent}`); }
    }
    for (const id of ['dlMinus', 'dlPlus', 'dlReset']) {
      const r = document.getElementById(id).getBoundingClientRect();
      if (__geo.meets(r, range)) out.push(`${id} meets the slider`);
      for (const el of document.querySelectorAll('.dl-read > *')) if (__geo.meets(r, el.getBoundingClientRect())) out.push(`${id} meets the reading`);
    }
    return out;
  });
  // The chart: one origin for axis, lanes and markers; bars inside; no text cut or covered; labels apart.
  const chartProblems = () => page.evaluate(() => {
    const out = [];
    const tl = document.getElementById('dlTimeline');
    tl.scrollIntoView({ block: 'center' });
    const box = tl.getBoundingClientRect();
    if (box.width < 100) return ['chart not laid out'];
    const bars = [...tl.querySelectorAll('.dl-bar')];
    for (const bar of bars) {
      const br = bar.getBoundingClientRect();
      if (br.left < box.left - 1 || br.right > box.right + 1) out.push(`bar outside the chart: ${bar.getAttribute('aria-label')}`);
      for (const sp of bar.children) {
        const r = sp.getBoundingClientRect();
        if (sp.scrollWidth > sp.clientWidth + 1 || r.right > br.right + 1 || r.left < br.left - 1) out.push(`cut: "${sp.textContent}"`);
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit || !bar.contains(hit)) out.push(`covered: "${sp.textContent}" by ${hit?.className}`);
      }
    }
    const labels = [...tl.querySelectorAll('.dl-mark span')];
    labels.forEach((a, i) => {
      const r = a.getBoundingClientRect();
      if (r.left < box.left - 1 || r.right > box.right + 1) out.push(`marker label outside: ${a.textContent}`);
      for (const b of labels.slice(i + 1)) if (__geo.meets(r, b.getBoundingClientRect())) out.push(`marker labels overlap: ${a.textContent} / ${b.textContent}`);
      for (const bar of bars) if (__geo.meets(r, bar.getBoundingClientRect())) out.push(`marker label on a bar: ${a.textContent}`);
    });
    const ticks = [...tl.querySelectorAll('.dl-axis span')];
    ticks.forEach((t, i) => {
      const r = t.getBoundingClientRect();
      if (r.left < box.left - 1 || r.right > box.right + 1) out.push(`axis label outside: ${t.textContent}`);
      if (ticks[i + 1] && __geo.meets(r, ticks[i + 1].getBoundingClientRect())) out.push(`axis labels overlap: ${t.textContent}`);
    });
    const x0 = tl.querySelector('.dl-axis span.first').getBoundingClientRect().left;
    const lanes = tl.querySelector('.dl-rows').getBoundingClientRect().left;
    const marks = tl.querySelector('.dl-marks').getBoundingClientRect().left;
    if (Math.abs(x0 - lanes) > 1.5 || Math.abs(marks - lanes) > 1.5) out.push(`origin: axis ${x0}, lanes ${lanes}, markers ${marks}`);
    return out;
  });
  // The roast: its name whole in its bar; 18:00–19:20 and Alex in the bar or in the note beside the chart.
  const roastProblem = () => page.evaluate(() => {
    const bar = document.querySelector('#dlTimeline .dl-bar[data-task="roast"]:not(.ghost)');
    const label = bar?.querySelector('.b-label');
    if (!label || label.textContent !== 'Roast') return `roast name: ${label?.textContent}`;
    const time = bar.querySelector('.b-time')?.textContent ?? '';
    const note = document.getElementById('dlRoastNote');
    const inNote = !note.hidden && note.checkVisibility() && note.textContent.includes('18:00–19:20') && note.textContent.includes('Alex');
    return (time.includes('18:00–19:20') && time.includes('Alex')) || inNote ? '' : `roast times missing (bar "${time}")`;
  });

  const geo = [];
  const look = async (d) => {
    for (const p of await controlProblems()) geo.push(`${d}: ${p}`);
    for (const p of await chartProblems()) geo.push(`${d}: ${p}`);
  };
  check(v('on first opening: the roast is readable'), !(await roastProblem()), await roastProblem());
  await look(0);
  await page.evaluate(() => scrollTo(0, 0));
  await shot(page, view, 'delay-00');

  if (view.drive === 'keyboard') {
    // Every minute, against Node.
    const miss = [];
    await page.focus('#dlRange');
    await page.keyboard.press('Home');
    for (let d = 0; d <= 30; d++) {
      const r = await read();
      if (r.value !== d || !matches(r)) miss.push(`${d}: ${r.effect} ${r.tart}`);
      await page.keyboard.press('ArrowRight');
    }
    check(v('all 31 minutes match the engine run in Node (effect, tart, options)'), !miss.length, miss.join('; '));
    // The slider's focus ring, from the keyboard, is visible (its room is checked with the reading).
    await setTo(0);
    await page.focus('#dlPlus');
    await page.keyboard.press('Shift+Tab');
    const ring = await page.evaluate(() => { const e = document.activeElement; const cs = getComputedStyle(e); return e.id === 'dlRange' && cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2; });
    check(v('keyboard focus on the slider is visible'), ring);
  }
  let r = await setTo(5);
  const r5 = r;
  await look(5);
  r = await setTo(6);
  await look(6);
  check(v('5 min: unchanged · 6 min: the oven order flips'), r5.effect === 'No change' && matches(r5) && r.effect === EFFECT['standing-order'] && matches(r) && r5.who === 'Nobody gets new instructions.', `${r5.effect} / ${r.effect}`);
  r = await setTo(20);
  const r20 = r;
  await look(20);
  await page.evaluate(() => scrollTo(0, 0));
  await shot(page, view, 'delay-20');
  r = await setTo(21);
  await look(21);
  check(v('20 min: dinner together at 20:00, as in the recorded run · 21 min: the host must choose'), matches(r20) && r20.detail.includes('recorded run')
    && r20.head === 'Same dinner time, new oven order.' && matches(r) && r.effect === EFFECT['host-choice'] && r.options.length === 2, `${r20.tart} / ${r.options.join(' · ')}`);
  await page.evaluate(() => scrollTo(0, 0));
  await shot(page, view, 'delay-21');
  r = await setTo(30);
  const both = await page.evaluate(() => [...document.querySelectorAll('#dlOptions [data-opt]')].map((b) => { b.scrollIntoView({ block: 'center' }); return __geo.seen(b) ? b.dataset.opt : null; }).join());
  check(v('30 min: both alternatives, A and B, are shown'), both === 'A,B' && r.options.length === 2, both);
  await (view.drive === 'touch' ? page.tap('[data-opt="B"]') : page.click('[data-opt="B"]'));
  await settle(page);
  const rB = await read();
  await look(30);
  const marks = await page.$$eval('#dlTimeline .dl-mark span', (m) => m.map((x) => x.textContent));
  check(v('30 min, option B: dinner at 20:00, tart served at 20:10 (validated with tartService 70)'), rB.options[1] === 'Dinner at 20:00, then Tart at 20:10'
    && marks.includes('dinner 20:00') && marks.includes('tart served 20:10') && (await page.textContent('#dlTable thead')).includes('If B'), marks.join(' · '));
  check(v('the delay legend: color identifies the task, moved, before, serving'), (await page.textContent('#dlLegend')) === 'Color identifies the taskMovedBefore the delayServing');
  check(v('no sideways scrolling, experiment'), !(await wide()));
  check(v('reading, slider and bands apart, and the chart clean, at 0, 5, 6, 20, 21 and 30'), !geo.length, geo.slice(0, 6).join('; '));
  await page.locator('#dlOptions').scrollIntoViewIfNeeded();
  await shot(page, view, 'delay-30-B');
  if (view.name === '390') await shot(page, view, 'delay-30-B-full', true);

  await (view.drive === 'touch' ? page.tap('#dlReset') : view.drive === 'keyboard' ? (await page.focus('#dlReset'), page.keyboard.press('Enter')) : page.click('#dlReset'));
  await settle(page);
  r = await read();
  check(v('reset: back to on time, no change, the roast readable'), r.value === 0 && r.effect === 'No change' && !r.url.includes('late=') && !(await roastProblem()), JSON.stringify({ v: r.value, url: r.url, roast: await roastProblem() }));

  await toTab('tabRun');
  s = await state();
  check(v('the replay is where it was left: the experiment does not touch it'), s.frame === before && !s.url.includes('mode='), `${before} → ${s.frame}`);
  await toTab('tabDelay');
  await settle(page);
  const again = (await chartProblems()).concat((await roastProblem()) || []);
  check(v('back on the experiment: the chart is laid out again, the roast readable'), !again.length, again.join('; '));
  await toTab('tabRun');

  // Deep link straight into the experiment.
  await page.goto(`${root}?mode=delay&late=21`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#dlBands .dl-band');
  r = await read();
  check(v('a link can open the experiment at a given delay'), r.value === 21 && matches(r));

  const store = await page.evaluate(() => ({ keys: Object.keys(localStorage), cookies: document.cookie, sw: !!navigator.serviceWorker?.controller }));
  check(v('nothing is sent anywhere: only GETs to the static server, no cookies, no storage'), !outside.length && [...methods].every((m) => m === 'GET')
    && !store.cookies && !store.sw && store.keys.every((k) => k === 'vigilia-motion'), outside.concat([...methods]).join(', '));
  check(v('every file loads'), !failed.length, failed.join(', '));
  check(v('zero JS errors or warnings'), !errors.length, errors.join(' | ').slice(0, 300));
  await ctx.close();
}

await browser.close();
server.kill();
rmSync(tmp, { recursive: true, force: true });

const failedN = results.filter((x) => !x.ok).length;
const lines = [
  '# Vigilia static demo: browser check',
  '',
  `Served from a copy of \`${relative(process.cwd(), src) || '.'}\` outside the project, at \`${base}\` on loopback, by \`scripts/serve-static.mjs\`. Chrome headless via playwright-core.`,
  `Built from ${manifest.run}: ${manifest.frames} frames, ${manifest.chapters} chapters, ${manifest.files.length} files.`,
  '',
  `**${results.length - failedN} of ${results.length} checks passed.**`,
  '',
  ...results.map((x) => `- ${x.ok ? 'PASS' : '**FAIL**'} ${x.name}${x.detail && !x.ok ? ` · ${x.detail}` : ''}`),
  '',
  '## Screenshots',
  '',
  ...shots.map((f) => `- ${f}`),
  '',
];
writeFileSync(join(out, 'report.md'), lines.join('\n'));
console.log(`\n${results.length - failedN}/${results.length} checks passed. Report and ${shots.length} screenshots in ${out}`);
process.exit(failedN ? 1 : 0);
