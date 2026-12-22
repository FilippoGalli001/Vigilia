// State-transition tests for the cases found in review 01: consent bound to the
// exact draft, plans that become impossible, an oven still busy, repeated
// events, cards returning to earlier content, discordant start reports and
// reminders that must not repeat. Controlled clock, no Gateway.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Action, DinnerState, FactInput } from '../src/engine.ts';
import { commitStandingOrder, createDinner, deliver, dueActions, heldTasks, hostApprove, normalizeDraft, recordFacts, sweep } from '../src/engine.ts';
import type { DinnerSpec } from '../src/model.ts';
import { exampleSpec } from '../src/scenario.ts';
import { planIssues, solve } from '../src/solver.ts';
import { DinnerStore } from '../src/store.ts';
import { draftDinner, previewChange } from '../src/tools.ts';

const clock = { mode: 'manual' as const, now: 10 };
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const storage = () => { const d = mkdtempSync(join(tmpdir(), 'vigilia-t-')); dirs.push(d); return new DinnerStore(d); };

const openP = (s: DinnerState) => s.proposals.find((p) => p.status === 'open')!;
const consent = (s: DinnerState, optionId = 'setup', consentId = `c-${optionId}`) =>
  ({ proposalId: openP(s).id, optionId, factsRevision: s.factsRevision, consentId });
let n = 0;
const say = (s: DinnerState, now: number, ...facts: FactInput[]) => recordFacts(s, { facts, eventKey: `t${n++}` }, now);

function confirmed(spec: DinnerSpec = exampleSpec()): DinnerState {
  const { state } = createDinner('eve', spec, 10, clock);
  hostApprove(state!, consent(state!), 10);
  return state!;
}
function wake(s: DinnerState, now: number): Action[] {
  const acts = dueActions(s, now, sweep(s, now));
  for (const a of acts) deliver(s, a, now);
  return acts;
}
const cues = (acts: Action[], who: string) => acts.filter((a) => a.kind === 'cue' && a.recipient === who);
const samLate = (s: DinnerState, now = 16) => {
  say(s, now, { kind: 'delay', person: 'sam', minutes: 20 });
  commitStandingOrder(s, { proposalId: openP(s).id, optionId: 'auto', factsRevision: s.factsRevision }, now);
};

// ------------------------------------------------ P0 consent bound to the draft

test('a new draft with the same times gets a new proposal id; old consent is refused', async () => {
  const store = storage();
  const spec = exampleSpec();
  const first = (await store.create('eve', spec, clock)).state!;
  const old = consent(first);
  spec.items[0]!.holder = 'jo';
  const second = (await store.create('eve', spec, clock)).state!;
  assert.notEqual(openP(second).id, old.proposalId);
  assert.notEqual(second.draftId, first.draftId);
  assert.ok(second.version > first.version, 'versions keep growing across drafts');
  await assert.rejects(store.update('eve', (s, now) => hostApprove(s, old, now)), /unknown_proposal|No proposal/);
  assert.equal(store.read('eve')!.planRevision, 0);
});

test('the same draft regenerated still needs a fresh confirmation', async () => {
  const store = storage();
  const first = (await store.create('eve', exampleSpec(), clock)).state!;
  const old = consent(first);
  const again = (await store.create('eve', exampleSpec(), clock)).state!;
  assert.notEqual(openP(again).id, old.proposalId);
  await assert.rejects(store.update('eve', (s, now) => hostApprove(s, old, now)));
  const ok = await store.update('eve', (s, now) => hostApprove(s, consent(s, 'setup', 'fresh'), now));
  assert.equal(ok.result.revision, 1);
});

test('two concurrent confirmations from two console instances commit once', async () => {
  const a = storage();
  const b = new DinnerStore(a.root);
  const s = (await a.create('eve', exampleSpec(), clock)).state!;
  const form = consent(s);
  const results = await Promise.allSettled([
    a.update('eve', (x, now) => hostApprove(x, { ...form, consentId: 'tab-1' }, now)),
    b.update('eve', (x, now) => hostApprove(x, { ...form, consentId: 'tab-2' }, now)),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(String((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason), /stale_proposal|committed/);
  const final = a.read('eve')!;
  assert.equal(final.planRevision, 1);
  assert.equal(final.consents.length, 1);
});

test('a proposal is refused if the dinner data under it changed', () => {
  const s = confirmed();
  say(s, 15, { kind: 'delay', person: 'sam', minutes: 35 });
  const form = consent(s, 'A');
  s.spec.items[0]!.holder = 'jo'; // edited behind the engine's back
  assert.throws(() => hostApprove(s, form, 15), (e: Error & { code?: string }) => e.code === 'stale_draft');
});

// ------------------------------------------------ P0 impossible plan

test('no option: the tart goes on hold, the host is told, independent cues continue', () => {
  const s = confirmed();
  wake(s, 10);
  const r = say(s, 15, { kind: 'expected_at', person: 'sam', at: 270 });
  assert.equal(r.effect, 'infeasible');
  assert.deepEqual(heldTasks(s), ['tart']);
  const at25 = wake(s, 25);
  assert.equal(cues(at25, 'alex').length, 0);
  assert.ok(s.cards.host!.lines.some((l) => l.startsWith('Problem since 19:15')));
  assert.ok(s.cards.alex!.lines.some((l) => /Bake the tart: ON HOLD/.test(l)));
  assert.equal(cues(wake(s, 30), 'lee').length, 1, 'the table is independent');
  assert.equal(cues(wake(s, 45), 'bea').length, 1, 'the rolls are independent');
});

test('the hold survives unrelated facts and blocks a cue computed before it', () => {
  const s = confirmed();
  wake(s, 10);
  const before = cues(dueActions(s, 25), 'alex')[0]!;
  assert.ok(before, 'Alex cue was due before the change');
  say(s, 25, { kind: 'expected_at', person: 'sam', at: 270 });
  assert.throws(() => deliver(s, before, 25), /not_due|not due/);
  say(s, 26, { kind: 'delay', person: 'jo', minutes: 10 });
  assert.deepEqual(heldTasks(s), ['tart']);
  assert.equal(cues(wake(s, 27), 'alex').length, 0);
});

test('a later correction releases the hold and the valid plan runs again', () => {
  const s = confirmed();
  wake(s, 10);
  say(s, 15, { kind: 'expected_at', person: 'sam', at: 270 });
  wake(s, 15);
  const r = say(s, 18, { kind: 'expected_at', person: 'sam', at: 20 });
  assert.equal(r.effect, 'none');
  assert.equal(s.holds, null);
  assert.deepEqual(s.plan!.placements.tart, [25, 45]);
  const acts = wake(s, 25);
  assert.ok(!s.cards.host!.lines.some((l) => l.startsWith('Problem')));
  assert.ok(s.cards.alex!.lines.some((l) => l.startsWith('Bake the tart: 19:25–19:45')));
  assert.equal(cues(acts, 'alex').length, 1);
});

// ------------------------------------------------ P0 oven still busy

test('a roast extension keeps the oven busy plus the changeover', () => {
  const s = confirmed();
  const r = say(s, 15, { kind: 'extended', task: 'roast', minutes: 10 });
  assert.equal(r.effect, 'host-choice');
  for (const o of openP(s).options) {
    assert.ok(Math.min(o.placements.tart![0], o.placements.rolls![0]) >= 35, `option ${o.id} reuses the oven early`);
  }
  assert.equal(cues(wake(s, 25), 'alex').length, 0);
});

test('validation rejects a tray inside the changeover; same settings need none', () => {
  const spec = exampleSpec();
  const roast = spec.tasks.find((t) => t.id === 'roast')!;
  roast.locked = [-60, 30];
  roast.duration = 90;
  const placements = { roast: [-60, 30], tart: [32, 52], rolls: [52, 67], sauce: [57, 67], table: [30, 40] } as Record<string, [number, number]>;
  const issues = planIssues(spec, { placements, courses: { main: 70, dessert: 70 } }, 15);
  assert.ok(issues.some((i) => i.text === 'Roast conflicts with Bake the tart'));
  spec.tasks.find((t) => t.id === 'tart')!.settings = { oven: '200C' };
  const fixed = planIssues(spec, { placements, courses: { main: 70, dessert: 70 } }, 15);
  assert.ok(!fixed.some((i) => i.text.includes('Roast conflicts')), 'no temperature change, no changeover');
  assert.ok(fixed.some((i) => i.text === 'Bake the tart conflicts with Bake the rolls'), 'the switch back to 180C needs it');
  spec.tasks.find((t) => t.id === 'tart')!.settings = { oven: '180C' };
  const plan = solve({ spec, now: 15, courseTimes: { main: 70, dessert: 70 } })!;
  assert.ok(plan.placements.tart![0] >= 35 && plan.placements.rolls![0] >= 35);
});

test('drafts with inconsistent equipment data ask instead of guessing', () => {
  const spec = exampleSpec();
  spec.tasks.find((t) => t.id === 'sauce')!.settings = { oven: '180C' };
  spec.resources[0]!.changeover = -5;
  const r = normalizeDraft(spec);
  assert.equal(r.spec, null);
  assert.ok(r.questions.some((q) => /setting for oven but does not use it/.test(q)));
  assert.ok(r.questions.some((q) => /need between jobs/.test(q)));
});

// ------------------------------------------------ P1 repeated events

test('a repeated event is an idempotent receipt, also after the commit', async () => {
  const store = storage();
  const env = { store, defaultClock: () => clock };
  await draftDinner(env, { dinnerId: 'eve', draft: exampleSpec() as never });
  await store.update('eve', (s, now) => hostApprove(s, consent(s), now));
  const input = { dinnerId: 'eve', eventKey: 'msg-sam', facts: [{ kind: 'delay' as const, person: 'sam', minutes: 20 }] };
  await previewChange(env, input);
  await store.update('eve', (s, now) => commitStandingOrder(s, { proposalId: openP(s).id, optionId: 'auto', factsRevision: s.factsRevision }, now));
  const before = store.read('eve')!;
  const again = await previewChange(env, input);
  assert.equal(again.ok, true, again.text);
  assert.doesNotMatch(again.text, /commit_change\(/);
  const after = store.read('eve')!;
  assert.equal(after.version, before.version, 'a receipt writes nothing');
  assert.deepEqual(after.facts, before.facts);
  const reused = await previewChange(env, { ...input, facts: [{ kind: 'delay', person: 'sam', minutes: 30 }] });
  assert.match(reused.text, /clarify/);
  assert.equal(store.read('eve')!.spec.people.find((p) => p.id === 'sam')!.availableFrom, 40);
});

// ------------------------------------------------ P1 cards returning to earlier content

test('a card can return to earlier content; a retried delivery is still deduped', () => {
  const s = confirmed();
  wake(s, 10);
  const x = s.cards.host!.lines;
  say(s, 15, { kind: 'delay', person: 'sam', minutes: 35 });
  wake(s, 15);
  assert.notDeepEqual(s.cards.host!.lines, x);
  say(s, 16, { kind: 'custody', item: 'tart', holder: null, at: 16 });
  const back = dueActions(s, 16).find((a) => a.recipient === 'host')!;
  deliver(s, back, 16);
  assert.deepEqual(s.cards.host!.lines, x);
  assert.equal(s.cards.host!.seq, 3);
  assert.throws(() => deliver(s, back, 16), /already delivered/);
  assert.equal(dueActions(s, 16).filter((a) => a.recipient === 'host').length, 0);
});

// ------------------------------------------------ P1 start reports

function rollsExtended(): DinnerState {
  const s = confirmed();
  samLate(s);
  say(s, 25, { kind: 'started', task: 'rolls', at: 25 });
  say(s, 32, { kind: 'extended', task: 'rolls', minutes: 10 });
  return s;
}
const rolls = (s: DinnerState) => s.spec.tasks.find((t) => t.id === 'rolls')!;

test('a discordant start asks and keeps the interval with its extension', () => {
  const s = rollsExtended();
  const rev = s.factsRevision;
  const r = say(s, 33, { kind: 'started', task: 'rolls', at: 33 });
  assert.equal(r.effect, 'clarify');
  assert.match(r.questions[0]!, /19:25, now due out at 19:50.*19:33/);
  assert.match(r.hints[0]!, /corrects="f\d+"/);
  assert.deepEqual(rolls(s).locked, [25, 50]);
  assert.equal(s.factsRevision, rev);
});

test('an identical repeat changes nothing and keeps the open decision valid', () => {
  const s = rollsExtended();
  const form = consent(s, 'A');
  const r = say(s, 34, { kind: 'started', task: 'rolls', at: 25 });
  assert.equal(r.effect, 'none');
  assert.equal(r.alreadyKnown, 1);
  assert.deepEqual(rolls(s).locked, [25, 50]);
  assert.equal(openP(s).id, form.proposalId);
  hostApprove(s, form, 34);
  assert.deepEqual(s.plan!.courses, { main: 70, dessert: 70 });
});

test('a named correction moves the start and keeps the extension length', () => {
  const s = rollsExtended();
  const ref = s.facts.filter((f) => f.task === 'rolls' && f.kind === 'started').at(-1)!.id;
  assert.equal(say(s, 34, { kind: 'started', task: 'rolls', at: 27, corrects: 'f999' }).effect, 'clarify');
  say(s, 34, { kind: 'started', task: 'rolls', at: 27, corrects: ref });
  assert.deepEqual(rolls(s).locked, [27, 52]);
});

// ------------------------------------------------ P1 reminders

test('a new plan revision does not repeat a reminder; a real reschedule does', () => {
  const s = confirmed();
  wake(s, 10);
  samLate(s);
  wake(s, 16);
  say(s, 25, { kind: 'started', task: 'rolls', at: 25 });
  assert.equal(cues(wake(s, 30), 'lee').length, 1);
  say(s, 32, { kind: 'extended', task: 'rolls', minutes: 10 });
  hostApprove(s, consent(s, 'A'), 34);
  assert.equal(cues(wake(s, 34), 'lee').length, 0);

  const t = confirmed();
  wake(t, 10);
  say(t, 20, { kind: 'delay', person: 'lee', minutes: 5 });
  commitStandingOrder(t, { proposalId: openP(t).id, optionId: 'auto', factsRevision: t.factsRevision }, 20);
  assert.deepEqual(t.plan!.placements.table, [35, 45]);
  assert.equal(cues(wake(t, 30), 'lee').length, 0);
  assert.deepEqual(cues(wake(t, 35), 'lee').map((a) => a.actionId), ['cue:lee:table@35']);
});

// ------------------------------------------------ input checks

test('person ids are safe file names, unique and never "host"', () => {
  const ask = (mutate: (s: DinnerSpec) => void) => { const s = exampleSpec(); mutate(s); return normalizeDraft(s).questions.join(' | '); };
  assert.match(ask((s) => { s.people[4]!.id = 'host'; s.tasks[4]!.assignee = 'host'; }), /reserved for the host/);
  assert.match(ask((s) => { s.people[4]!.id = 'con'; s.tasks[4]!.assignee = 'con'; }), /reserved by the operating system/);
  assert.match(ask((s) => { s.people[4]!.id = '../lee'; s.tasks[4]!.assignee = '../lee'; }), /lowercase letters/);
  assert.match(ask((s) => { s.people[4]!.id = 'jo'; }), /share the id "jo"/);
  assert.match(ask((s) => { s.people[4]!.id = 'l'.repeat(40); s.tasks[4]!.assignee = 'l'.repeat(40); }), /1-32/);
});

test('impossible clock times and incoherent durations are refused', async () => {
  const store = storage();
  const env = { store, defaultClock: () => clock };
  const bad = exampleSpec() as unknown as Record<string, unknown>;
  (bad.people as Array<Record<string, unknown>>)[2]!.availableFrom = '25:10';
  assert.match((await draftDinner(env, { dinnerId: 'eve', draft: bad as never })).text, /bad_time/);
  const locked = exampleSpec();
  locked.tasks[0]!.duration = 70;
  assert.ok(normalizeDraft(locked).questions.some((q) => /runs 80 min by its times but takes 70/.test(q)));
  await draftDinner(env, { dinnerId: 'eve', draft: exampleSpec() as never });
  for (const at of ['19:60', '7pm', '-1:00']) {
    const r = await previewChange(env, { dinnerId: 'eve', facts: [{ kind: 'expected_at', person: 'sam', at: at as never }] });
    assert.equal(r.ok, false, at);
    assert.match(r.text, /bad_time/);
  }
  const s = confirmed();
  assert.equal(say(s, 20, { kind: 'started', task: 'rolls', at: 30 }).effect, 'clarify', 'a start in the future');
  assert.equal(say(s, 20, { kind: 'extended', task: 'roast', minutes: -90 }).effect, 'clarify', 'ends before it starts');
  assert.equal(say(s, 20, { kind: 'delay', person: 'sam', minutes: 0 }).effect, 'clarify');
  assert.equal(say(s, 20, { kind: 'expected_at', person: 'sam', at: 5000 }).effect, 'clarify');
});
