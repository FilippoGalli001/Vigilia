// The Telegram evening of the brief, offline. Reports arrive as Telegram turns
// (fake turn contexts, one per topic) through the same gate the plugin applies;
// wakes are local tool calls with no turn context; the host's choice is a
// direct call standing in for the click on the host console. The relay uses
// the in-memory transport: no network, no Gateway, no credentials.
//
// Target: 7 relay messages in total, 2 + 2 + 1 + 2, none in Lee's topic.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Action, DinnerState } from '../src/engine.ts';
import { hostApprove } from '../src/engine.ts';
import type { InboundConfig, TurnContext } from '../src/inbound.ts';
import { gateToolCall } from '../src/inbound.ts';
import type { RelayConfig, SendRequest, SendResult } from '../src/relay.ts';
import { memoryTransport, readLedger, Relay } from '../src/relay.ts';
import { exampleSpec } from '../src/scenario.ts';
import { DinnerStore } from '../src/store.ts';
import type { ToolEnv, ToolOutcome } from '../src/tools.ts';
import { commitChange, deliverCue, listDue, previewChange, readDinner } from '../src/tools.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const CHAT = '-1001234567890';
const SENDER = '123456789';
const DINNER = 'eve-tg2';
const TOPICS = { alex: '11', bea: '12', lee: '13' };
const BOUND: InboundConfig = { dinnerId: DINNER, channel: 'telegram', chatId: CHAT, senderId: SENDER };
const GENERAL = 1;
const turn = (topic: number, sender = SENDER): TurnContext => ({
  sessionKey: `agent:vigilia:telegram:group:${CHAT}:topic:${topic}`, messageChannel: 'telegram', requesterSenderId: sender,
});

const TOOLS: Record<string, (env: ToolEnv, p: never) => Promise<ToolOutcome>> = {
  read_dinner: readDinner as never, preview_change: previewChange as never, commit_change: commitChange as never,
  due_actions: listDue as never, deliver_cue: deliverCue as never,
};

async function setup(opts: { maxSends?: number; answer?: (r: SendRequest, n: number) => SendResult | Promise<SendResult> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vigilia-tg-')); dirs.push(root);
  const store = new DinnerStore(root);
  const env: ToolEnv = { store, defaultClock: () => ({ mode: 'manual', now: 10 }) };
  const cfg: RelayConfig = { dinnerId: DINNER, channel: 'telegram', chatId: CHAT, topics: TOPICS, dryRun: false, timeoutMs: 60_000, ...(opts.maxSends ? { maxSends: opts.maxSends } : {}) };
  const { transport, sent } = memoryTransport(opts.answer);
  let relay = new Relay(store, cfg, transport);
  // The plugin's wiring: gate, tool, then the relay after a delivered card.
  const tool = async (name: string, params: Record<string, unknown>, ctx?: TurnContext): Promise<ToolOutcome> => {
    const g = gateToolCall(BOUND, name, params, ctx);
    if (!g.allow) return { ok: false, text: `Refused: ${g.reason}`, data: null };
    const out = await TOOLS[name]!(env, g.params as never);
    if (name === 'deliver_cue' && out.ok) await (await relay.afterDelivery(String(g.params.dinnerId ?? 'christmas-eve'), String(g.params.actionId))).done;
    return out;
  };
  /** What the agent does with one message: record, commit a standing order, deliver what is due. */
  const report = async (ctx: TurnContext, facts: unknown[], eventKey: string) => {
    const out = await tool('preview_change', { facts, eventKey }, ctx);
    assert.ok(out.ok, out.text);
    const d = out.data as { effect?: string; proposal?: { id: string }; duplicate?: boolean };
    if (d.effect === 'standing-order' && d.proposal) {
      const c = await tool('commit_change', { proposalId: d.proposal.id, optionId: 'auto', factsRevision: store.read(DINNER)!.factsRevision }, ctx);
      assert.ok(c.ok, c.text);
    }
    const acts = await deliverDue(ctx);
    return { ...d, acts };
  };
  const deliverDue = async (ctx?: TurnContext) => {
    const due = await tool('due_actions', ctx ? {} : { dinnerId: DINNER }, ctx);
    const acts = (due.data as { actions: Action[] }).actions;
    for (const a of acts) assert.ok((await tool('deliver_cue', { ...(ctx ? {} : { dinnerId: DINNER }), actionId: a.actionId, planRevision: a.planRevision }, ctx)).ok);
    return acts;
  };
  const clock = (m: number) => store.update(DINNER, (s) => { s.clock = { mode: 'manual', now: m }; s.version += 1; });
  const host = (optionId: string) => store.update(DINNER, (s, now) => {
    const p = s.proposals.find((x) => x.status === 'open')!;
    return hostApprove(s, { proposalId: p.id, optionId, factsRevision: s.factsRevision, consentId: `console-${optionId}` }, now);
  });
  const state = (): DinnerState => store.read(DINNER)!;
  const topicOf = (r: SendRequest) => Object.entries(TOPICS).find(([, t]) => t === r.topic)![0];
  const by = () => { const o: Record<string, number> = {}; for (const s of sent) o[topicOf(s)] = (o[topicOf(s)] ?? 0) + 1; return o; };
  await store.create(DINNER, exampleSpec(), { mode: 'manual', now: 10 });
  return { store, env, root, cfg, sent, topicOf, tool, report, deliverDue, clock, host, state, by, restart: () => { relay = new Relay(new DinnerStore(root), cfg, memoryTransport().transport); return relay; }, relay: () => relay };
}

const late = (person: string, name: string) => [{ kind: 'delay', person, minutes: 20, quote: "I'm 20 minutes late.", reportedBy: name }];

test('the evening: 7 messages, 2 + 2 + 1 + 2, nothing for Lee, nothing after the host choice', async () => {
  const e = await setup({ maxSends: 7 });
  // 19:10 the host confirms on the console (harness click); a wake delivers the first cards.
  await e.host('setup');
  const first = await e.deliverDue();
  assert.equal(first.filter((a) => a.kind === 'card_update').length, 4, '4 local cards');
  assert.equal(e.sent.length, 0, '0 Telegram');

  await e.clock(15);
  const jo = await e.report(turn(GENERAL), late('jo', 'Jo'), 'tg-101');
  assert.equal(jo.effect, 'none');
  assert.equal(e.sent.length, 0, 'Jo: plan unchanged');

  await e.clock(16);
  const sam = await e.report(turn(GENERAL), late('sam', 'Sam'), 'tg-102');
  assert.equal(sam.effect, 'standing-order');
  assert.equal(e.state().plan!.courses.main, 60, 'dinner stays at 20:00');
  assert.deepEqual(e.by(), { alex: 1, bea: 1 });
  assert.deepEqual(e.sent.map((s) => s.text), [
    'Alex, bake the tart at 19:40 instead of 19:25. Dinner stays at 20:00.',
    'Bea, bake the rolls at 19:25 instead of 19:45. Dinner stays at 20:00.',
  ]);

  await e.clock(20);
  const roast = await e.report(turn(Number(TOPICS.alex)), [{ kind: 'done', task: 'roast', quote: 'The roast is out of the oven.', reportedBy: 'Alex' }], 'tg-103');
  assert.equal(roast.effect, 'none');
  const tasks = Object.fromEntries(e.state().spec.tasks.map((t) => [t.id, t.status]));
  assert.equal(tasks.roast, 'done');
  assert.equal(tasks.rolls, 'planned', 'no implicit completion');
  assert.equal(e.sent.length, 2);

  await e.clock(25);
  const wake25 = await e.deliverDue();
  assert.deepEqual(wake25.map((a) => [a.kind, a.recipient]), [['cue', 'bea']], 'local reminder to Bea');
  await e.report(turn(Number(TOPICS.bea)), [{ kind: 'started', task: 'rolls', quote: 'The rolls are in the oven.', reportedBy: 'Bea' }], 'tg-104');
  assert.equal(e.state().spec.tasks.find((t) => t.id === 'rolls')!.status, 'started');
  await e.clock(30);
  const wake30 = await e.deliverDue();
  assert.deepEqual(wake30.map((a) => [a.kind, a.recipient]), [['cue', 'lee']], 'local reminder to Lee');
  assert.equal(e.sent.length, 2, 'reminders stay local');

  await e.clock(32);
  const ext = await e.report(turn(Number(TOPICS.bea)), [{ kind: 'extended', task: 'rolls', minutes: 10, quote: 'The rolls need 10 more minutes.', reportedBy: 'Bea' }], 'tg-105');
  assert.equal(ext.effect, 'host-choice');
  assert.ok(!ext.acts.some((a) => a.kind === 'cue'), 'no start instruction');
  assert.deepEqual(e.sent.slice(2).map((s) => [e.topicOf(s), s.text]), [
    ['alex', 'Alex, don\'t start "Bake the tart" yet: it\'s on hold until the host decides.'],
    ['bea', 'Bea, don\'t start "Make the sauce" yet: it\'s on hold until the host decides.'],
  ]);

  // 19:41 a native wake asks Bea about the sauce, in her topic.
  await e.clock(41);
  const wake41 = await e.deliverDue();
  assert.deepEqual(wake41.map((a) => [a.kind, a.recipient]), [['question', 'bea']]);
  assert.equal(e.sent.length, 5);
  assert.equal(e.sent[4]!.text, 'Bea, has "Make the sauce" started? Reply here: "started" or "not started".');
  assert.equal(e.topicOf(e.sent[4]!), 'bea');

  const reply = await e.report(turn(Number(TOPICS.bea)), [{ kind: 'not_started', task: 'sauce', quote: "I haven't started the sauce yet.", reportedBy: 'Bea' }], 'tg-106');
  assert.equal(reply.effect, 'host-choice');
  const open = e.state().proposals.find((p) => p.status === 'open')!;
  assert.deepEqual(open.options.map((o) => [o.id, o.status]), [['A', 'open'], ['B', 'withdrawn']], 'B withdrawn, 20:10 still to approve');
  assert.equal(e.sent.length, 5, 'the answer sends nothing');

  // "Approve A" in the chat is not consent: nothing the agent can call commits it.
  const chatApproval = await e.tool('commit_change', { proposalId: open.id, optionId: 'A', factsRevision: e.state().factsRevision }, turn(Number(TOPICS.bea)));
  assert.equal(chatApproval.ok, false);
  assert.match(chatApproval.text, /host/i);
  assert.equal(e.state().planRevision, 2);

  // 19:41 the host chooses A on the console (harness click).
  await e.host('A');
  assert.equal(e.state().planRevision, 3);
  const finals = await e.deliverDue();
  assert.deepEqual(finals.filter((a) => a.kind === 'card_update').map((a) => a.recipient).sort(), ['alex', 'bea', 'host']);
  assert.deepEqual(e.sent.slice(5).map((s) => [e.topicOf(s), s.text]), [
    ['alex', 'Alex, the hold on "Bake the tart" is lifted: start it at 19:50. Dinner moves to 20:10.'],
    ['bea', 'Bea, the hold on "Make the sauce" is lifted: start it at 19:55. Dinner moves to 20:10.'],
  ]);
  assert.deepEqual(e.by(), { alex: 3, bea: 4 }, '7 in all, none for Lee');

  // An old reply: Bea's answer again, as a new message, after the choice.
  const old = await e.report(turn(Number(TOPICS.bea)), [{ kind: 'not_started', task: 'sauce', quote: "I haven't started the sauce yet.", reportedBy: 'Bea' }], 'tg-107');
  assert.equal(old.effect, 'none');
  assert.equal(e.sent.length, 7);

  // A repeated click, three final wakes, a restart that asks again for every delivery: nothing more.
  await assert.rejects(e.host('A'));
  for (const m of [42, 43, 44]) { await e.clock(m); assert.equal((await e.deliverDue()).filter((a) => a.kind !== 'cue').length, 0); }
  assert.equal(e.sent.length, 7);
  const fresh = e.restart();
  for (const d of e.state().deliveries) assert.notEqual((await fresh.afterDelivery(DINNER, d.actionId)).claim.status, 'claimed');
  assert.equal(e.sent.length, 7);
  const ledger = Object.values(readLedger(e.store.dir(DINNER)).entries);
  assert.equal(ledger.length, 7);
  assert.ok(ledger.every((x) => x.status === 'accepted' && x.mode === 'send'));
});

test('a repeated message, a stranger, another dinner and drafting change nothing and send nothing', async () => {
  const e = await setup();
  await e.host('setup'); await e.deliverDue();
  await e.clock(16);
  await e.report(turn(GENERAL), late('sam', 'Sam'), 'tg-102');
  assert.equal(e.sent.length, 2);
  const v = e.state().version;
  // The same Telegram message again.
  const again = await e.report(turn(GENERAL), late('sam', 'Sam'), 'tg-102');
  assert.equal(again.duplicate, true);
  // A stranger in the group and a call naming another dinner are refused before any tool runs.
  const stranger = await e.tool('preview_change', { facts: late('jo', 'Jo'), eventKey: 'tg-201' }, turn(GENERAL, '987654321'));
  assert.match(stranger.text, /sender is not allowed/);
  const other = await e.tool('preview_change', { dinnerId: 'eve-tg1', facts: late('jo', 'Jo'), eventKey: 'tg-202' }, turn(GENERAL));
  assert.match(other.text, /bound to one dinner/);
  const draft = await e.tool('draft_dinner', { draft: {} }, turn(GENERAL));
  assert.match(draft.text, /cannot create or replace/);
  assert.ok(e.state().version >= v);
  assert.equal(e.state().facts.filter((f) => f.person === 'jo').length, 0, 'nothing recorded for the refused calls');
  assert.equal(e.sent.length, 2);
});

test('an answer recorded before the question is relayed stops the question', async () => {
  const e = await setup();
  await e.host('setup'); await e.deliverDue();
  await e.clock(16); await e.report(turn(GENERAL), late('sam', 'Sam'), 'a');
  await e.clock(20); await e.report(turn(11), [{ kind: 'done', task: 'roast' }], 'b');
  await e.clock(25); await e.deliverDue(); await e.report(turn(12), [{ kind: 'started', task: 'rolls' }], 'c');
  await e.clock(32); await e.report(turn(12), [{ kind: 'extended', task: 'rolls', minutes: 10 }], 'd');
  assert.equal(e.sent.length, 4);
  await e.clock(41);
  const due = (await listDue(e.env, { dinnerId: DINNER })).data as { actions: Action[] };
  const q = due.actions.find((a) => a.kind === 'question')!;
  assert.ok((await deliverCue(e.env, { dinnerId: DINNER, actionId: q.actionId, planRevision: q.planRevision })).ok, 'local delivery first');
  await previewChange(e.env, { dinnerId: DINNER, facts: [{ kind: 'not_started', task: 'sauce' }], eventKey: 'early-answer' });
  const { claim } = await e.relay().afterDelivery(DINNER, q.actionId);
  assert.deepEqual(claim, { status: 'skipped', reason: 'question already answered' });
  assert.equal(e.sent.length, 4);
});

test('a reorder and a hold in the same revision become one message per cook, and the hold wins', async () => {
  const e = await setup();
  await e.host('setup'); await e.deliverDue();
  // Sam's reorder is committed but its cards are not delivered before the rolls need 10 more minutes.
  await e.clock(16);
  const pv = await previewChange(e.env, { dinnerId: DINNER, facts: late('sam', 'Sam') as never, eventKey: 'a' });
  const pid = (pv.data as { proposal: { id: string } }).proposal.id;
  await commitChange(e.env, { dinnerId: DINNER, proposalId: pid, optionId: 'auto', factsRevision: e.state().factsRevision });
  await e.clock(25);
  await previewChange(e.env, { dinnerId: DINNER, facts: [{ kind: 'started', task: 'rolls' }], eventKey: 'b' });
  await e.clock(32);
  await previewChange(e.env, { dinnerId: DINNER, facts: [{ kind: 'extended', task: 'rolls', minutes: 10 }], eventKey: 'c' });
  await e.deliverDue();
  assert.deepEqual(e.sent.map((s) => s.text), [
    'Alex, don\'t start "Bake the tart" yet: it\'s on hold until the host decides.',
    'Bea, don\'t start "Make the sauce" yet: it\'s on hold until the host decides.',
  ], 'no stale "bake at 19:40" next to the hold');
});

test('a move and a hold for the same cook in one card are both said', async () => {
  const e = await setup();
  await e.host('setup'); await e.deliverDue();
  await e.clock(16);
  const pv = await previewChange(e.env, { dinnerId: DINNER, facts: late('sam', 'Sam') as never, eventKey: 'a' });
  const pid = (pv.data as { proposal: { id: string } }).proposal.id;
  await commitChange(e.env, { dinnerId: DINNER, proposalId: pid, optionId: 'auto', factsRevision: e.state().factsRevision });
  // Bea's rolls moved to 19:25 under revision 2; before her card goes out, an
  // open decision puts her sauce on hold. Simulated directly in the state:
  // the relay compares card snapshots, whatever caused them.
  await e.store.update(DINNER, (s) => {
    const p = s.proposals.find((x) => x.status === 'committed' && x.kind === 'standing-order')!;
    s.proposals.push({ ...structuredClone(p), id: 'p-test-hold', kind: 'host-choice', status: 'open', suspendedTasks: ['sauce'], options: p.options.map((o) => ({ ...o, status: 'open' as const })) });
    s.version += 1;
  });
  const acts = await e.deliverDue();
  assert.ok(acts.some((a) => a.recipient === 'bea'));
  const bea = e.sent.find((s) => s.topic === TOPICS.bea)!;
  assert.equal(bea.text, 'Bea, bake the rolls at 19:25 instead of 19:45. Don\'t start "Make the sauce" yet: it\'s on hold until the host decides. Dinner stays at 20:00.');
});

test('the send limit holds across a restart, and a timeout is never retried', async () => {
  let n = 0;
  const e = await setup({ maxSends: 3, answer: () => (++n === 1 ? { status: 'uncertain', detail: 'no answer before the timeout' } : { status: 'accepted' }) });
  await e.host('setup'); await e.deliverDue();
  await e.clock(16); await e.report(turn(GENERAL), late('sam', 'Sam'), 'a');
  assert.equal(e.sent.length, 2);
  await e.clock(20); await e.report(turn(11), [{ kind: 'done', task: 'roast' }], 'b');
  await e.clock(25); await e.deliverDue(); await e.report(turn(12), [{ kind: 'started', task: 'rolls' }], 'c');
  // Restart before the extension: the limit is read from the ledger on disk.
  e.restart();
  await e.clock(32); await e.report(turn(12), [{ kind: 'extended', task: 'rolls', minutes: 10 }], 'd');
  const ledger = Object.values(readLedger(e.store.dir(DINNER)).entries);
  assert.equal(ledger.length, 3, 'exactly the limit was claimed');
  assert.deepEqual(ledger.map((x) => x.status).sort(), ['accepted', 'accepted', 'uncertain'], 'the timeout stays uncertain');
  // Every delivery asked again: the uncertain one is a duplicate, the rest are over the limit or skipped.
  const fresh = e.restart();
  for (const d of e.state().deliveries) assert.notEqual((await fresh.afterDelivery(DINNER, d.actionId)).claim.status, 'claimed');
  assert.equal(Object.values(readLedger(e.store.dir(DINNER)).entries).length, 3);
});
