// Telegram input bound to one dinner, and the quiet outbound guard. Pure
// functions first, then the plugin entry itself on a fake OpenClaw API: no
// Gateway, no network, no credentials.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { InboundConfig, TurnContext } from '../src/inbound.ts';
import type { ClaimTarget } from '../src/inbound.ts';
import { gateToolCall, isTelegramTurn, outboundRefusal, outboundVerdict, readInboundConfig, replyVerdict, sameChat, telegramAddress, telegramGroupSession } from '../src/inbound.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'vigilia-inbound-')); dirs.push(d); return d; };

const CHAT = '-1001234567890';
const SENDER = '123456789';
const BOUND: InboundConfig = { dinnerId: 'eve-tg2', channel: 'telegram', chatId: CHAT, senderId: SENDER };
const topic = (n: number, sender: string | null = SENDER): TurnContext => ({
  sessionKey: `agent:vigilia:telegram:group:${CHAT}:topic:${n}`, messageChannel: 'telegram', ...(sender ? { requesterSenderId: sender } : {}),
});

// ------------------------------------------------ settings

test('input settings: off unless enabled, strict, and problems never echo the values', () => {
  assert.deepEqual(readInboundConfig(undefined), { config: null, problems: [] });
  assert.deepEqual(readInboundConfig({ enabled: false, chatId: 'x' }), { config: null, problems: [] });
  const ok = { enabled: true, dinnerId: 'eve-tg2', chatId: CHAT, senderId: SENDER };
  assert.deepEqual(readInboundConfig(ok).config, BOUND);
  assert.deepEqual(readInboundConfig({ ...ok, senderId: 123456789 }).config, BOUND, 'a numeric id is read as the same id');
  for (const bad of [
    { ...ok, chatId: '12345' }, { ...ok, chatId: 1001234567890 }, { ...ok, senderId: '0123456' }, { ...ok, senderId: '-123456789' },
    { ...ok, senderId: 12.5 }, { ...ok, dinnerId: 'Eve TG' }, { ...ok, dinnerId: undefined }, { ...ok, channel: 'discord' },
    { ...ok, extra: true }, { ...ok, senderId: [SENDER, '987654321'] },
  ]) {
    const r = readInboundConfig(bad);
    assert.equal(r.config, null, JSON.stringify(bad));
    assert.ok(r.problems.length > 0);
    for (const p of r.problems) assert.doesNotMatch(p, /\d{5,}/, 'no id in a problem');
  }
});

// ------------------------------------------------ the gate

test('turns that are not Telegram pass unchanged: WebChat setup, wakes, the replay', () => {
  for (const ctx of [undefined, {}, { sessionKey: 'agent:vigilia:main' }, { sessionKey: 'agent:vigilia:cron:abc', messageChannel: 'webchat' }]) {
    assert.equal(isTelegramTurn(ctx), false);
    const g = gateToolCall(BOUND, 'draft_dinner', { dinnerId: 'other' }, ctx);
    assert.deepEqual(g, { allow: true, params: { dinnerId: 'other' }, bound: false, senderSeen: false });
  }
});

test('a Telegram turn acts on the bound dinner only', () => {
  const g = gateToolCall(BOUND, 'preview_change', { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }] }, topic(12));
  assert.ok(g.allow);
  assert.equal(g.params.dinnerId, 'eve-tg2', 'dinner filled in from the private binding');
  assert.equal(g.senderSeen, true);
  const same = gateToolCall(BOUND, 'due_actions', { dinnerId: 'eve-tg2' }, topic(1));
  assert.ok(same.allow, 'naming the bound dinner is fine, also from the General topic');
});

test('the stored de-duplication key never holds the chat id', () => {
  // The real run of 2026-12-18 showed the agent writing "telegram:<chat>:<message>".
  for (const [key, want] of [[`telegram:${CHAT}:7`, 'telegram:group:7'], ['telegram:1234567890:7', 'telegram:group:7'], ['tg-17', 'tg-17']]) {
    const g = gateToolCall(BOUND, 'preview_change', { facts: [], eventKey: key }, topic(12));
    assert.ok(g.allow);
    assert.equal(g.params.eventKey, want);
  }
  const keyless = gateToolCall(BOUND, 'preview_change', { facts: [] }, topic(12));
  assert.ok(keyless.allow && !('eventKey' in keyless.params), 'no key invented');
  const webchat = gateToolCall(BOUND, 'preview_change', { eventKey: `telegram:${CHAT}:7` }, { sessionKey: 'agent:vigilia:main', messageChannel: 'webchat' });
  assert.ok(webchat.allow);
  assert.equal(webchat.params.eventKey, `telegram:${CHAT}:7`, 'non-Telegram turns pass unchanged');
});

test('refused from Telegram: another dinner, another sender, another group, a direct chat, drafting, no binding', () => {
  const refused = (g: ReturnType<typeof gateToolCall>, re: RegExp) => { assert.equal(g.allow, false); assert.match((g as { reason: string }).reason, re); };
  refused(gateToolCall(BOUND, 'preview_change', { dinnerId: 'christmas-eve', facts: [] }, topic(12)), /bound to one dinner/);
  refused(gateToolCall(BOUND, 'read_dinner', { dinnerId: 'eve-tg1' }, topic(12)), /bound to one dinner/);
  refused(gateToolCall(BOUND, 'preview_change', { facts: [] }, topic(12, '987654321')), /sender is not allowed/);
  refused(gateToolCall(BOUND, 'preview_change', { facts: [] }, { ...topic(12), requesterSenderId: undefined, requester: { channel: 'telegram', senderId: '987654321' } }), /sender is not allowed/);
  refused(gateToolCall(BOUND, 'preview_change', { facts: [] }, { sessionKey: 'agent:vigilia:telegram:group:-1009999999999:topic:12', requesterSenderId: SENDER }), /not the bound group/);
  refused(gateToolCall(BOUND, 'preview_change', { facts: [] }, { sessionKey: `agent:vigilia:telegram:direct:${SENDER}`, requesterSenderId: SENDER }), /not the bound group/);
  refused(gateToolCall(BOUND, 'preview_change', { facts: [] }, { messageChannel: 'telegram', requesterSenderId: SENDER }), /not the bound group/);
  refused(gateToolCall(BOUND, 'draft_dinner', { draft: {} }, topic(12)), /cannot create or replace/);
  refused(gateToolCall(BOUND, 'some_other_tool', {}, topic(12)), /cannot create or replace/);
  refused(gateToolCall(null, 'read_dinner', {}, topic(12)), /not bound/);
});

test('when OpenClaw does not report the sender, the channel allowlist stays the check, and the log says so', () => {
  const g = gateToolCall(BOUND, 'preview_change', { facts: [] }, topic(13, null));
  assert.ok(g.allow);
  assert.equal(g.senderSeen, false);
});

// ------------------------------------------------ the outbound guard

const ALEX_TEXT = 'Alex, bake the tart at 19:40 instead of 19:25. Dinner stays at 20:00.';
const CLAIM: ClaimTarget = { dinnerId: 'eve-tg2', chatId: CHAT, topic: '11', text: ALEX_TEXT };
const claims = () => [CLAIM];
const tg = { channelId: 'telegram' };
const active = { chatId: CHAT, dinnerId: 'eve-tg2' };
const REFUSED = { cancel: true, cancelReason: 'vigilia: only relay messages reach Telegram' };

test('the relay path passes: no session key, the claimed chat, topic and text, in the spellings OpenClaw uses', () => {
  // What the installed Telegram plugin hands to message_sending for
  // `openclaw message send --target <chat>:topic:<n>`: the target as given, no session key.
  for (const [to, threadId] of [[`${CHAT}:topic:11`, undefined], [`telegram:${CHAT}:topic:11`, undefined], [`telegram:group:${CHAT}:topic:11`, undefined],
    [`group:${CHAT}:topic:11`, undefined], [`${CHAT}:11`, undefined], [CHAT, 11], [CHAT, '11'], [`${CHAT}:topic:11`, 11]] as Array<[string, string | number | undefined]>) {
    assert.equal(outboundVerdict(active, { to, threadId, content: `${ALEX_TEXT.replace('. ', '.  ')}\n` }, tg, claims), undefined, `${to.replace(CHAT, '<chat>')} ${threadId ?? ''}`);
  }
  assert.equal(outboundRefusal(active, { to: `${CHAT}:topic:11`, content: ALEX_TEXT }, {}, claims), null);
});

test('everything else bound for Telegram is cancelled, and says why without ids', () => {
  const why = (event: { to?: string; content?: string; threadId?: string | number }, ctx: { sessionKey?: string } = {}, c: () => ReadonlyArray<ClaimTarget | string> = claims) => {
    assert.deepEqual(outboundVerdict(active, event, { ...tg, ...ctx }, c), REFUSED);
    return outboundRefusal(active, event, ctx, c);
  };
  const ok = { to: `${CHAT}:topic:11`, content: ALEX_TEXT };
  // A reply to a turn carries the turn's session key, even with the relay's exact words and address.
  assert.equal(why(ok, { sessionKey: `agent:vigilia:telegram:group:${CHAT}:topic:11` }), 'turn reply');
  // The chat as a whole integer: one digit more, one digit less, the bare id, a username, nothing.
  for (const to of [`${CHAT}9:topic:11`, `${CHAT.slice(0, -1)}:topic:11`, `${CHAT.slice(4)}:topic:11`, '@somegroup', '', `${CHAT}:direct-topic:11`, `${CHAT}:topic:11:topic:12`, `${CHAT} :topic:11x`]) {
    assert.equal(why({ ...ok, to }), 'other or ambiguous chat', to.replace(CHAT, '<chat>'));
  }
  assert.equal(why({ ...ok, to: `${CHAT}:topic:11`, threadId: 12 }), 'other or ambiguous chat', 'two topics that disagree');
  assert.equal(why({ ...ok, to: CHAT, threadId: 'x' }), 'other or ambiguous chat', 'a thread that is not a number');
  // General and a missing topic fail safe.
  assert.equal(why({ ...ok, to: `${CHAT}:topic:1` }), 'General or no topic');
  assert.equal(why({ ...ok, to: CHAT }), 'General or no topic');
  // The claim must match in dinner, chat, topic and text.
  assert.equal(why({ ...ok, to: `${CHAT}:topic:12` }), 'no matching claim', 'Bea topic, Alex text');
  for (const content of ['Recorded. Nothing changed in the kitchen.', 'NO_REPLY', '⚠️ Agent failed before reply', '', 'Alex, bake the tart at 19:40']) {
    assert.equal(why({ ...ok, content }), 'no matching claim', content);
  }
  assert.equal(why(ok, {}, () => []), 'no matching claim', 'a settled claim cannot be sent again');
  assert.equal(why(ok, {}, () => [ALEX_TEXT]), 'no matching claim', 'a text alone, the old shape, is not enough');
  assert.equal(why(ok, {}, () => [{ ...CLAIM, dinnerId: 'other' }]), 'no matching claim', 'a claim of another dinner');
  assert.equal(why(ok, {}, () => [{ ...CLAIM, chatId: `${CHAT}9` }]), 'no matching claim', 'a claim for another chat');
  // Other channels and a guard that is off are left alone.
  assert.equal(outboundVerdict(active, { to: 'x', content: 'Hello' }, { channelId: 'webchat' }, claims), undefined, 'WebChat replies untouched');
  assert.equal(outboundVerdict(null, ok, tg, claims), undefined, 'guard off with binding and relay off');
});

test('a reply to a turn never reaches Telegram, even with the words of a claim in flight', () => {
  // OpenClaw runs reply_payload_sending only for replies to a turn; the relay never passes there.
  for (const text of ['Done, I recorded it.', ALEX_TEXT, undefined]) {
    assert.deepEqual(replyVerdict(active, { channel: 'telegram', payload: { text } }, undefined, claims), { cancel: true, reason: 'vigilia: only relay messages reach Telegram' });
    assert.ok(replyVerdict(active, { payload: { text } }, tg, claims));
    assert.ok(replyVerdict(active, { channel: 'telegram', payload: { text } }, tg), 'no claims argument needed');
  }
  assert.equal(replyVerdict(active, { channel: 'webchat', payload: { text: 'Hi' } }, { channelId: 'webchat' }, claims), undefined);
  assert.equal(replyVerdict(null, { channel: 'telegram', payload: { text: 'Hi' } }, tg, claims), undefined);
});

test('a group is matched as a whole field in the session key, in the shapes OpenClaw builds', () => {
  const at = (sessionKey: string) => gateToolCall(BOUND, 'read_dinner', {}, { sessionKey, requesterSenderId: SENDER }).allow;
  assert.equal(at(`agent:vigilia:telegram:group:${CHAT}:topic:12`), true);
  assert.equal(at(`agent:vigilia:telegram:group:${CHAT}`), true, 'a group without topics');
  for (const key of [`agent:vigilia:telegram:group:${CHAT}9:topic:12`, `agent:vigilia:telegram:group:${CHAT.slice(0, -1)}:topic:12`,
    `agent:vigilia:telegram:group:${CHAT.slice(4)}:topic:12`, `agent:vigilia:telegram:group:${CHAT}:direct-topic:12`,
    `agent:vigilia:telegram:group:${CHAT}:topic:12:extra`, `agent:vigilia:telegram:${CHAT}`, `agent:vigilia:telegram:direct:${SENDER}`,
    `x:agent:vigilia:telegram:group:${CHAT}:topic:12`]) {
    assert.equal(at(key), false, key.replace(CHAT, '<chat>'));
  }
  assert.equal(sameChat('-1001234567890', -1001234567890), true);
  assert.equal(sameChat('-1001234567890', '-10012345678909'), false);
  assert.equal(sameChat('-1001234567890', '1234567890'), false);
  assert.deepEqual(telegramGroupSession(`agent:vigilia:telegram:group:${CHAT}:topic:1`), { chat: CHAT, topic: '1' });
  assert.equal(telegramAddress(`${CHAT}:topic:011`)?.topic, '11', 'a topic is a number');
});

// ------------------------------------------------ the plugin entry on a fake API

interface FakeTool { name: string; execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }>; details: { ok: boolean } }> }

async function loadPlugin(pluginConfig: Record<string, unknown>) {
  const factories = new Map<string, (ctx: TurnContext) => FakeTool>();
  const hooks = new Map<string, Array<(e: unknown, c: unknown) => unknown>>();
  const logs: string[] = [];
  const api = {
    pluginConfig,
    logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    registerTool: (f: unknown, opts: { name: string }) => {
      assert.equal(typeof f, 'function', 'tools are registered as factories, so each call sees its turn');
      factories.set(opts.name, f as (ctx: TurnContext) => FakeTool);
    },
    on: (name: string, h: (e: unknown, c: unknown) => unknown) => { hooks.set(name, [...(hooks.get(name) ?? []), h]); },
  };
  const entry = (await import('../index.ts')).default as unknown as { register: (a: typeof api) => void };
  entry.register(api);
  const call = (name: string, params: unknown, ctx: TurnContext) => factories.get(name)!(ctx).execute('t1', params);
  return { call, hooks, logs };
}

test('plugin entry: Telegram turns are bound, drafting is refused, model text to Telegram is cancelled', async () => {
  const dataDir = tmp();
  const cli = join(tmp(), 'openclaw.mjs');
  writeFileSync(cli, '// never run in this test\n');
  const relay = { enabled: true, dinnerId: 'eve-tg2', channel: 'telegram', chatId: CHAT, topics: { alex: '11', bea: '12', lee: '13' }, cliEntry: cli, maxSends: 7 };
  const inbound = { enabled: true, dinnerId: 'eve-tg2', chatId: CHAT, senderId: SENDER };
  const p = await loadPlugin({ dataDir, relay, inbound });
  assert.ok(p.logs.some((l) => /Telegram input bound to one dinner/.test(l)));
  for (const l of p.logs) assert.doesNotMatch(l, /1001234567890|123456789/, 'no ids in the log');

  const drafted = await p.call('draft_dinner', { draft: { title: 'x' } }, topic(12));
  assert.match(drafted.content[0]!.text, /^Refused: A Telegram message cannot create/);
  const other = await p.call('read_dinner', { dinnerId: 'eve-tg1' }, topic(12));
  assert.match(other.content[0]!.text, /bound to one dinner/);
  const stranger = await p.call('read_dinner', {}, topic(12, '987654321'));
  assert.match(stranger.content[0]!.text, /sender is not allowed/);
  const bound = await p.call('read_dinner', {}, topic(12));
  assert.match(bound.content[0]!.text, /No dinner yet/, 'reads the bound dinner, which does not exist here');

  const [send] = p.hooks.get('message_sending')!;
  const [reply] = p.hooks.get('reply_payload_sending')!;
  assert.ok(await send!({ to: `${CHAT}:topic:12`, content: 'Recorded the rolls.' }, { channelId: 'telegram' }));
  assert.ok(await reply!({ channel: 'telegram', payload: { text: 'Recorded the rolls.' } }, { channelId: 'telegram' }));
  assert.equal(await send!({ to: 'webchat', content: 'Recorded the rolls.' }, { channelId: 'webchat' }), undefined);

  const [before] = p.hooks.get('before_tool_call')!;
  assert.deepEqual(await before!({ toolName: 'preview_change', params: { dinnerId: 'eve-tg1', facts: [] } }, topic(12)),
    { block: true, blockReason: 'This group is bound to one dinner; leave dinnerId out. Nothing was changed.' });
  assert.deepEqual(await before!({ toolName: 'preview_change', params: { facts: [] } }, topic(12)), { params: { facts: [], dinnerId: 'eve-tg2' } });
  assert.equal(await before!({ toolName: 'preview_change', params: { facts: [] } }, { sessionKey: 'agent:vigilia:main' }), undefined);
});

test('plugin entry: input and relay naming different dinners keeps the input off', async () => {
  const cli = join(tmp(), 'openclaw.mjs');
  writeFileSync(cli, '//\n');
  const p = await loadPlugin({
    dataDir: tmp(),
    relay: { enabled: true, dinnerId: 'eve-a', channel: 'telegram', chatId: CHAT, topics: { alex: '11' }, cliEntry: cli },
    inbound: { enabled: true, dinnerId: 'eve-b', chatId: CHAT, senderId: SENDER },
  });
  assert.ok(p.logs.some((l) => /Telegram input off/.test(l)));
  const r = await p.call('read_dinner', {}, topic(11));
  assert.match(r.content[0]!.text, /not bound to a dinner/);
});
