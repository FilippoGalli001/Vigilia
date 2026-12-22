// Store and tool-layer tests: serialized writes, monotone versions, event
// de-duplication, the early stale guard and local card files.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { hostApprove } from '../src/engine.ts';
import { exampleSpec } from '../src/scenario.ts';
import { DinnerStore } from '../src/store.ts';
import type { ToolEnv } from '../src/tools.ts';
import { commitChange, deliverCue, draftDinner, listDue, previewChange, readDinner, staleReason } from '../src/tools.ts';

const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

async function fresh(now = 10): Promise<{ env: ToolEnv; store: DinnerStore; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'vigilia-'));
  dirs.push(dir);
  const store = new DinnerStore(dir);
  const env: ToolEnv = { store, defaultClock: () => ({ mode: 'manual', now }) };
  const d = await draftDinner(env, { draft: exampleSpec() as never });
  assert.equal(d.ok, true, d.text);
  await store.update('christmas-eve', (s, at) => {
    const p = s.proposals.at(-1)!;
    hostApprove(s, { proposalId: p.id, optionId: 'setup', factsRevision: s.factsRevision, consentId: 'test-setup' }, at);
  });
  return { env, store, dir };
}

const setClock = (store: DinnerStore, now: number) => store.update('christmas-eve', (s) => { s.clock = { mode: 'manual', now }; s.version += 1; });

test('concurrent writes from two store instances are serialized and versions only grow', async () => {
  const { env, dir } = await fresh();
  const other: ToolEnv = { store: new DinnerStore(dir), defaultClock: env.defaultClock };
  const start = env.store.read('christmas-eve')!.version;
  const writes = Array.from({ length: 12 }, (_, i) =>
    previewChange(i % 2 ? env : other, { facts: [{ kind: 'expected_at', person: 'jo', at: 21 + i }], eventKey: `e${i}` }));
  const results = await Promise.all(writes);
  assert.ok(results.every((r) => r.ok));
  const s = env.store.read('christmas-eve')!;
  assert.equal(s.facts.length, 12, 'no lost update');
  const versions = s.timeline.map((e) => e.version);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b));
  assert.ok(s.version > start);
});

test('duplicate events are recorded once', async () => {
  const { env } = await fresh();
  await previewChange(env, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'msg-1' });
  const again = await previewChange(env, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }], eventKey: 'msg-1' });
  assert.match(again.text, /Duplicate/);
  const s = env.store.read('christmas-eve')!;
  assert.equal(s.spec.people.find((p) => p.id === 'sam')!.availableFrom, 40);
});

test('times accept HH:MM strings', async () => {
  const { env } = await fresh();
  await previewChange(env, { facts: [{ kind: 'expected_at', person: 'sam', at: '19:40' as never }] });
  assert.equal(env.store.read('christmas-eve')!.spec.people.find((p) => p.id === 'sam')!.availableFrom, 40);
});

test('full tool path: reorder, cards, stale guard, duplicate guard', async () => {
  const { env, store, dir } = await fresh();
  await setClock(store, 16);
  const r = await previewChange(env, { facts: [{ kind: 'delay', person: 'sam', minutes: 20, approved: true } as never], eventKey: 'sam' });
  const data = r.data as { proposal: { id: string }; ignoredFields: string[] };
  assert.deepEqual(data.ignoredFields, ['[0].approved']);
  const fr = store.read('christmas-eve')!.factsRevision;
  assert.match(staleReason(store, 'commit_change', { factsRevision: fr - 1 }) ?? '', /Stale commit/);
  const c = await commitChange(env, { proposalId: data.proposal.id, optionId: 'auto', factsRevision: fr });
  assert.equal(c.ok, true, c.text);
  const due = await listDue(env, {});
  const actions = (due.data as { actions: Array<{ actionId: string; planRevision: number; recipient: string }> }).actions;
  for (const a of actions) assert.equal((await deliverCue(env, a)).ok, true);
  assert.ok(existsSync(join(dir, 'christmas-eve', 'cards', 'bea.json')));
  assert.match(readFileSync(join(dir, 'christmas-eve', 'board.html'), 'utf8'), /Local task cards/);
  const bea = JSON.parse(readFileSync(join(dir, 'christmas-eve', 'cards', 'bea.json'), 'utf8')) as { lines: string[] };
  assert.ok(bea.lines.some((l) => l.includes('Bake the rolls: 19:25–19:40')));
  const first = actions[0]!;
  assert.match(staleReason(store, 'deliver_cue', first) ?? '', /already delivered/);
  assert.match(staleReason(store, 'deliver_cue', { ...first, planRevision: 1 }) ?? '', /Stale instruction/);
  const dup = await deliverCue(env, first);
  assert.equal(dup.ok, false);
  const host = await commitChange(env, { proposalId: data.proposal.id, optionId: 'auto', factsRevision: fr });
  assert.equal(host.ok, false, 'a committed proposal cannot be reused');
});

test('agent cannot commit a host choice', async () => {
  const { env, store } = await fresh();
  await setClock(store, 16);
  const sam = await previewChange(env, { facts: [{ kind: 'delay', person: 'sam', minutes: 20 }] });
  const s1 = store.read('christmas-eve')!;
  await commitChange(env, { proposalId: (sam.data as { proposal: { id: string } }).proposal.id, optionId: 'auto', factsRevision: s1.factsRevision });
  await setClock(store, 25);
  await previewChange(env, { facts: [{ kind: 'started', task: 'rolls', at: '19:25' as never }] });
  await setClock(store, 32);
  const ext = await previewChange(env, { facts: [{ kind: 'extended', task: 'rolls', minutes: 10 }] });
  const p = (ext.data as { proposal: { id: string; kind: string } }).proposal;
  assert.equal(p.kind, 'host-choice');
  const s = store.read('christmas-eve')!;
  const res = await commitChange(env, { proposalId: p.id, optionId: 'A', factsRevision: s.factsRevision });
  assert.equal(res.ok, false);
  assert.match(res.text, /host_consent_required/);
  const v = await readDinner(env, {});
  assert.match(JSON.stringify(v.data), /host must choose on the local host console/);
});
