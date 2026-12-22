// Test harness only: performs one host action on the local host console, the
// way a person clicking the page would (GET the page, submit one rendered form).
// Output says so, so recorded runs never present it as a real person's choice.
//
//   node scripts/host-click.mjs --console <url> --option <A|B|setup>
//   node scripts/host-click.mjs --console <url> --clock 19:25
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { console: { type: 'string' }, option: { type: 'string' }, clock: { type: 'string' } } });
const base = values.console;
if (!base) { console.error('--console <url> is required'); process.exit(2); }
const html = await (await fetch(base)).text();
const forms = [...html.matchAll(/<form method="post" action="([^"]+)">([\s\S]*?)<\/form>/g)];
const field = (body, name) => new RegExp(`name="${name}" value="([^"]*)"`).exec(body)?.[1];
let action;
let data;
if (values.clock) {
  const f = forms.find(([, a]) => a.endsWith('/clock'));
  action = f[1];
  data = new URLSearchParams({ now: values.clock });
} else {
  const f = forms.find(([, a, body]) => a.endsWith('/approve') && field(body, 'optionId') === values.option);
  if (!f) { console.log(JSON.stringify({ label: 'host action by test harness', option: values.option, result: 'option not offered on the console' })); process.exit(1); }
  action = f[1];
  data = new URLSearchParams({ proposalId: field(f[2], 'proposalId'), optionId: values.option, factsRevision: field(f[2], 'factsRevision'), consentId: field(f[2], 'consentId') });
}
const res = await fetch(new URL(action, base), { method: 'POST', body: data, redirect: 'manual', headers: { origin: new URL(base).origin } });
const message = decodeURIComponent(new URL(res.headers.get('location') ?? '/?m=', base).searchParams.get('m') ?? '');
console.log(JSON.stringify({ label: 'host action by test harness on the local host console', request: values.clock ? { clock: values.clock } : { option: values.option, factsRevision: data.get('factsRevision') }, result: message }));
