// Engine tests with an explicit dinner clock. Pure functions, no Gateway.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DinnerState } from '../src/engine.ts';
import { commitStandingOrder, createDinner, deliver, dueActions, hostApprove, recordFacts, sweep, view } from '../src/engine.ts';
import { exampleSpec } from '../src/scenario.ts';
import type { DraftInput } from '../src/engine.ts';

const draft = (): DraftInput => {
  const s = exampleSpec();
  return { ...s, tasks: s.tasks.map(({ agreedStart, ...t }) => (t.id === 'table' ? { ...t, agreedStart } : t)) };
};

function setup(now = 10): DinnerState {
  const { state, draft: d } = createDinner('eve', draft(), now, { mode: 'manual', now });
  assert.deepEqual(d.questions, []);
  assert.ok(state);
  const p = state.proposals.at(-1)!;
  assert.equal(p.kind, 'setup');
  hostApprove(state, { proposalId: p.id, optionId: 'setup', factsRevision: state.factsRevision, consentId: 'c-setup' }, now);
  return state;
}

const at = (s: DinnerState, task: string) => s.plan!.placements[task];
const deliverAll = (s: DinnerState, now: number) => {
  const unknown = sweep(s, now);
  const acts = dueActions(s, now, unknown);
  for (const a of acts) deliver(s, { actionId: a.actionId, planRevision: a.planRevision }, now);
  return acts;
};

test('initial plan matches the decision document', () => {
  const s = setup();
  assert.deepEqual(at(s, 'tart'), [25, 45]);
  assert.deepEqual(at(s, 'rolls'), [45, 60]);
  assert.deepEqual(at(s, 'sauce'), [46, 56]);
  assert.equal(s.plan!.courses.main, 60);
  const acts = deliverAll(s, 10);
  assert.deepEqual(acts.filter((a) => a.kind === 'card_update').map((a) => a.recipient).sort(), ['alex', 'bea', 'host', 'lee']);
});

test('Jo late changes nothing; Sam late reorders under standing orders and updates only Alex and Bea', () => {
  const s = setup();
  deliverAll(s, 10);
  const jo = recordFacts(s, { facts: [{ kind: 'delay', person: 'jo', minutes: 20, quote: "Jo: I'm 20 minutes late" }], eventKey: 'm-jo' }, 15);
  assert.equal(jo.effect, 'none');
  assert.equal(dueActions(s, 15).length, 0);

  const sam = recordFacts(s, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'm-sam' }, 16);
  assert.equal(sam.effect, 'standing-order');
  const dup = recordFacts(s, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'm-sam' }, 16);
  assert.equal(dup.duplicate, true);
  assert.equal(s.spec.people.find((p) => p.id === 'sam')!.availableFrom, 40, 'duplicate event not applied twice');
  commitStandingOrder(s, { proposalId: sam.proposal!.id, optionId: 'auto', factsRevision: s.factsRevision }, 16);
  assert.deepEqual(at(s, 'rolls'), [25, 40]);
  assert.deepEqual(at(s, 'tart'), [40, 60]);
  assert.deepEqual(at(s, 'sauce'), [46, 56]);
  const updates = dueActions(s, 16).filter((a) => a.kind === 'card_update').map((a) => a.recipient).sort();
  assert.deepEqual(updates, ['alex', 'bea']);
});

function lateEvening(): DinnerState {
  const s = setup();
  deliverAll(s, 10);
  const sam = recordFacts(s, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'm-sam' }, 16);
  commitStandingOrder(s, { proposalId: sam.proposal!.id, optionId: 'auto', factsRevision: s.factsRevision }, 16);
  deliverAll(s, 16);
  return s;
}

test('wake at 19:25 cues Bea; a stale cue for the old plan is refused', () => {
  const s = lateEvening();
  const acts = dueActions(s, 25);
  const cue = acts.find((a) => a.kind === 'cue')!;
  assert.equal(cue.recipient, 'bea');
  assert.match(cue.lines[0]!, /rolls/);
  assert.throws(() => deliver(s, { actionId: 'cue:alex:tart:1:25', planRevision: 1 }, 25), /stale_revision|revision/);
  assert.throws(() => deliver(s, { actionId: 'cue:alex:tart:2:25', planRevision: 2 }, 25), /not due/);
  deliver(s, { actionId: cue.actionId, planRevision: cue.planRevision }, 25);
  assert.throws(() => deliver(s, { actionId: cue.actionId, planRevision: cue.planRevision }, 25), /already delivered/);
});

test('unknown roll status is asked, not deduced', () => {
  const s = lateEvening();
  const asks = dueActions(s, 27).filter((a) => a.kind === 'question');
  assert.deepEqual(asks.map((a) => a.recipient), ['bea']);
});

function extended(): DinnerState {
  const s = lateEvening();
  recordFacts(s, { facts: [{ kind: 'started', task: 'rolls', at: 25 }], eventKey: 'm-rolls-in' }, 25);
  const r = recordFacts(s, { facts: [{ kind: 'extended', task: 'rolls', minutes: 10, reportedBy: 'Bea' }], eventKey: 'm-rolls-10' }, 32);
  assert.equal(r.effect, 'host-choice');
  return s;
}

test('rolls +10: fact saved, host gets A and B, B expires after 19:40', () => {
  const s = extended();
  assert.deepEqual(s.spec.tasks.find((t) => t.id === 'rolls')!.locked, [25, 50], 'extension recorded before approval');
  const p = s.proposals.at(-1)!;
  const a = p.options.find((o) => o.id === 'A')!;
  const b = p.options.find((o) => o.id === 'B')!;
  assert.deepEqual(a.courses, { main: 70, dessert: 70 });
  assert.deepEqual(a.placements.sauce, [55, 65]);
  assert.deepEqual(b.courses, { main: 60, dessert: 70 });
  assert.deepEqual(b.placements.sauce, [40, 50]);
  assert.equal(b.expiresAt, 40);
  assert.deepEqual(b.binding.map((x) => [x.task, x.person, x.startBy]), [['sauce', 'bea', 40]]);
  assert.deepEqual(p.suspendedTasks.sort(), ['sauce', 'tart']);
  assert.throws(() => commitStandingOrder(s, { proposalId: p.id, optionId: 'A', factsRevision: s.factsRevision }, 33), /host/);
});

test('approve B at 19:34', () => {
  const s = extended();
  const p = s.proposals.at(-1)!;
  hostApprove(s, { proposalId: p.id, optionId: 'B', factsRevision: s.factsRevision, consentId: 'c1' }, 34);
  assert.deepEqual(at(s, 'sauce'), [40, 50]);
  assert.deepEqual(s.plan!.courses, { main: 60, dessert: 70 });
  assert.throws(() => hostApprove(s, { proposalId: p.id, optionId: 'B', factsRevision: s.factsRevision, consentId: 'c1' }, 34), /already used/);
});

test('consent is bound to the revision and refused after new facts', () => {
  const s = extended();
  const p = s.proposals.at(-1)!;
  const seen = s.factsRevision;
  recordFacts(s, { facts: [{ kind: 'arrived', person: 'lee', at: 33 }], eventKey: 'm-lee' }, 33);
  assert.throws(() => hostApprove(s, { proposalId: p.id, optionId: 'A', factsRevision: seen, consentId: 'c2' }, 34), /superseded|stale|changed/);
});

test('at 19:41 unknown sauce is asked; once confirmed not started, B is withdrawn and A approved', () => {
  const s = extended();
  const p = s.proposals.at(-1)!;
  assert.deepEqual(sweep(s, 41), ['sauce']);
  assert.throws(() => hostApprove(s, { proposalId: p.id, optionId: 'B', factsRevision: s.factsRevision, consentId: 'c3' }, 41), /Confirm/);
  const ask = dueActions(s, 41, ['sauce']).find((a) => a.kind === 'question')!;
  assert.equal(ask.recipient, 'bea');
  const r = recordFacts(s, { facts: [{ kind: 'not_started', task: 'sauce', reportedBy: 'Bea' }], eventKey: 'm-sauce-no' }, 41);
  assert.equal(r.effect, 'host-choice');
  const p2 = r.proposal!;
  assert.equal(p2.options.find((o) => o.id === 'B')!.status, 'withdrawn');
  assert.match(p2.options.find((o) => o.id === 'B')!.note!, /19:40/);
  hostApprove(s, { proposalId: p2.id, optionId: 'A', factsRevision: s.factsRevision, consentId: 'c4' }, 42);
  assert.deepEqual(at(s, 'tart'), [50, 70]);
  assert.deepEqual(at(s, 'sauce'), [55, 65]);
  const updates = dueActions(s, 42).filter((a) => a.kind === 'card_update').map((a) => a.recipient).sort();
  assert.deepEqual(updates, ['alex', 'bea', 'host']);
});

test('sauce reported started at 19:40 keeps B and rules out A', () => {
  const s = extended();
  const r = recordFacts(s, { facts: [{ kind: 'started', task: 'sauce', at: 40 }], eventKey: 'm-sauce-yes' }, 41);
  const p2 = r.proposal!;
  assert.equal(p2.options.find((o) => o.id === 'B')!.status, 'open');
  assert.equal(p2.options.find((o) => o.id === 'A')!.status, 'withdrawn');
});

test('custody already transferred: tart in the kitchen keeps the original order', () => {
  const s = setup();
  const r = recordFacts(s, { facts: [{ kind: 'custody', item: 'tart', holder: null, at: 12 }, { kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'm-drop' }, 12);
  assert.equal(r.effect, 'none');
  assert.deepEqual(at(s, 'tart'), [25, 45]);
});

test('changing who brings the tart: the decision follows the item', () => {
  const s = setup();
  recordFacts(s, { facts: [{ kind: 'custody', item: 'tart', holder: 'jo' }], eventKey: 'm-jo-brings' }, 12);
  const r = recordFacts(s, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'm-sam' }, 16);
  assert.equal(r.effect, 'none', 'Sam is late but no longer holds the tart');
  const r2 = recordFacts(s, { facts: [{ kind: 'delay', person: 'jo', minutes: 20 }], eventKey: 'm-jo' }, 17);
  assert.equal(r2.effect, 'standing-order');
});

test('model-authored authority fields are dropped and clarifications requested', () => {
  const s = setup();
  const r = recordFacts(s, { facts: [{ kind: 'delay', person: 'sam', minutes: 20, approved: true, role: 'host' } as never], eventKey: 'm-x' }, 16);
  assert.deepEqual(r.ignoredFields.sort(), ['[0].approved', '[0].role']);
  const q = recordFacts(s, { facts: [{ kind: 'delay', person: 'nobody', minutes: 5 }], eventKey: 'm-y' }, 16);
  assert.equal(q.effect, 'clarify');
  const c = recordFacts(s, { facts: [{ kind: 'started', task: 'sauce', at: 30 }, { kind: 'not_started', task: 'sauce', at: 30 }], eventKey: 'm-z' }, 31);
  assert.equal(c.effect, 'clarify');
  assert.equal(c.recorded, 0);
});

test('draft with missing data asks instead of guessing', () => {
  const d = draft();
  delete (d.tasks![1] as { duration?: number }).duration;
  d.tasks![2]!.assignee = 'nobody';
  const { state, draft: res } = createDinner('eve2', d, 0, { mode: 'manual', now: 0 });
  assert.equal(state, null);
  assert.ok(res.questions.some((q) => /How long/.test(q)));
  assert.ok(res.questions.some((q) => /Who handles/.test(q)));
});

test('view exposes open decision with expiry and requirements', () => {
  const s = extended();
  const v = view(s, 34);
  assert.equal(v.openProposal!.options.find((o) => o.id === 'B')!.expiresAfter, '19:40');
  assert.match(v.openProposal!.options.find((o) => o.id === 'B')!.requires[0]!, /Bea starts "Make the sauce" by 19:40/);
});
