// Dashboard projection tests. The same evening runs on the example data and on
// a copy where every id, name and label is different, so nothing on the page
// can depend on "Sam", "tart", "A/B" or 19:41. Controlled clock, no Gateway.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DinnerState, FactInput } from '../src/engine.ts';
import { commitStandingOrder, createDinner, deliver, dueActions, hostApprove, recordFacts, sweep } from '../src/engine.ts';
import type { DinnerSpec } from '../src/model.ts';
import type { DashboardView } from '../src/projection.ts';
import { project } from '../src/projection.ts';
import { present } from '../src/present.ts';
import { exampleSpec } from '../src/scenario.ts';

const SIM = { kind: 'simulation' as const, recorded: false };

/** The example with every identifier and visible name replaced. */
function renamed(): { spec: DinnerSpec; id: (x: string) => string } {
  const ids: Record<string, string> = {
    alex: 'mira', bea: 'tomas', sam: 'rui', jo: 'ines', lee: 'kofi',
    tart: 'pie', rolls: 'buns', sauce: 'gravy', table: 'lay', roast: 'goose', oven: 'range', main: 'supper', dessert: 'sweet',
  };
  const names: Record<string, string> = { Alex: 'Mira', Bea: 'Tomas', Sam: 'Rui', Jo: 'Ines', Lee: 'Kofi' };
  let text = JSON.stringify(exampleSpec());
  text = text.replace(/"(alex|bea|sam|jo|lee|tart|rolls|sauce|table|roast|oven|main|dessert)"/g, (_, k: string) => `"${ids[k]}"`);
  text = text.replace(/\b(Alex|Bea|Sam|Jo|Lee)\b/g, (_, k: string) => names[k]!);
  const spec = JSON.parse(text) as DinnerSpec;
  const label: Record<string, string> = { pie: 'Bake the plum pie', buns: 'Warm the buns', gravy: 'Stir the gravy', lay: 'Lay the table', goose: 'Goose' };
  for (const t of spec.tasks) t.label = label[t.id] ?? t.label;
  spec.items[0]!.label = "Rui's plum pie";
  spec.courses.find((c) => c.id === 'supper')!.label = 'Supper';
  spec.courses.find((c) => c.id === 'sweet')!.label = 'Pie';
  spec.title = 'Winter supper';
  return { spec, id: (x) => ids[x] ?? x };
}

interface Run { frames: Record<string, DashboardView>; state: DinnerState }

function evening(spec: DinnerSpec, id: (x: string) => string, choose: 'A' | 'B' = 'A'): Run {
  const frames: Record<string, DashboardView> = {};
  const { state } = createDinner('eve', spec, 10, { mode: 'manual', now: 10 });
  const s = state!;
  let n = 0;
  const open = () => s.proposals.find((p) => p.status === 'open')!;
  const at = (m: number) => { s.clock = { mode: 'manual', now: m }; };
  const wake = (m: number) => { for (const a of dueActions(s, m, sweep(s, m))) deliver(s, a, m); };
  const say = (m: number, ...facts: FactInput[]) => recordFacts(s, { facts, eventKey: `evt-${n++}` }, m);
  const snap = (name: string, m: number) => { frames[name] = project(s, m, SIM); };
  snap('proposed', 10);
  hostApprove(s, { proposalId: open().id, optionId: 'setup', factsRevision: s.factsRevision, consentId: 'c1' }, 10);
  wake(10); snap('initial', 10);
  at(15); say(15, { kind: 'delay', person: id('jo'), minutes: 20 }); wake(15); snap('jo', 15);
  at(16); const r = say(16, { kind: 'delay', person: id('sam'), minutes: 20 });
  assert.equal(r.effect, 'standing-order');
  commitStandingOrder(s, { proposalId: open().id, optionId: 'auto', factsRevision: s.factsRevision }, 16);
  wake(16); snap('sam', 16);
  at(25); wake(25); say(25, { kind: 'started', task: id('rolls'), at: 25 });
  at(30); wake(30);
  at(32); say(32, { kind: 'extended', task: id('rolls'), minutes: 10 }); wake(32); snap('choice', 32);
  if (choose === 'B') {
    at(34); hostApprove(s, { proposalId: open().id, optionId: 'B', factsRevision: s.factsRevision, consentId: 'cB' }, 34);
    wake(34); snap('final', 34);
    return { frames, state: s };
  }
  at(41); wake(41); snap('deadline', 41);
  say(41, { kind: 'not_started', task: id('sauce') }); wake(41); snap('withdrawn', 41);
  hostApprove(s, { proposalId: open().id, optionId: 'A', factsRevision: s.factsRevision, consentId: 'cA' }, 41);
  snap('chosen', 41);
  at(42); wake(42); snap('final', 42);
  return { frames, state: s };
}

const example = () => evening(exampleSpec(), (x) => x);
const other = () => { const r = renamed(); return evening(r.spec, r.id); };

test('the read-only projection carries no event keys, consent ids or file paths', () => {
  const { frames } = example();
  for (const [name, v] of Object.entries(frames)) {
    const text = JSON.stringify(v);
    assert.ok(!/evt-\d/.test(text), `${name}: event key leaked`);
    assert.ok(!/"c(1|A|B)"/.test(text) && !text.includes('consentId'), `${name}: consent id leaked`);
    assert.ok(!/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(text), `${name}: path leaked`);
    assert.ok(!('host' in v), `${name}: host extras in the read-only view`);
  }
});

test('the page follows the data, not the example names', () => {
  for (const run of [example(), other()]) {
    const f = run.frames;
    const spec = run.state.spec;
    const holder = spec.people.find((p) => p.id === spec.items[0]!.holder)!.name;
    // Late guest with the item: reorder in one sentence, from the data.
    assert.match(f.sam!.headline, new RegExp(`^${holder} is 20 minutes late with the .+\\. .+ first to keep .+ at 20:00\\.$`));
    assert.match(f.jo!.headline, /is 20 minutes late\. No kitchen changes\.$/);
    // Alex and Bea (whatever they are called) see before/after; Lee is unchanged.
    const people = f.sam!.people;
    assert.equal(people.length, 3);
    const updated = people.filter((p) => p.change === 'plan-update' && !p.unchangedSince).map((p) => p.id).sort();
    const cooksOfOven = [...new Set(spec.tasks.filter((t) => t.resources.length && !(t.locked && t.locked[0] < 0)).map((t) => t.assignee!))].sort();
    assert.deepEqual(updated, cooksOfOven);
    assert.ok(people.some((p) => p.unchangedSince === '19:10'));
    assert.ok(people.flatMap((p) => p.lines).some((l) => l.before !== undefined));
    // The choice: two options, then one needs an answer, then it is withdrawn.
    assert.deepEqual(f.choice!.decision!.options.map((o) => o.state), ['open', 'open']);
    assert.equal(f.choice!.serve.big, '20:00 or 20:10');
    assert.deepEqual(f.deadline!.decision!.options.map((o) => o.state), ['open', 'needs-answer']);
    assert.ok(f.deadline!.chips.some((c) => c.kind === 'awaiting'));
    assert.deepEqual(f.withdrawn!.decision!.options.map((o) => o.state), ['open', 'withdrawn']);
    assert.equal(f.withdrawn!.planRevision, 2, 'nothing applied before the host chooses');
    assert.match(f.chosen!.headline, /^The host chose A: everything at 20:10\./);
    assert.equal(f.final!.serve.big, '20:10');
  }
});

test('a started task keeps its start; the preview row never changes the plan row', () => {
  const { frames } = example();
  const rolls = (v: DashboardView) => v.timeline!.bars.find((b) => b.task === 'rolls')!;
  assert.equal(rolls(frames.sam!).start, 25);
  assert.equal(rolls(frames.choice!).start, 25);
  assert.equal(rolls(frames.choice!).end, 50);
  assert.equal(rolls(frames.choice!).state, 'started');
  const tart = frames.choice!.timeline!.bars.find((b) => b.task === 'tart')!;
  assert.equal(tart.state, 'held');
  assert.deepEqual([tart.start, tart.end], [40, 60], 'confirmed times stay until the host chooses');
  const a = frames.choice!.timeline!.previews.find((p) => p.optionId === 'A')!;
  assert.deepEqual(a.bars.find((b) => b.task === 'tart')!.start, 50);
});

test('the time axis never jumps during the evening', () => {
  const { frames } = example();
  const axes = new Set(Object.values(frames).map((v) => `${v.timeline!.axis.start}-${v.timeline!.axis.end}`));
  assert.equal(axes.size, 1, [...axes].join(' '));
});

test('before positions of the swapped trays and the oven changeover come from data', () => {
  const { frames } = example();
  const before = frames.sam!.timeline!.before!;
  assert.deepEqual(before.bars.map((b) => [b.task, b.start]).sort(), [['rolls', 45], ['tart', 25]]);
  assert.deepEqual(frames.sam!.timeline!.changeovers.map((c) => [c.start, c.end, c.label]), [[20, 25, '200 °C → 180 °C']]);
});

test('option B path: the host can pick it before its deadline', () => {
  const r = renamed();
  const run = evening(r.spec, r.id, 'B');
  assert.equal(run.frames.final!.serve.big, '20:00');
  assert.deepEqual(run.frames.final!.serve.others, [{ label: 'Pie', time: '20:10' }]);
});

test('scene script only names the fixture it drives', () => {
  const script = JSON.parse(readFileSync(new URL('../data/demo-scenes.json', import.meta.url), 'utf8')) as { scenes: Array<{ steps: Array<{ facts?: FactInput[] }> }> };
  const spec = exampleSpec();
  for (const f of script.scenes.flatMap((s) => s.steps.flatMap((x) => x.facts ?? []))) {
    if (f.person) assert.ok(spec.people.some((p) => p.id === f.person));
    if (f.task) assert.ok(spec.tasks.some((t) => t.id === f.task));
  }
});

test('the presentation layer follows the data too: short sentences, no fixed names', () => {
  for (const run of [example(), other()]) {
    const f = run.frames;
    const spec = run.state.spec;
    const holder = spec.people.find((p) => p.id === spec.items[0]!.holder)!.name;
    const late = spec.people.find((p) => p.id !== spec.items[0]!.holder && f.jo!.proof.facts.some((x) => x.text.startsWith(p.name)))!.name;
    const d = (name: string) => present(f[name]!).display;
    assert.equal(d('jo').event, `${late} is 20 minutes late.`);
    assert.equal(d('jo').effect, 'Nothing in the kitchen changes.');
    assert.equal(d('sam').event, `${holder} is 20 minutes late.`);
    assert.match(d('sam').effect!, /^The .+ (go|goes) first, so .+ at 20:00\.$/);
    assert.match(d('sam').cards!, /^New cards for \w+ and \w+\.$/);
    // The choice is one event and one question; times stay in the options.
    assert.match(d('choice').event, /^The .+ needs? 10 more minutes\.$/);
    assert.match(d('choice').ask!, /^Move .+, or serve the .+ later\?$/);
    assert.ok(!/\d\d:\d\d/.test(d('choice').ask!));
    assert.equal(d('choice').serve.status, 'choice');
    assert.match(d('deadline').event, /^Has the .+ started\? It had to start by 19:40\.$/);
    assert.equal(d('deadline').options.find((o) => o.id === 'B')!.status, `Waiting for ${d('deadline').options.find((o) => o.id === 'B')!.waitingFor}`);
    assert.match(d('withdrawn').event, /did not start by 19:40, so option B is off\.$/);
    assert.equal(d('withdrawn').ask, 'Move everything to 20:10?');
    assert.equal(d('withdrawn').serve.status, 'proposed', '20:10 is still a proposal');
    assert.equal(d('final').serve.status, 'confirmed');
    assert.match(d('final').serve.note!, /^Confirmed by the host at 19:4\d\.$/);
    // Display names come from the labels; full labels stay available.
    const bars = present(f.choice!).timeline!.bars;
    assert.ok(bars.every((b) => b.short && b.short.length <= b.label.length));
    // A simulation never claims OpenClaw calls or blocks.
    assert.equal(d('final').openclaw.source, 'none');
    assert.equal(d('final').openclaw.blocked, 0);
    // The renamed copy never shows a name from the example.
    if (holder !== 'Sam') for (const name of Object.keys(f)) { const t = JSON.stringify(present(f[name]!).display); assert.ok(!/\b(Sam|Alex|Bea|tart|rolls)\b/.test(t), `${name}: ${t.match(/.{40}(Sam|Alex|Bea|tart|rolls).{20}/)?.[0]}`); }
  }
});
