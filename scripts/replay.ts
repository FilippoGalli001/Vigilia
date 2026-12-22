// LOCAL REPLAY: no OpenClaw, no model, no network. Runs the example evening
// through the same tools and store the plugin uses, with a simulated clock and
// scripted host choices, and prints what each person's card says.
//
//   node scripts/replay.ts [--choose A|B]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { clockLabel } from '../src/clock.ts';
import { hostApprove } from '../src/engine.ts';
import { exampleSpec } from '../src/scenario.ts';
import { DinnerStore } from '../src/store.ts';
import type { ToolEnv } from '../src/tools.ts';
import { commitChange, deliverCue, draftDinner, listDue, previewChange } from '../src/tools.ts';

const { values } = parseArgs({ options: { choose: { type: 'string', default: 'A' } } });
const dir = mkdtempSync(join(tmpdir(), 'vigilia-replay-'));
const store = new DinnerStore(dir);
const env: ToolEnv = { store, defaultClock: () => ({ mode: 'manual', now: 10 }) };
const id = 'christmas-eve';
const t = (m: number) => clockLabel('19:00', m);
const say = (at: number, text: string) => console.log(`[local replay ${t(at)}] ${text}`);

const clock = (now: number) => store.update(id, (s) => { s.clock = { mode: 'manual', now }; s.version += 1; });
const host = (option: string, at: number) => store.update(id, (s, now) => {
  const p = s.proposals.find((x) => x.status === 'open')!;
  return hostApprove(s, { proposalId: p.id, optionId: option, factsRevision: s.factsRevision, consentId: `replay-${option}-${at}` }, now);
});
async function wake(at: number) {
  const due = await listDue(env, {});
  const actions = (due.data as { actions: Array<{ actionId: string; planRevision: number; recipient: string; lines: string[] }> }).actions;
  if (!actions.length) say(at, 'wake: nothing due');
  for (const a of actions) { await deliverCue(env, a); say(at, `wake → ${a.recipient}: ${a.lines.join(' ')}`); }
}
async function message(at: number, text: string, facts: object[]) {
  await clock(at);
  const r = await previewChange(env, { facts: facts as never, eventKey: `replay-${at}-${text}` });
  say(at, `message "${text}" → ${r.text.split('\n')[0]}`);
  const p = (r.data as { proposal?: { id: string; kind: string } }).proposal;
  if (p?.kind === 'standing-order') {
    const c = await commitChange(env, { proposalId: p.id, optionId: 'auto', factsRevision: store.read(id)!.factsRevision });
    say(at, c.text.split('.')[0]!);
  }
}

await draftDinner(env, { draft: exampleSpec() as never });
await host('setup', 10); say(10, 'host confirmed the plan (scripted)');
await wake(10);
await message(15, 'Jo: 20 minutes late', [{ kind: 'delay', person: 'jo', minutes: 20 }]);
await wake(15);
await message(16, 'Sam: 20 minutes late', [{ kind: 'delay', person: 'sam', minutes: 20 }]);
await wake(16);
await clock(25); await wake(25);
await message(25, 'Bea: rolls are in', [{ kind: 'started', task: 'rolls', at: 25 }]);
await message(32, 'Bea: ten more minutes', [{ kind: 'extended', task: 'rolls', minutes: 10 }]);
await wake(32);
if (values.choose === 'B') {
  await clock(34); await host('B', 34); say(34, 'host chose B (scripted)');
  await wake(34);
} else {
  await clock(41); await wake(41);
  await message(41, 'Bea: sauce not started', [{ kind: 'not_started', task: 'sauce' }]);
  await host('A', 41); say(41, 'host chose A (scripted)');
  await wake(41);
}
const s = store.read(id)!;
console.log(`[local replay] final plan revision ${s.planRevision}:`, Object.fromEntries(Object.entries(s.plan!.placements).map(([k, v]) => [k, `${t(v[0])}–${t(v[1])}`])));
rmSync(dir, { recursive: true, force: true });
