// Browser check of the dashboard on the local simulation, with Playwright and a
// real Chrome. It starts its own dashboard, walks the evening scene by scene,
// clicks the host's choices on the host view, and checks the read-only view:
// live updates without reload, double clicks, stale consent, no approval from
// the read-only view, resizing, reduced motion, no JS errors. It saves
// screenshots of the read-only view (page only, no browser chrome).
//
//   node scripts/ui-check.mjs --out <dir> [--chrome <path>] [--port 18961]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import { scrollsSideways, timelineProblems } from './page-checks.mjs';

const { values } = parseArgs({ options: {
  out: { type: 'string' }, port: { type: 'string', default: '18961' },
  chrome: { type: 'string', default: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
} });
if (!values.out) { console.error('--out <dir> is required'); process.exit(2); }
mkdirSync(values.out, { recursive: true });
const here = dirname(fileURLToPath(import.meta.url));
const port = values.port;
const base = `http://127.0.0.1:${port}/`;
const tmp = mkdtempSync(join(tmpdir(), 'vigilia-ui-'));
const urlFile = join(tmp, 'host-url.txt');

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, [join(here, 'dashboard.ts'), '--demo', '--port', port, '--host-url-file', urlFile], { stdio: ['ignore', 'pipe', 'pipe'] });
let serverErr = '';
server.stderr.on('data', (d) => { serverErr += d; });
for (let i = 0; i < 100; i++) { try { readFileSync(urlFile, 'utf8'); break; } catch { await sleep(100); } }
const hostUrl = readFileSync(urlFile, 'utf8').trim();

const browser = await chromium.launch({ executablePath: values.chrome, headless: true });
const errors = [];
async function open(url, viewport, extra = {}) {
  const ctx = await browser.newContext({ viewport, locale: 'en-US', deviceScaleFactor: 1, ...extra });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${viewport.width}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${viewport.width} console: ${m.text()}`); });
  let navigations = 0;
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations++; });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForSelector('#app[data-state="ready"]');
  await page.evaluate(() => { window.__mark = 'same-document'; });
  return { page, ctx, navigations: () => navigations };
}
const api = async (path, init) => {
  const res = await fetch(new URL(path, base), init);
  let body = null;
  try { body = await res.json(); } catch { /* not json */ }
  return { status: res.status, body };
};
const hostApi = (action, body) => api(new URL(`api/${action}`, hostUrl).pathname, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` }, body: JSON.stringify(body),
});
const hostView = async () => (await api(new URL('api/view', hostUrl).pathname)).body;
const settle = (page) => page.waitForTimeout(1500); // one poll plus the 0.68 s move
async function nextScene(host) {
  await host.page.click('#sceneNextBtn');
  await host.page.waitForTimeout(300);
}
async function shot(view, name, fullPage = false) {
  await settle(view.page);
  await view.page.screenshot({ path: join(values.out, name), fullPage });
}
async function noOverlap(page, label) {
  const overlaps = await page.evaluate(() => {
    const out = [];
    for (const row of document.querySelectorAll('.row')) {
      const boxes = [...row.querySelectorAll('.bar:not(.s-held):not(.entering)')].map((b) => ({ r: b.getBoundingClientRect(), t: b.textContent }));
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i].r; const b = boxes[j].r;
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.width > 0 && b.width > 0) out.push(`${boxes[i].t} / ${boxes[j].t}`);
      }
    }
    return out;
  });
  check(`no overlapping bars · ${label}`, overlaps.length === 0, overlaps.join('; '));
  const problems = await timelineProblems(page);
  check(`bar text readable, not covered by markers · ${label}`, problems.length === 0, problems.join('; '));
}

try {
  const host = await open(hostUrl, { width: 1440, height: 900 });
  const ro = await open(base, { width: 1440, height: 900 });

  // ---- read-only view cannot approve
  const roView = await api('api/view');
  const roText = JSON.stringify(roView.body);
  check('read-only projection has no host extras or tokens', !roView.body.host && !/token|consent"\s*:\s*\{|[A-Z]:\\\\|\/Users\//.test(roText));
  check('read-only page shows no choose buttons', await ro.page.locator('[data-choose]').count() === 0);
  check('read-only page hides test controls', await ro.page.locator('#testing').isHidden());
  const setupConsent = Object.values((await hostView()).host.consent)[0];
  const r1 = await api('api/approve', { method: 'POST', headers: { 'content-type': 'application/json', origin: base.slice(0, -1) }, body: JSON.stringify(setupConsent) });
  check('POST /api/approve without the host secret is refused', r1.status === 404, `status ${r1.status}`);
  const r2 = await api('wrong-secret/api/approve', { method: 'POST', headers: { 'content-type': 'application/json', origin: base.slice(0, -1) }, body: JSON.stringify(setupConsent) });
  check('POST with a wrong secret is refused', r2.status === 404, `status ${r2.status}`);
  const r3 = await hostApi('approve', { ...setupConsent, token: 'forged' });
  check('forged consent token is refused', r3.status === 409 && r3.body.code === 'stale_consent', `status ${r3.status}`);
  const r4 = await api(new URL('api/approve', hostUrl).pathname, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: JSON.stringify(setupConsent) });
  check('cross-origin POST is refused', r4.status === 403, `status ${r4.status}`);
  check('nothing was approved by refused requests', (await hostView()).view.planRevision === 0);

  // ---- scene 0: proposed plan, host confirms with a double submit
  await shot(ro, '1440x900-00-proposed-plan.png');
  const [a, b] = await Promise.all([hostApi('approve', setupConsent), hostApi('approve', setupConsent)]);
  const statuses = [a.status, b.status].sort();
  check('double submit of one consent: exactly one applies', statuses[0] === 200 && statuses[1] === 409, `${a.status}/${b.status} ${a.body.code ?? ''}${b.body.code ?? ''}`);
  const afterDouble = (await hostView()).view;
  check('one consent recorded, plan revision 1', afterDouble.proof.consents.length === 1 && afterDouble.planRevision === 1);

  // ---- scene 1: first cards; read-only page updates in place
  await nextScene(host);
  await ro.page.waitForFunction(() => document.querySelectorAll('.person .p-tag.first').length === 3, null, { timeout: 5000 });
  check('read-only view updated live without reload', await ro.page.evaluate(() => window.__mark) === 'same-document' && ro.navigations() === 1);
  await ro.page.click('#proof summary');
  await shot(ro, '1440x900-01-initial-plan.png');
  await ro.page.click('#proof summary');
  await noOverlap(ro.page, 'initial plan');

  // ---- scenes 2-3: Jo, then Sam; before/after for Alex and Bea, Lee unchanged
  await nextScene(host);
  await ro.page.waitForFunction(() => document.getElementById('event').textContent.includes('Nothing in the kitchen changes'));
  const tartBefore = await ro.page.locator('.row.primary .bar.c1').boundingBox();
  await nextScene(host);
  await ro.page.waitForFunction(() => document.getElementById('event').textContent.includes('first, so'));
  await ro.page.waitForTimeout(250);
  const midMove = await ro.page.locator('.row.primary .bar.c1').boundingBox();
  await settle(ro.page);
  const tartAfter = await ro.page.locator('.row.primary .bar.c1').boundingBox();
  check('tart bar slides to its new slot (animated, not a jump)', tartAfter.x > tartBefore.x + 20 && midMove.x > tartBefore.x && midMove.x < tartAfter.x, `${Math.round(tartBefore.x)} → ${Math.round(midMove.x)} → ${Math.round(tartAfter.x)}`);
  const tags = await ro.page.$$eval('.person', (els) => els.map((e) => `${e.querySelector('h3').firstChild.textContent.trim()}: ${e.querySelector('.p-tag').textContent}`));
  check('Alex and Bea show a plan update, Lee unchanged', tags.some((t) => /^Alex: New plan/.test(t)) && tags.some((t) => /^Bea: New plan/.test(t)) && tags.some((t) => /^Lee: Plan unchanged/.test(t)), tags.join(' | '));
  check('before positions shown for the two trays', await ro.page.locator('.row.secondary .bar.s-before').count() === 2);
  await shot(ro, '1440x900-02-sam-late.png');
  await noOverlap(ro.page, 'Sam +20');

  // ---- scenes 4-6: rolls in, table, rolls +10 → host choice
  const rollsBefore = await ro.page.locator('.row.primary .bar.c2').boundingBox();
  await nextScene(host); await nextScene(host); await nextScene(host);
  await ro.page.waitForFunction(() => document.querySelectorAll('.opt.open').length === 2);
  await settle(ro.page);
  const rollsAfter = await ro.page.locator('.row.primary .bar.c2').boundingBox();
  check('started rolls keep their start; only the end moves', Math.abs(rollsAfter.x - rollsBefore.x) < 1 && rollsAfter.width > rollsBefore.width + 10, `x ${Math.round(rollsBefore.x)}→${Math.round(rollsAfter.x)}, w ${Math.round(rollsBefore.width)}→${Math.round(rollsAfter.width)}`);
  const confirmedTart = await ro.page.locator('.row.primary .bar.c1').getAttribute('class');
  check('preview does not change confirmed assignments (tart stays on hold in the plan row)', /s-held/.test(confirmedTart) && await ro.page.locator('.row.secondary .bar.s-preview').count() >= 1);
  check('read-only view offers Preview A / Preview B, never Approve', await ro.page.locator('[data-preview="A"]').textContent() === 'Previewing A' && await ro.page.locator('[data-preview="B"]').textContent() === 'Preview B' && await ro.page.locator('[data-choose]').count() === 0);
  check('host view offers Approve A and Approve B', await host.page.locator('[data-choose="A"]').textContent() === 'Approve A' && await host.page.locator('[data-choose="B"]').textContent() === 'Approve B');
  check('choice shown as one event and one question', /^The .+ 10 more minutes\.$/.test(await ro.page.locator('#event').textContent()) && /\?$/.test(await ro.page.locator('#ask').textContent()));
  await shot(ro, '1440x900-03-choice-open.png');
  await shot(host, '1440x900-03-choice-open-host-view.png');
  await noOverlap(ro.page, 'choice open');
  // Preview B in the read-only view; keep focus across a live update.
  await ro.page.click('[data-preview="B"]');
  await ro.page.waitForTimeout(200);
  check('preview switches to option B', /B ·/.test(await ro.page.locator('.row.secondary .bar.s-preview').first().textContent()) && await ro.page.locator('[data-preview="B"]').textContent() === 'Previewing B');
  await ro.page.click('#proof summary');
  await ro.page.evaluate(() => { document.getElementById('proofBody').scrollTop = 60; });
  await ro.page.focus('[data-preview="A"]');
  await hostApi('clock', { now: '19:33' });
  await ro.page.waitForFunction(() => document.getElementById('clock').textContent === '19:33');
  await ro.page.waitForTimeout(300);
  const kept = await ro.page.evaluate(() => ({ focus: document.activeElement?.dataset?.focus, open: document.getElementById('proof').open, scroll: document.getElementById('proofBody').scrollTop }));
  check('focus, open panel and scroll survive a live update', kept.focus === 'preview-A' && kept.open && kept.scroll >= 50, JSON.stringify(kept));
  await ro.page.click('#proof summary');
  await ro.page.click('[data-preview="A"]');

  // 1280×720 and mobile at the decision
  const small = await open(base, { width: 1280, height: 720 });
  await settle(small.page);
  const tlBox = await small.page.locator('#tl').boundingBox();
  const decBox = await small.page.locator('#decision').boundingBox();
  const overflow = await small.page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  check('1280×720: timeline and decision visible above the fold, no sideways scroll', tlBox.y + 120 < 720 && decBox.y < 400 && !overflow, `timeline top ${Math.round(tlBox.y)}, decision top ${Math.round(decBox.y)}`);
  await small.page.screenshot({ path: join(values.out, '1280x720-03-choice-open.png') });
  await noOverlap(small.page, '1280×720');
  const mobile = await open(base, { width: 390, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await settle(mobile.page);
  const mOverflow = await scrollsSideways(mobile.page);
  check('mobile 390×844: no sideways scroll, timeline rendered', !mOverflow && await mobile.page.locator('.lane').count() >= 3);
  const mProblems = await timelineProblems(mobile.page);
  check('mobile 390×844: now marker and service labels on separate rows, bar text uncovered', mProblems.length === 0, mProblems.join('; '));
  await mobile.page.screenshot({ path: join(values.out, 'mobile-390x844-03-choice-open.png'), fullPage: true });
  // Resize a live page.
  await ro.page.setViewportSize({ width: 1024, height: 768 });
  await ro.page.waitForTimeout(400);
  const roOverflow = await ro.page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  await ro.page.setViewportSize({ width: 1440, height: 900 });
  check('resizing a live page keeps the layout inside the window', !roOverflow);

  // ---- scene 7: deadline passes, sauce status unknown → B needs Bea's answer
  const staleB = (await hostView()).host.consent.B;
  await nextScene(host);
  await ro.page.waitForFunction(() => document.querySelector('.opt.needs-answer'));
  check('B shows it needs Bea\'s answer and cannot be approved', /Waiting for Bea/.test(await ro.page.locator('.opt.needs-answer').textContent()) && /cannot be approved until Bea answers/.test(await ro.page.locator('.opt.needs-answer').textContent()));
  await host.page.waitForFunction(() => document.querySelector('.opt.needs-answer [data-choose]'));
  check('host cannot choose B while the sauce status is unknown (button disabled)', await host.page.locator('[data-choose="B"]').isDisabled());
  const rB = await hostApi('approve', staleB);
  check('server refuses B while the status is unknown', rB.status === 409 && rB.body.code === 'status_unknown', `${rB.status} ${rB.body.code}`);
  await shot(ro, '1440x900-04-deadline-question.png');

  // ---- scene 8: sauce not started → B withdrawn; old consent is stale
  const staleA = (await hostView()).host.consent.A;
  await nextScene(host);
  await ro.page.waitForFunction(() => document.querySelector('.opt.withdrawn'));
  const rA = await hostApi('approve', staleA);
  check('consent prepared before the new fact is refused', rA.status === 409 && ['stale_consent', 'stale_proposal', 'stale_revision'].includes(rA.body.code), `${rA.status} ${rA.body.code}`);
  check('B withdrawn, A still waits for an explicit choice', /No longer possible/.test(await ro.page.locator('.opt.withdrawn').textContent()) && (await hostView()).view.planRevision === 2);
  check('20:10 reads as a proposal before the host approves', await ro.page.locator('#serve').getAttribute('data-status') === 'proposed' && /Not confirmed yet/.test(await ro.page.locator('#serveNote').textContent()));
  await shot(ro, '1440x900-05-b-withdrawn.png');
  await host.page.waitForFunction(() => document.querySelector('[data-choose="A"]:not([disabled])'));
  await host.page.dblclick('[data-choose="A"]');
  await host.page.waitForFunction(() => document.getElementById('decResult').textContent.length > 0 && !document.getElementById('decResult').textContent.startsWith('Sending'));
  const msg = await host.page.locator('#decResult').textContent();
  const afterA = (await hostView()).view;
  check('double click on Approve A applies once', afterA.proof.consents.length === 2 && afterA.planRevision === 3 && /Option A chosen/.test(msg), msg);

  // ---- scene 9: last cards
  await nextScene(host);
  await ro.page.waitForFunction(() => document.getElementById('cardsLine').textContent.includes('New cards'));
  check('after approval the time reads as confirmed by the host', await ro.page.locator('#serve').getAttribute('data-status') === 'confirmed' && /Confirmed by the host/.test(await ro.page.locator('#serveNote').textContent()));
  check('simulation never shows OpenClaw blocks', await ro.page.locator('#ocLine').getAttribute('data-blocked') === '0' && /no OpenClaw log/.test(await ro.page.locator('#ocLine').textContent()));
  await shot(ro, '1440x900-06-final-a.png');
  await noOverlap(ro.page, 'final A');
  await shot(host, '1440x900-06-final-a-host-view.png');
  check('read-only page never reloaded during the evening', await ro.page.evaluate(() => window.__mark) === 'same-document' && ro.navigations() === 1);

  // Reduced motion
  const still = await open(base, { width: 1440, height: 900 }, { reducedMotion: 'reduce' });
  const dur = await still.page.$eval('.bar', (b) => getComputedStyle(b).transitionDuration);
  check('reduced motion turns transitions off', dur.split(',').every((d) => parseFloat(d) === 0), dur);

  // Disconnection (connection errors after this point are expected)
  const jsErrors = errors.splice(0);
  server.kill();
  await ro.page.waitForFunction(() => document.getElementById('conn').textContent.startsWith('Disconnected'), null, { timeout: 8000 }).catch(() => {});
  check('disconnection is shown', /Disconnected/.test(await ro.page.locator('#conn').textContent()));
  await ro.page.screenshot({ path: join(values.out, '1440x900-07-disconnected.png') });
  check('no JavaScript errors or console errors before the server stopped', jsErrors.length === 0, jsErrors.slice(0, 5).join(' | '));
} catch (e) {
  check('ui check ran to the end', false, String(e?.stack ?? e));
} finally {
  await browser.close();
  server.kill();
  rmSync(tmp, { recursive: true, force: true });
}
if (serverErr.trim()) console.log('dashboard stderr:', serverErr.trim().slice(0, 800));
const failed = results.filter((r) => !r.ok);
writeFileSync(join(values.out, 'ui-check.json'), JSON.stringify({ label: 'UI check on the local simulation (not an OpenClaw run)', at: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results }, null, 1));
console.log(`\n${results.length - failed.length}/${results.length} UI checks passed`);
process.exit(failed.length ? 1 : 0);
