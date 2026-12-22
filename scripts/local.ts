// Local operator commands for tests and recorded replays. No model, no Gateway.
// Every write goes through the same store and engine as the plugin tools.
//
//   node scripts/local.ts --data <dir> seed            draft the example dinner (host still confirms)
//   node scripts/local.ts --data <dir> clock 19:25     set the simulated dinner clock
//   node scripts/local.ts --data <dir> fact '<json>'   record one fact, labelled as a local test input
//   node scripts/local.ts --data <dir> show            print the current view
import { parseArgs } from 'node:util';
import { clockLabel } from '../src/clock.ts';
import { exampleSpec } from '../src/scenario.ts';
import { DinnerStore } from '../src/store.ts';
import { DEFAULT_DINNER, draftDinner, previewChange, readDinner, toMinute } from '../src/tools.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, dinner: { type: 'string', default: DEFAULT_DINNER } } });
if (!values.data) { console.error('--data <dir> is required'); process.exit(2); }
const store = new DinnerStore(values.data);
const env = { store, defaultClock: () => ({ mode: 'manual' as const, now: 0 }) };
const dinnerId = values.dinner!;
const [cmd, arg] = positionals;

const print = (o: { ok: boolean; text: string; data: unknown }) => console.log(JSON.stringify({ label: 'local test input (not an OpenClaw run)', ok: o.ok, text: o.text, data: o.data }, null, 1));

if (cmd === 'seed') {
  const spec = exampleSpec();
  print(await draftDinner(env, { dinnerId, draft: spec as never }));
} else if (cmd === 'clock') {
  await store.update(dinnerId, (s) => {
    const m = toMinute(s.spec.origin, arg ?? '');
    if (typeof m !== 'number') throw new Error('Use HH:MM');
    s.clock = { mode: 'manual', now: m };
    s.version += 1;
    s.timeline.push({ version: s.version, at: m, kind: 'clock', text: `Demo clock set to ${clockLabel(s.spec.origin, m)} by a local test command (simulated time).` });
  });
  print(await readDinner(env, { dinnerId }));
} else if (cmd === 'fact') {
  const fact = JSON.parse(arg ?? '{}');
  print(await previewChange(env, { dinnerId, facts: [{ ...fact, reportedBy: fact.reportedBy ?? 'local test' }], eventKey: `local:${Date.now()}` }));
} else if (cmd === 'show') {
  print(await readDinner(env, { dinnerId }));
} else {
  console.error('Commands: seed | clock HH:MM | fact <json> | show');
  process.exit(2);
}
