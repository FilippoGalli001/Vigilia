// Outbound relay of reorder updates. In-memory transport only: no network, no
// Gateway, no OpenClaw CLI. The evening is the context check (two guests 20
// minutes late, only the one with the tart changes dinner), driven through the
// same tool functions the plugin registers.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Action, DinnerState } from '../src/engine.ts';
import { hostApprove } from '../src/engine.ts';
import type { DinnerSpec } from '../src/model.ts';
import type { Exit, RelayConfig, SendRequest, SendResult } from '../src/relay.ts';
import { classify, cliArgs, cliTransport, ledgerView, memoryTransport, readLedger, readRelayConfig, Relay, scrub } from '../src/relay.ts';
import { exampleSpec } from '../src/scenario.ts';
import { DinnerStore } from '../src/store.ts';
import type { ToolEnv } from '../src/tools.ts';
import { commitChange, deliverCue, listDue, previewChange } from '../src/tools.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const storage = () => { const d = mkdtempSync(join(tmpdir(), 'vigilia-relay-')); dirs.push(d); return new DinnerStore(d); };

const CHAT = '-1001234567890';
const config = (dinnerId: string, topics: Record<string, string>, extra: Partial<RelayConfig> = {}): RelayConfig =>
  ({ dinnerId, channel: 'telegram', chatId: CHAT, topics, dryRun: false, timeoutMs: 60_000, ...extra });

/** The context check's dinner: Luca, not Sam, brings the tart. Optional renames and reassignment. */
function contextSpec(opts: { ids?: Record<string, string>; names?: Record<string, string>; labels?: Record<string, string>; tartBy?: string; origin?: string } = {}): DinnerSpec {
  const spec = exampleSpec();
  const sam = spec.people.find((p) => p.id === 'sam')!;
  sam.id = 'luca'; sam.name = 'Luca';
  spec.items[0]!.holder = 'luca'; spec.items[0]!.label = "Luca's tart";
  if (opts.tartBy) {
    spec.tasks.find((t) => t.id === 'tart')!.assignee = opts.tartBy;
    spec.people.find((p) => p.id === opts.tartBy)!.availableFrom = 0;
  }
  for (const t of spec.tasks) if (opts.labels?.[t.id]) t.label = opts.labels[t.id]!;
  if (opts.origin) spec.origin = opts.origin;
  const ids = opts.ids ?? {};
  for (const p of spec.people) { if (opts.names?.[p.id]) p.name = opts.names[p.id]!; }
  if (Object.keys(ids).length) {
    const re = (id: string | null) => (id && ids[id]) ?? id;
    for (const p of spec.people) p.id = re(p.id)!;
    for (const i of spec.items) i.holder = re(i.holder);
    for (const t of spec.tasks) t.assignee = re(t.assignee);
  }
  return spec;
}

interface Evening {
  store: DinnerStore;
  env: ToolEnv;
  id: string;
  relay: Relay;
  sent: SendRequest[];
  /** Messages sent per recipient, from the transport's own log. */
  by: () => Record<string, number>;
  wake: () => Promise<Action[]>;
  clock: (m: number) => Promise<void>;
  late: (person: string, key: string) => Promise<unknown>;
  state: () => DinnerState;
}

async function evening(spec: DinnerSpec, topics: Record<string, string>, id = 'eve-relay', answer?: (r: SendRequest, n: number) => SendResult | Promise<SendResult>): Promise<Evening> {
  const store = storage();
  const env: ToolEnv = { store, defaultClock: () => ({ mode: 'manual', now: 10 }) };
  const { transport, sent } = memoryTransport(answer);
  const relay = new Relay(store, config(id, topics), transport);
  await store.create(id, spec, { mode: 'manual', now: 10 });
  const topicOwner = Object.fromEntries(Object.entries(topics).map(([p, t]) => [t, p]));
  const e: Evening = {
    store, env, id, relay, sent,
    by: () => { const out: Record<string, number> = {}; for (const s of sent) { const p = topicOwner[s.topic]!; out[p] = (out[p] ?? 0) + 1; } return out; },
    async wake() {
      const due = await listDue(env, { dinnerId: id });
      const acts = (due.data as { actions: Action[] }).actions;
      for (const a of acts) {
        const out = await deliverCue(env, { dinnerId: id, actionId: a.actionId, planRevision: a.planRevision });
        assert.ok(out.ok, out.text);
        const { done } = await relay.afterDelivery(id, a.actionId);
        await done;
      }
      return acts;
    },
    async clock(m) {
      await store.update(id, (s) => { s.clock = { mode: 'manual', now: m }; s.version += 1; });
    },
    async late(person, key) {
      const out = await previewChange(env, { dinnerId: id, facts: [{ kind: 'delay', person, minutes: 20, quote: "I'm 20 minutes late." }], eventKey: key });
      assert.ok(out.ok, out.text);
      const d = out.data as { effect: string; proposal?: { id: string }; duplicate?: boolean };
      if (d.effect === 'standing-order' && d.proposal) {
        const c = await commitChange(env, { dinnerId: id, proposalId: d.proposal.id, optionId: 'auto', factsRevision: store.read(id)!.factsRevision });
        assert.ok(c.ok, c.text);
      }
      return d;
    },
    state: () => store.read(id)!,
  };
  await store.update(id, (s, now) => {
    const p = s.proposals.find((x) => x.status === 'open')!;
    return hostApprove(s, { proposalId: p.id, optionId: 'setup', factsRevision: s.factsRevision, consentId: 'test-confirm' }, now);
  });
  return e;
}

const TOPICS = { alex: '11', bea: '12', lee: '13' };

// ------------------------------------------------ the sequence of the brief

test('context evening: 0 at 19:10, 0 for Jo, 1 for Alex and 1 for Bea after Luca, 0 for Lee, 0 on a second pass', async () => {
  const e = await evening(contextSpec(), TOPICS);
  const first = await e.wake();
  assert.equal(first.filter((a) => a.kind === 'card_update').length, 4, 'four first local cards');
  assert.equal(e.sent.length, 0, 'first instructions are not relayed');

  await e.clock(15);
  assert.equal((await e.late('jo', 'jo-1915') as { effect: string }).effect, 'none');
  await e.wake();
  assert.equal(e.sent.length, 0, 'Jo changes nothing');

  await e.clock(16);
  assert.equal((await e.late('luca', 'luca-1916') as { effect: string }).effect, 'standing-order');
  const acts = await e.wake();
  assert.deepEqual(acts.filter((a) => a.kind === 'card_update').map((a) => a.recipient).sort(), ['alex', 'bea'], 'local cards for Alex and Bea only');
  assert.deepEqual(e.by(), { alex: 1, bea: 1 });
  assert.equal(e.sent.find((s) => s.topic === '11')!.text, 'Alex, bake the tart at 19:40 instead of 19:25. Dinner stays at 20:00.');
  assert.equal(e.sent.find((s) => s.topic === '12')!.text, 'Bea, bake the rolls at 19:25 instead of 19:45. Dinner stays at 20:00.');
  for (const s of e.sent) assert.equal(s.chatId, CHAT);

  // Second check of the same events: same message again, another wake, the
  // relay asked again for every delivery so far. Nothing new.
  const again = await e.late('luca', 'luca-1916') as { duplicate?: boolean };
  assert.equal(again.duplicate, true);
  assert.equal((await e.wake()).length, 0);
  for (const d of e.state().deliveries) {
    const { claim, done } = await e.relay.afterDelivery(e.id, d.actionId);
    await done;
    assert.notEqual(claim.status, 'claimed');
  }
  assert.equal(e.sent.length, 2);
  const ledger = Object.values(readLedger(e.store.dir(e.id)).entries);
  assert.deepEqual(ledger.map((x) => [x.recipient, x.status, x.planRevision]).sort(), [['alex', 'accepted', 2], ['bea', 'accepted', 2]]);
});

test('renamed ids, names, labels and origin: same routing, words from the data', async () => {
  const spec = contextSpec({
    ids: { alex: 'p-ana', bea: 'p-ben', lee: 'p-cy', jo: 'p-dee', luca: 'p-eli' },
    names: { alex: 'Ana', bea: 'Ben', lee: 'Cy', jo: 'Dee', luca: 'Eli' },
    labels: { tart: 'Pie in the oven', rolls: 'Buns in the oven' },
    origin: '18:30',
  });
  const e = await evening(spec, { 'p-ana': '21', 'p-ben': '22', 'p-cy': '23' }, 'eve-renamed');
  await e.wake();
  await e.clock(15); await e.late('p-dee', 'a'); await e.wake();
  assert.equal(e.sent.length, 0);
  await e.clock(16); await e.late('p-eli', 'b'); await e.wake();
  assert.deepEqual(e.by(), { 'p-ana': 1, 'p-ben': 1 });
  assert.equal(e.sent.find((s) => s.topic === '21')!.text, 'Ana, pie in the oven at 19:10 instead of 18:55. Dinner stays at 19:30.');
  assert.equal(e.sent.find((s) => s.topic === '22')!.text, 'Ben, buns in the oven at 18:55 instead of 19:15. Dinner stays at 19:30.');
});

test('Lee as the cook of a moved task gets the message, so the zero for Lee means something', async () => {
  const e = await evening(contextSpec({ tartBy: 'lee' }), TOPICS, 'eve-lee');
  await e.wake();
  await e.clock(16); await e.late('luca', 'l'); await e.wake();
  assert.deepEqual(e.by(), { bea: 1, lee: 1 });
  assert.match(e.sent.find((s) => s.topic === '13')!.text, /^Lee, bake the tart at 19:40 instead of 19:25\. Dinner stays at 20:00\.$/);
});

// ------------------------------------------------ rechecks before the network

/** As in the full evening: the rolls go in at 19:25, then need 10 more minutes at 19:32. */
async function rollsInThenTenMore(e: Evening) {
  await e.clock(25);
  const inOven = await previewChange(e.env, { dinnerId: e.id, facts: [{ kind: 'started', task: 'rolls', at: 25 }], eventKey: 'rolls-in' });
  assert.ok(inOven.ok, inOven.text);
  await e.clock(32);
  const ext = await previewChange(e.env, { dinnerId: e.id, facts: [{ kind: 'extended', task: 'rolls', minutes: 10 }], eventKey: 'ext' });
  assert.equal((ext.data as { effect: string }).effect, 'host-choice');
}

test('a card from an earlier plan revision is not relayed', async () => {
  const e = await evening(contextSpec(), TOPICS, 'eve-stale', () => ({ status: 'accepted' }));
  const watch = memoryTransport();
  const later = new Relay(e.store, config(e.id, TOPICS), watch.transport);
  await e.wake();
  await e.clock(16); await e.late('luca', 'l');
  const due = (await listDue(e.env, { dinnerId: e.id })).data as { actions: Action[] };
  for (const a of due.actions) await deliverCue(e.env, { dinnerId: e.id, actionId: a.actionId, planRevision: a.planRevision });
  const alexCard = due.actions.find((a) => a.recipient === 'alex')!;
  // Luca's cards are delivered but not yet relayed when the rolls need 10
  // more minutes and the host approves A: plan revision 3.
  await rollsInThenTenMore(e);
  await e.store.update(e.id, (s, now) => {
    const p = s.proposals.find((x) => x.status === 'open')!;
    return hostApprove(s, { proposalId: p.id, optionId: 'A', factsRevision: s.factsRevision, consentId: 'a' }, now);
  });
  const { claim } = await later.afterDelivery(e.id, alexCard.actionId);
  assert.equal(claim.status, 'skipped');
  assert.match((claim as { reason: string }).reason, /reorder under standing orders|earlier plan revision/);
  assert.equal(watch.sent.length, 0);
});

test('a move is not announced once the task is on hold, even while that card is still the latest', async () => {
  const e = await evening(contextSpec(), TOPICS, 'eve-hold');
  await e.wake();
  await e.clock(16); await e.late('luca', 'l');
  const due = (await listDue(e.env, { dinnerId: e.id })).data as { actions: Action[] };
  for (const a of due.actions) await deliverCue(e.env, { dinnerId: e.id, actionId: a.actionId, planRevision: a.planRevision });
  await rollsInThenTenMore(e);
  assert.equal(e.state().planRevision, 2, 'host has not chosen yet');
  const { claim } = await e.relay.afterDelivery(e.id, due.actions.find((a) => a.recipient === 'alex')!.actionId);
  assert.deepEqual(claim, { status: 'skipped', reason: 'nothing to announce for this cook' });
  assert.equal(e.sent.length, 0);
});

// ------------------------------------------------ duplicates, restarts, outcomes

async function reorderedButNotRelayed(id: string) {
  const e = await evening(contextSpec(), TOPICS, id);
  await e.wake();
  await e.clock(16); await e.late('luca', 'l');
  const due = (await listDue(e.env, { dinnerId: e.id })).data as { actions: Action[] };
  for (const a of due.actions) await deliverCue(e.env, { dinnerId: e.id, actionId: a.actionId, planRevision: a.planRevision });
  return { e, alex: due.actions.find((a) => a.recipient === 'alex')!.actionId };
}

test('two concurrent calls and a second store instance on the same folder, in one process, send once', async () => {
  const { e, alex } = await reorderedButNotRelayed('eve-twice');
  const other = new DinnerStore(e.store.root);
  const t2 = memoryTransport();
  const r2 = new Relay(other, config(e.id, TOPICS), t2.transport);
  const [a, b, c] = await Promise.all([e.relay.afterDelivery(e.id, alex), e.relay.afterDelivery(e.id, alex), r2.afterDelivery(e.id, alex)]);
  await Promise.all([a.done, b.done, c.done]);
  assert.deepEqual([a, b, c].map((x) => x.claim.status).sort(), ['claimed', 'duplicate', 'duplicate']);
  assert.equal(e.sent.length + t2.sent.length, 1);
});

test('a restart after the claim and before an answer never resends', async () => {
  const { e, alex } = await reorderedButNotRelayed('eve-restart');
  const hang = memoryTransport(() => new Promise<SendResult>(() => {})); // the process dies while waiting
  const before = new Relay(e.store, config(e.id, TOPICS), hang.transport);
  const { claim } = await before.afterDelivery(e.id, alex);
  assert.equal(claim.status, 'claimed');
  const fresh = memoryTransport();
  const restarted = new Relay(new DinnerStore(e.store.root), config(e.id, TOPICS), fresh.transport);
  const again = await restarted.afterDelivery(e.id, alex);
  assert.deepEqual(again.claim, { status: 'duplicate', recipient: 'alex', previous: 'claimed' });
  assert.equal(fresh.sent.length, 0);
  assert.equal(ledgerView(e.store.dir(e.id))[0]!.status, 'no-outcome');
});

test('a timeout is recorded as uncertain and not retried; a refusal as failed; a throw as uncertain', async () => {
  const { e, alex } = await reorderedButNotRelayed('eve-timeout');
  let runs = 0;
  const slow = cliTransport({ node: 'node', entry: '/x/openclaw.mjs', timeoutMs: 5_000 }, async () => { runs++; return { code: null, timedOut: true, stdout: '', stderr: '' }; });
  const r = new Relay(e.store, config(e.id, TOPICS), slow);
  assert.equal(await (await r.afterDelivery(e.id, alex)).done, 'uncertain');
  assert.equal((await r.afterDelivery(e.id, alex)).claim.status, 'duplicate');
  assert.equal(runs, 1, 'no automatic resend after a timeout');

  const bea = e.state().deliveries.find((d) => d.recipient === 'bea' && d.planRevision === 2)!.actionId;
  const refused = new Relay(e.store, config(e.id, TOPICS), memoryTransport(() => ({ status: 'failed', detail: 'not delivered' })).transport);
  assert.equal(await (await refused.afterDelivery(e.id, bea)).done, 'failed');
  const entries = readLedger(e.store.dir(e.id)).entries;
  assert.deepEqual(Object.values(entries).map((x) => x.status).sort(), ['failed', 'uncertain']);

  const { e: e2, alex: a2 } = await reorderedButNotRelayed('eve-throw');
  const boom = new Relay(e2.store, config(e2.id, TOPICS), memoryTransport(() => { throw new Error('spawn failed at C:\\x\\y.exe'); }).transport);
  assert.equal(await (await boom.afterDelivery(e2.id, a2)).done, 'uncertain');
  assert.doesNotMatch(JSON.stringify(readLedger(e2.store.dir(e2.id))), /C:\\\\x/);
});

test('a cook without a configured topic gets nothing, never the General topic', async () => {
  const e = await evening(contextSpec(), { alex: '11', lee: '13' }, 'eve-notopic');
  await e.wake();
  await e.clock(16); await e.late('luca', 'l'); await e.wake();
  assert.deepEqual(e.by(), { alex: 1 });
  assert.ok(e.sent.every((s) => s.topic !== '1' && s.topic !== ''));
});

test('relay settings naming a cook who is not at this dinner keep the relay quiet', async () => {
  const e = await evening(contextSpec(), { alex: '11', bea: '12', sam: '14' }, 'eve-unknown');
  await e.wake();
  await e.clock(16); await e.late('luca', 'l'); await e.wake();
  assert.equal(e.sent.length, 0);
});

test('another dinner, or no settings, means no relay', async () => {
  const { e, alex } = await reorderedButNotRelayed('eve-other');
  const t = memoryTransport();
  const r = new Relay(e.store, config('eve-selected', TOPICS), t.transport);
  assert.equal((await r.afterDelivery(e.id, alex)).claim.status, 'off');
  assert.equal(t.sent.length, 0);
  assert.deepEqual(readRelayConfig(undefined), { config: null, problems: [] });
  assert.deepEqual(readRelayConfig({ enabled: false, chatId: 'x' }), { config: null, problems: [] });
});

// ------------------------------------------------ settings and transport

test('relay settings are checked strictly', () => {
  const ok = { enabled: true, dinnerId: 'eve-tg1', channel: 'telegram', chatId: CHAT, topics: { alex: '11', bea: 12, lee: '13' } };
  const good = readRelayConfig(ok);
  assert.deepEqual(good.problems, []);
  assert.deepEqual(good.config!.topics, { alex: '11', bea: '12', lee: '13' });
  assert.equal(good.config!.dryRun, false);
  const bad = (patch: Record<string, unknown>, re: RegExp) => {
    const r = readRelayConfig({ ...ok, ...patch });
    assert.equal(r.config, null);
    assert.match(r.problems.join(' | '), re);
  };
  bad({ topics: { alex: '11', bea: '11' } }, /used twice/);
  bad({ topics: { alex: '12', bea: '012' } }, /other than General/);
  bad({ topics: { alex: 12, bea: '12' } }, /used twice/);
  bad({ topics: { alex: 1 } }, /other than General/);
  bad({ topics: { alex: '0' } }, /other than General/);
  bad({ topics: { alex: null } }, /other than General/);
  bad({ topics: { alex: 12.5 } }, /other than General/);
  assert.deepEqual(readRelayConfig({ ...ok, topics: { alex: 12, bea: '13' } }).config!.topics, { alex: '12', bea: '13' });
  bad({ topics: { alex: '1' } }, /other than General/);
  bad({ topics: { alex: 'general' } }, /other than General/);
  bad({ topics: {} }, /map cook ids/);
  bad({ topics: { host: '11' } }, /host has no topic/);
  bad({ topics: { 'Alex Smith': '11' } }, /topic key/);
  bad({ chatId: '12345' }, /chatId/);
  bad({ channel: 'whatsapp' }, /channel/);
  bad({ dinnerId: '../x' }, /dinnerId/);
  bad({ target: '@someone' }, /unknown setting "target"/);
  bad({ cliEntry: 'openclaw.mjs' }, /cliEntry/);
  bad({ timeoutMs: 10 }, /timeoutMs/);
});

test('transport arguments: one element each, the selected topic in the target, no shell', async () => {
  const req: SendRequest = { channel: 'telegram', chatId: CHAT, topic: '12', text: 'Bea, bake the rolls at 19:25 instead of 19:45. Dinner stays at 20:00.', dryRun: false };
  assert.deepEqual(cliArgs(req), ['message', 'send', '--channel', 'telegram', '--target', `${CHAT}:topic:12`, '--message', req.text, '--json']);
  assert.deepEqual(cliArgs({ ...req, account: 'test-bot', dryRun: true }).slice(4, 6), ['--account', 'test-bot']);
  assert.equal(cliArgs({ ...req, dryRun: true }).at(-1), '--dry-run');
  const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
  const t = cliTransport({ node: '/n/node.exe', entry: '/o/openclaw.mjs', timeoutMs: 90_000 }, async (file, args, timeoutMs) => {
    calls.push({ file, args, timeoutMs });
    return { code: 0, timedOut: false, stdout: JSON.stringify(DRY_RUN_ANSWER), stderr: '' };
  });
  assert.deepEqual(await t.send({ ...req, dryRun: true }), { status: 'dry-run', detail: 'OpenClaw dry run: nothing sent' });
  assert.equal(calls[0]!.file, '/n/node.exe');
  assert.equal(calls[0]!.args[0], '/o/openclaw.mjs');
  assert.deepEqual(calls[0]!.args.slice(1), cliArgs({ ...req, dryRun: true }));
});

// Shapes written by OpenClaw 2026.12.14's `message send --json` (message
// command, reportMessageCommandResult). Ids are synthetic.
const TARGET = `${CHAT}:topic:12`;
const SENT_DIRECT = {
  action: 'send', channel: 'telegram', dryRun: false, handledBy: 'core', messageId: '4242',
  payload: { channel: 'telegram', to: `telegram:${TARGET}`, via: 'direct', mediaUrl: null, result: { messageId: '4242' }, deliveryStatus: 'sent' },
};
const SENT_GATEWAY = {
  action: 'send', channel: 'telegram', dryRun: false, handledBy: 'core', messageId: '4243',
  payload: { channel: 'telegram', to: `telegram:${TARGET}`, via: 'gateway', mediaUrl: null, result: { messageId: '4243' } },
};
// The path the real run of 2026-12-18 took: the CLI hands the send to the
// Gateway (message.action), which runs the Telegram plugin's send action. Its
// result (extensions' action runtime): ok, messageId, chatId, receipt.threadId.
const SENT_PLUGIN = {
  action: 'send', channel: 'telegram', dryRun: false, handledBy: 'plugin', messageId: '4244',
  payload: { ok: true, messageId: '4244', chatId: CHAT, receipt: { threadId: 12 } },
};
const DRY_RUN_ANSWER = {
  action: 'send', channel: 'telegram', dryRun: true, handledBy: 'core',
  payload: { channel: 'telegram', to: `telegram:${TARGET}`, via: 'direct', mediaUrl: null, dryRun: true },
};

test('reading the CLI answer: accepted only with positive evidence of a Telegram send', () => {
  const x = (body: unknown, e: Partial<Exit> = {}): Exit => ({ code: 0, timedOut: false, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '', ...e });
  assert.deepEqual(classify(x(`plugin log line\n${JSON.stringify(SENT_DIRECT)}`), false, TARGET), { status: 'accepted' });
  assert.deepEqual(classify(x(SENT_GATEWAY), false, TARGET), { status: 'accepted' });
  assert.deepEqual(classify(x(DRY_RUN_ANSWER), true, TARGET), { status: 'dry-run', detail: 'OpenClaw dry run: nothing sent' });
  assert.deepEqual(classify(x(SENT_PLUGIN), false, TARGET), { status: 'accepted' }, 'Gateway plugin path');
  assert.deepEqual(classify(x({ ...SENT_PLUGIN, payload: { content: [{ type: 'text', text: '{}' }], details: SENT_PLUGIN.payload } }), false, TARGET), { status: 'accepted' }, 'plugin data wrapped in details');
  assert.deepEqual(classify(x({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, chatId: Number(CHAT) } }), false, TARGET), { status: 'accepted' }, 'a numeric chat id is the same chat');
  const uncertain = (body: unknown, why: string, e: Partial<Exit> = {}, dry = false) =>
    assert.equal(classify(x(body, e), dry, TARGET).status, 'uncertain', why);
  uncertain({}, 'empty object');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, receipt: { threadId: 13 } } }, 'plugin: another topic');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, receipt: {} } }, 'plugin: no topic in the answer');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, chatId: '-1009999999999' } }, 'plugin: another chat');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, chatId: undefined } }, 'plugin: no chat');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, ok: undefined } }, 'plugin: no ok');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, messageId: undefined }, messageId: undefined }, 'plugin: no message id');
  uncertain({ ...SENT_PLUGIN, messageId: '9999' }, 'plugin: two different message ids');
  uncertain({ ...SENT_PLUGIN, payload: { status: 'suppressed', reason: 'cancelled_by_message_sending_hook' }, messageId: undefined }, 'plugin: suppressed');
  uncertain({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, error: 'x' } }, 'plugin: error beside ok');
  uncertain({ ...SENT_PLUGIN, payload: { content: [], details: { ...SENT_PLUGIN.payload, ok: false } } }, 'plugin: failure inside details');
  uncertain({ ...SENT_PLUGIN, handledBy: 'someone' }, 'unknown handler');
  // An uncertain outcome keeps the answer's structure for diagnosis, never its ids or text.
  const d = classify(x({ ...SENT_PLUGIN, payload: { ...SENT_PLUGIN.payload, receipt: {} }, note: 'Alex, bake the tart' }), false, TARGET).detail ?? '';
  assert.match(d, /\[answer \{action:send,channel:telegram,dryRun:false,handledBy:plugin,messageId:string,payload:\{ok:true,messageId:string,chatId:string,receipt:\{\}\},note:string\}\]/);
  assert.doesNotMatch(d, /1234567890|4244|Alex/);
  uncertain({ action: 'send', channel: 'telegram', payload: {} }, 'empty payload, the shape an earlier test accepted');
  uncertain({ deliveryStatus: 'not-delivered' }, 'status from another command');
  uncertain({ action: 'read', channel: 'telegram', ok: true }, 'a read result');
  uncertain({ action: 'send', channel: 'telegram', payload: { ok: false } }, 'failure inside the payload');
  uncertain({ ...SENT_DIRECT, messageId: undefined, payload: { ...SENT_DIRECT.payload, result: {} } }, 'no message id');
  uncertain({ ...SENT_DIRECT, payload: { ...SENT_DIRECT.payload, to: `telegram:${CHAT}:topic:13` } }, 'another topic');
  uncertain({ ...SENT_DIRECT, payload: { ...SENT_DIRECT.payload, deliveryStatus: 'queued' } }, 'not sent yet');
  uncertain({ ...SENT_DIRECT, deliveryStatus: 'sent', payload: { ...SENT_DIRECT.payload, deliveryStatus: 'failed' } }, 'sent outside, failed in the payload');
  uncertain({ ...SENT_DIRECT, payload: { ...SENT_DIRECT.payload, result: { messageId: '4242', error: 'failure' } } }, 'error inside the result');
  uncertain({ ...SENT_DIRECT, payload: { ...SENT_DIRECT.payload, result: { messageId: '4242', sentBeforeError: true } } }, 'partial send inside the result');
  uncertain({ ...SENT_DIRECT, payload: { ...SENT_DIRECT.payload, result: { messageId: '4242', deliveryStatus: 'failed' } } }, 'failed delivery inside the result');
  uncertain({ ...SENT_DIRECT, payload: { ...SENT_DIRECT.payload, result: { messageId: '4242', ok: false } } }, 'ok false inside the result');
  uncertain({ ...SENT_DIRECT, handledBy: 'plugin' }, 'not the core send path');
  uncertain({ ...SENT_DIRECT, channel: 'discord' }, 'another channel');
  uncertain(SENT_DIRECT, 'clean JSON but a failing exit code', { code: 1 });
  uncertain(DRY_RUN_ANSWER, 'a dry run that was not asked for');
  uncertain(SENT_DIRECT, 'a real send when a dry run was asked for', {}, true);
  uncertain('[1,2]', 'not an object');
  uncertain('not json', 'not JSON');
  uncertain('', 'timeout', { timedOut: true, code: null });
  uncertain({ ...SENT_DIRECT, ok: false, error: { message: 'partial' }, sentBeforeError: true, payload: { ...SENT_DIRECT.payload, deliveryStatus: 'partial_failed' } }, 'partly sent', { code: 1 });
  const refused = classify(x({ ok: false, error: { message: 'chat 1001234567890 not found' }, deliveryStatus: 'failed', action: 'send', channel: 'telegram', dryRun: false, handledBy: 'core',
    payload: { channel: 'telegram', to: `telegram:${TARGET}`, via: 'direct', mediaUrl: null, deliveryStatus: 'failed' } }, { code: 1 }), false, TARGET);
  assert.equal(refused.status, 'failed');
  assert.doesNotMatch(refused.detail ?? '', /1001234567890/);
  assert.equal(scrub('chat -1001234567890 topic 4 token 123456789:AAbbCCddEEffGGhhIIjjKKll at C:\\Users\\x\\file'), 'chat <id> topic 4 token <token> at <path>');
});

test('only the plugin wires the relay: dashboard, demo, replay and scripts never import it', () => {
  const root = join(import.meta.dirname, '..');
  const files = [
    ...readdirSync(join(root, 'scripts')).map((f) => join(root, 'scripts', f)),
    ...['scenes.ts', 'projection.ts', 'present.ts', 'chapters.ts', 'tools.ts', 'engine.ts', 'store.ts', 'board.ts'].map((f) => join(root, 'src', f)),
  ];
  for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), /relay\.ts/, f);
  assert.match(readFileSync(join(root, 'index.ts'), 'utf8'), /from '\.\/src\/relay\.ts'/);
});
