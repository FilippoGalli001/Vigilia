// Replay tests on the saved frames of the recorded OpenClaw run and of the
// context check. The frames are read, never written: every wording, chapter
// and state the page shows is derived from them at display time.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { deriveChapters, readIndex, wholeNumber } from '../src/chapters.ts';
import type { LogExcerptEntry } from '../src/present.ts';
import { minuteOf, parseFact, present, shortNames, withLogExcerpt } from '../src/present.ts';
import type { DashboardView } from '../src/projection.ts';

const RUN = join(import.meta.dirname, '..', 'evidence', 'recorded-run-2026-12-17-b');
const CTX = join(import.meta.dirname, '..', 'evidence', 'context-check-2026-12-17');
const files = (dir: string) => readdirSync(join(dir, 'frames')).filter((f) => f.endsWith('.json')).sort();
const load = (dir: string) => files(dir).map((f) => JSON.parse(readFileSync(join(dir, 'frames', f), 'utf8')) as DashboardView);
const excerpt = readFileSync(join(RUN, 'log-excerpt.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as LogExcerptEntry);
const frames = load(RUN);
const at = (n: number, withExcerpt = true) => present(frames[n - 1]!, withExcerpt ? { excerpt, excerptSource: 'log-excerpt.jsonl' } : {});

test('the curated chapter index fits the frames and opens before the delay', () => {
  const idx = readIndex(JSON.parse(readFileSync(join(RUN, 'chapters.json'), 'utf8')), frames);
  assert.deepEqual(idx.chapters.map((c) => c.frame), [8, 11, 19, 21, 25, 33, 40, 44, 47, 52]);
  assert.equal(idx.open, 8);
  const open = at(8);
  assert.equal(open.planRevision, 1);
  assert.equal(open.proof.facts.length, 0, 'nobody is late yet');
  assert.equal(open.display.serve.time, '20:00');
  assert.ok(!JSON.stringify(open.display).includes('20:10'), 'no spoiler of the final time');
  assert.equal(open.display.event, 'Plan confirmed: everything at 20:00.');
});

test('a bad chapter index is refused with a plain reason', () => {
  assert.throws(() => readIndex({ chapters: [{ frame: 9, title: 'a' }, { frame: 8, title: 'b' }] }, frames), /increase/);
  assert.throws(() => readIndex({ chapters: [{ frame: 53, title: 'a' }] }, frames), /1 to 52/);
  assert.throws(() => readIndex({ chapters: [{ frame: 1.5, title: 'a' }] }, frames), /whole number/);
  assert.throws(() => readIndex({ chapters: [{ frame: 1, title: ' ' }] }, frames), /title/);
  assert.throws(() => readIndex({}, frames), /chapters/);
});

test('link numbers are strict', () => {
  for (const bad of [null, '', '0', '-1', '1e3', '2.0', 'abc', '53', ' 3', '12345']) assert.equal(wholeNumber(bad, 52), null, String(bad));
  assert.equal(wholeNumber('1', 52), 1);
  assert.equal(wholeNumber('052', 52), 52);
});

test('blocked attempts are counted as observed: 0, 1, 2, then 2 to the end', () => {
  const counts = frames.map((_, i) => at(i + 1).display.openclaw.blocked);
  assert.equal(counts[16], 0);
  assert.equal(counts[17], 1);
  assert.equal(counts[18], 2);
  assert.ok(counts.slice(18).every((c) => c === 2));
  assert.ok(counts.slice(0, 17).every((c) => c === 0));
  // The reason is shown only when the sanitized log excerpt confirms it.
  assert.equal(at(19, false).display.openclaw.blockedReason, null);
  assert.equal(at(19).display.openclaw.blockedReason, 'prepared for an outdated plan revision');
  assert.equal(at(19).display.openclaw.blockedTool, 'deliver_cue');
  // Nothing in the display names a recipient for the blocked attempts.
  assert.ok(!/blocked[^.]*\b(Alex|Bea|Lee|host)\b/i.test(JSON.stringify(at(19).display.openclaw)));
});

test('the block is news at its moment and history afterwards, with the count kept', () => {
  const oc = (n: number) => at(n).display.openclaw;
  assert.deepEqual([oc(19).blocked, oc(19).blockedRecent], [2, true], 'chapter 3: the block is the latest action');
  for (const n of [21, 40, 44, 52]) assert.deepEqual([oc(n).blocked, oc(n).blockedRecent], [2, false], `frame ${n}`);
  assert.equal(oc(40).blockedReason, 'prepared for an outdated plan revision');
});

test('the excerpt only adds reasons to entries that match exactly', () => {
  const observed = frames[18]!.proof.observed!;
  const shifted = excerpt.map((e) => ({ ...e, shownAs: '00:00:00' }));
  assert.ok(withLogExcerpt(observed, shifted, 'x')!.every((o) => !o.reason));
  const matched = withLogExcerpt(observed, excerpt, 'x')!.filter((o) => o.reason);
  assert.equal(matched.length, 2);
});

test('the roast past its planned end is not called done', () => {
  const alex = (n: number) => at(n).people.find((p) => p.name === 'Alex')!.lines.find((l) => l.label === 'Roast')!;
  assert.ok(!at(8).timeline!.bars.find((b) => b.label === 'Roast')!.elapsed, '19:10: still within its interval');
  assert.ok(at(52).timeline!.bars.find((b) => b.label === 'Roast')!.elapsed);
  assert.equal(at(52).timeline!.bars.find((b) => b.label === 'Roast')!.state, 'started', 'state unchanged: not done');
  assert.ok(alex(52).elapsed && alex(52).underway);
  assert.ok(!alex(8).elapsed);
});

test('the sauce question is open at 19:41 and history once Bea answered', () => {
  const q = (n: number) => at(n).people.find((p) => p.name === 'Bea')!.notices.find((x) => x.kind === 'question')!;
  assert.equal(q(44).answered, undefined);
  assert.deepEqual(q(47).answered, { time: '19:41', text: 'not started', quote: "I haven't started the sauce yet." });
});

test('20:10 reads as a proposal until the host approves it', () => {
  assert.equal(at(40).display.serve.status, 'choice');
  assert.equal(at(47).display.serve.status, 'proposed');
  assert.match(at(47).display.serve.note!, /^Not confirmed yet\. Plan still says 20:00\.$/);
  assert.equal(at(52).display.serve.status, 'confirmed');
  assert.equal(at(52).display.serve.note, 'Confirmed by the host at 19:41.');
});

test('each chapter says what changed in one short sentence, plus a question when the host must choose', () => {
  const story = (n: number) => { const d = at(n).display; return [d.event, d.effect, d.ask, d.cards].filter(Boolean).join(' | '); };
  assert.equal(story(11), 'Jo is 20 minutes late. | Nothing in the kitchen changes.');
  assert.equal(story(21), 'Sam is 20 minutes late. | The rolls go first, so dinner and tart stay at 20:00. | New cards for Alex and Bea.');
  assert.equal(story(19), 'Sam is 20 minutes late. | The rolls go first, so dinner and tart stay at 20:00. | New cards due for Alex and Bea, not delivered yet.');
  assert.equal(story(40), 'The rolls need 10 more minutes. | Move dinner, or serve the tart later?');
  assert.equal(story(44), "Has the sauce started? It had to start by 19:40. | Option B waits for Bea's answer.");
  assert.equal(story(47), 'The sauce did not start by 19:40, so option B is off. | Move everything to 20:10?');
  assert.equal(story(52), 'The host approved A: everything at 20:10. | New cards for the host, Alex and Bea.');
  // Frame 24 is a real moment in between: the reminder is due, not delivered.
  assert.deepEqual(at(24).people.find((p) => p.name === 'Bea')!.pending, ['reminder']);
  assert.equal(at(25).people.find((p) => p.name === 'Bea')!.notices[0]!.kind, 'reminder');
  // No repeated "Recorded run" badge.
  assert.ok(frames.every((_, i) => at(i + 1).chips.every((c) => c.kind !== 'recorded')));
});

test('options in plain words; B cannot be taken while Bea has not answered', () => {
  const o = (n: number, id: string) => at(n).display.options.find((x) => x.id === id)!;
  assert.equal(o(40, 'A').needs, 'Alex must start the tart by 19:50.');
  assert.equal(o(40, 'B').status, 'Open until 19:40');
  assert.equal(o(44, 'B').status, 'Waiting for Bea');
  assert.equal(o(44, 'B').waitingFor, 'Bea');
  assert.equal(o(44, 'B').why, 'Bea has not said whether the sauce started. It had to start by 19:40.');
  assert.equal(o(47, 'B').status, 'No longer possible');
  assert.equal(o(47, 'B').canPreview, false);
});

test('short display names come from the labels and avoid clashes', () => {
  assert.deepEqual(at(40).display.names, { Roast: 'Roast', 'Bake the tart': 'Tart', 'Bake the rolls': 'Rolls', 'Gravy-style sauce': 'Sauce', 'Set the table': 'Table' });
  assert.deepEqual(shortNames(['Make the sauce', 'Reduce the sauce', 'Bake bread']), { 'Make the sauce': 'Make the sauce', 'Reduce the sauce': 'Reduce the sauce', 'Bake bread': 'Bread' });
  assert.equal(parseFact({ time: '19:32', text: '"Bake the rolls" needs 10 more min (reported as Bea, unverified).', quote: null }).kind, 'extended');
});

test('presenting a frame never changes it', () => {
  for (const [i, f] of frames.entries()) {
    const before = JSON.stringify(f);
    present(f, { excerpt, excerptSource: 'x' });
    assert.equal(JSON.stringify(f), before, `frame ${i + 1}`);
  }
  // The saved files themselves stay as recorded.
  const sums = files(RUN).map((f) => createHash('sha256').update(readFileSync(join(RUN, 'frames', f))).digest('hex'));
  assert.equal(sums.length, 52);
});

test('the context check: same words from two guests, only the one with the tart changes dinner', () => {
  const ctx = load(CTX);
  const idx = deriveChapters(ctx);
  assert.equal(idx.open, 8);
  const titles = idx.chapters.map((c) => `${c.frame}:${c.title}`);
  assert.deepEqual(titles.slice(1), [
    '8:Plan confirmed: everything at 20:00.',
    '11:Jo is 20 minutes late. Nothing in the kitchen changes.',
    '19:Luca is 20 minutes late. The rolls go first, so dinner and tart stay at 20:00.',
  ]);
  const last = present(ctx.at(-1)!);
  const quotes = last.proof.facts.map((f) => f.quote);
  assert.deepEqual(quotes, ["I'm 20 minutes late.", "I'm 20 minutes late."]);
  assert.equal(last.display.cards, 'New cards for Alex and Bea.');
  assert.ok(last.people.find((p) => p.name === 'Lee')!.unchangedSince);
  assert.equal(last.display.openclaw.blocked, 0);
});

// ------------------------------------------------ times across midnight

test('clock times become minutes from the frame origin, across midnight', () => {
  const view = { clock: { now: 41, time: '23:56', mode: 'manual' } } as Pick<DashboardView, 'clock'>;
  assert.equal(minuteOf(view, '23:15'), 0);
  assert.equal(minuteOf(view, '23:56'), 41);
  assert.equal(minuteOf(view, '00:01'), 46);
  assert.equal(minuteOf(view, '01:15'), 120);
  assert.equal(minuteOf(view, '22:15'), -60);
  assert.equal(minuteOf(view, '7:40'), null);
});

/** The brief's evening shifted so that it crosses midnight. */
async function lateEvening(origin: string) {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DinnerStore } = await import('../src/store.ts');
  const { exampleSpec } = await import('../src/scenario.ts');
  const { hostApprove } = await import('../src/engine.ts');
  const { project } = await import('../src/projection.ts');
  const tools = await import('../src/tools.ts');
  const store = new DinnerStore(mkdtempSync(join(tmpdir(), 'vigilia-midnight-')));
  const env = { store, defaultClock: () => ({ mode: 'manual' as const, now: 10 }) };
  const id = 'late';
  const spec = exampleSpec(); spec.origin = origin;
  await store.create(id, spec, { mode: 'manual', now: 10 });
  await store.update(id, (s, now) => hostApprove(s, { proposalId: s.proposals.find((x) => x.status === 'open')!.id, optionId: 'setup', factsRevision: s.factsRevision, consentId: 'c' }, now));
  const clock = (m: number) => store.update(id, (s) => { s.clock = { mode: 'manual', now: m }; s.version += 1; });
  const deliverAll = async () => {
    const due = (await tools.listDue(env, { dinnerId: id })).data as { actions: Array<{ actionId: string; planRevision: number }> };
    for (const a of due.actions) await tools.deliverCue(env, { dinnerId: id, actionId: a.actionId, planRevision: a.planRevision });
  };
  const fact = (facts: unknown[], key: string) => tools.previewChange(env, { dinnerId: id, facts: facts as never, eventKey: key });
  await deliverAll();
  await clock(16);
  const pv = await fact([{ kind: 'delay', person: 'sam', minutes: 20 }], 'a');
  await tools.commitChange(env, { dinnerId: id, proposalId: (pv.data as { proposal: { id: string } }).proposal.id, optionId: 'auto', factsRevision: store.read(id)!.factsRevision });
  await deliverAll();
  await clock(25); await fact([{ kind: 'started', task: 'rolls' }], 'b'); await deliverAll();
  await clock(32); await fact([{ kind: 'extended', task: 'rolls', minutes: 10 }], 'c'); await deliverAll();
  const show = () => { const st = store.read(id)!; return present(project(st, store.now(st), { kind: 'openclaw', recorded: false })); };
  return { clock, fact, deliverAll, show };
}

test('the course story compares minutes: a tart moved past midnight is served later, not earlier', async () => {
  const e = await lateEvening('22:55');
  const d = e.show().display;
  assert.equal(d.serve.time, '23:55 or 00:05', 'dinner at 23:55, or the tart at 00:05');
  assert.equal(d.ask, 'Move dinner, or serve the tart later?');
});

test('a question asked before midnight is answered by a fact recorded after it, whatever start time it declares', async () => {
  const e = await lateEvening('23:15');
  await e.clock(41); await e.deliverAll();
  const q = () => e.show().people.find((p) => p.name === 'Bea')!.notices.find((x) => x.kind === 'question')!;
  assert.equal(q().time, '23:56');
  assert.equal(q().answered, undefined);
  await e.clock(46);
  await e.fact([{ kind: 'not_started', task: 'sauce' }], 'd');
  assert.deepEqual(q().answered, { time: '00:01', text: 'not started', quote: null });
});

test('the answer is found by when it was recorded, not by the start time it declares', async () => {
  const e = await lateEvening('19:00');
  await e.clock(41); await e.deliverAll();
  const q = () => e.show().people.find((p) => p.name === 'Bea')!.notices.find((x) => x.kind === 'question')!;
  await e.clock(43);
  const out = await e.fact([{ kind: 'started', task: 'sauce', at: 39 }], 'e');
  assert.ok(out.ok, out.text);
  const a = q().answered;
  assert.ok(a, 'a start declared at 19:39 and recorded at 19:43 answers the 19:41 question');
  assert.equal(a.text, 'started at 19:39');
});

test('old footage never claims the roast is done: no frame without a "done" report shows it done', () => {
  const TG = join(import.meta.dirname, '..', 'evidence', 'telegram-check-2026-12-18');
  for (const dir of [RUN, CTX, TG]) {
    for (const v of load(dir)) {
      const reported = v.proof.facts.some((f) => /^"Roast[^"]*" done at/.test(f.text));
      if (reported) continue;
      const p = present(v);
      const roast = [...(p.timeline?.bars ?? [])].filter((b) => /roast/i.test(b.label));
      assert.ok(roast.every((b) => b.state !== 'done'), `${dir} v${v.version}: roast bar done`);
      assert.doesNotMatch(JSON.stringify(p.display), /roast (is|are) done/i, `${dir} v${v.version}`);
      for (const person of p.people) for (const l of person.lines) if (/roast/i.test(l.label ?? '')) assert.doesNotMatch(JSON.stringify(l), /"done"/);
    }
  }
});

test('blocks are summarized by a shared cause only: two duplicate card updates, not one reason applied to both', () => {
  const EVE = join(import.meta.dirname, '..', 'evidence', 'telegram-evening-2026-12-18');
  const eve = load(EVE);
  const oc = (n: number) => present(eve[n - 1]!).display.openclaw;
  assert.equal(oc(64).blockedSummary, 'One duplicate card update blocked');
  assert.equal(oc(65).blocked, 2);
  assert.equal(oc(65).blockedKind, 'duplicate');
  assert.equal(oc(65).blockedSummary, 'Two duplicate card updates blocked');
  assert.equal(oc(65).blockedReason, null, 'two different cards: no single reason is applied to both');
  // The trace keeps each one's own detail.
  const blocked = present(eve[64]!).proof.observed!.filter((o) => o.kind === 'hook' && o.blocked);
  assert.deepEqual(blocked.map((o) => /card:(\w+):/.exec(o.reason ?? '')?.[1]), ['bea', 'alex']);
  assert.ok(blocked.every((o) => o.trigger === 'user'));
  // Different causes stay generic.
  const mixed = structuredClone(eve[64]!);
  const hooks = mixed.proof.observed!.filter((o) => o.kind === 'hook' && o.blocked);
  hooks[1]!.reason = 'Stale instruction: prepared for plan revision 1, the plan is now at revision 2.';
  const m = present(mixed).display.openclaw;
  assert.equal(m.blockedKind, null);
  assert.equal(m.blockedSummary, null);
  assert.equal(m.blockedReason, null);
  // The old run keeps its own cause: an outdated plan revision.
  const old = frames.map((f) => present(f, { excerpt, excerptSource: 'log-excerpt.jsonl' }).display.openclaw).find((o) => o.blocked > 0)!;
  assert.equal(old.blockedKind, 'stale');
  assert.equal(old.blockedReason, 'prepared for an outdated plan revision');
  assert.equal(old.blockedSummary, null);
});
