// Test harness only: performs one host action on the dashboard's host view,
// the way a person clicking the page would (read the view, send the consent
// the page shows). Output says so, so recorded runs never present it as a
// real person's choice. The host URL is read from a private file, never printed.
//
//   node scripts/host-action.mjs --host-url-file <file> --choose <setup|A|B|...>
//   node scripts/host-action.mjs --host-url-file <file> --clock 19:25
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { 'host-url-file': { type: 'string' }, choose: { type: 'string' }, clock: { type: 'string' } } });
if (!values['host-url-file']) { console.error('--host-url-file <file> is required'); process.exit(2); }
const hostUrl = readFileSync(values['host-url-file'], 'utf8').trim();
const origin = new URL(hostUrl).origin;
const post = async (action, body) => (await fetch(new URL(`api/${action}`, hostUrl), {
  method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body),
})).json();

let request;
let out;
if (values.clock) {
  request = { clock: values.clock };
  out = await post('clock', { now: values.clock });
} else {
  const view = await (await fetch(new URL('api/view', hostUrl))).json();
  const consent = view.host?.consent?.[values.choose];
  request = { choose: values.choose, factsRevision: consent?.factsRevision ?? null };
  out = consent ? await post('approve', consent) : { ok: false, message: `Option ${values.choose} is not offered on the host view.` };
}
console.log(JSON.stringify({ label: 'host action by test harness on the local host view', request, result: out.message }));
process.exit(out.ok ? 0 : 1);
