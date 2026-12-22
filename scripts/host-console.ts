// Local host console. The only path for host consent: it runs outside the
// agent, on 127.0.0.1, behind a per-launch secret in the URL. Each rendered
// choice carries the proposal id, option id, facts revision and a one-time
// consent id; the engine rejects anything stale or reused. It also sets the
// demo dinner clock, which is labelled as simulated everywhere it appears.
//
//   node scripts/host-console.ts --data <dir> [--dinner christmas-eve] [--port 18940]
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { clockLabel } from '../src/clock.ts';
import { describeDependencies, hostApprove, VigiliaError } from '../src/engine.ts';
import { DinnerStore } from '../src/store.ts';
import { toMinute } from '../src/tools.ts';

const { values } = parseArgs({ options: { data: { type: 'string' }, dinner: { type: 'string', default: 'christmas-eve' }, port: { type: 'string', default: '18940' } } });
if (!values.data) { console.error('Usage: node scripts/host-console.ts --data <dir>'); process.exit(2); }
const store = new DinnerStore(values.data);
const dinnerId = values.dinner!;
const secret = randomBytes(16).toString('hex');
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(message = ''): string {
  const state = store.read(dinnerId);
  if (!state) return `<p>No dinner yet. Paste the conversation in WebChat first.</p>`;
  const now = store.now(state);
  const t = (m: number) => clockLabel(state.spec.origin, m);
  const open = state.proposals.find((p) => p.status === 'open' && p.kind !== 'standing-order');
  const choices = open ? open.options.map((o) => o.status === 'open'
    ? `<form method="post" action="/${secret}/approve"><input type="hidden" name="proposalId" value="${esc(open.id)}">
       <input type="hidden" name="optionId" value="${esc(o.id)}"><input type="hidden" name="factsRevision" value="${state.factsRevision}">
       <input type="hidden" name="consentId" value="${randomUUID()}">
       <button>${open.kind === 'setup' ? 'Confirm this plan' : `Choose ${esc(o.id)}`}</button> ${esc(o.summary)}
       ${o.expiresAt !== null ? `<small>(possible until ${t(o.expiresAt)}${o.binding.length ? `: ${o.binding.map((b) => `${esc(state.spec.people.find((p) => p.id === b.person)?.name)} starts ${esc(state.spec.tasks.find((x) => x.id === b.task)?.label)} by ${t(b.startBy)}`).join(', ')}` : ''})</small>` : ''}</form>`
    : `<p><s>${esc(o.id)} ${esc(o.summary)}</s> <small>${esc(o.note ?? o.status)}</small></p>`).join('') : '<p>No decision waiting.</p>';
  const hold = state.holds ? `<h2>On hold</h2><p>Since ${t(state.holds.since)}: ${esc(state.holds.reason)}. No option found. On hold: ${esc(state.holds.tasks.map((id) => state.spec.tasks.find((x) => x.id === id)?.label ?? id).join(', ') || 'nothing')}; everything else continues.</p>` : '';
  const deps = open?.kind === 'setup' ? `<h3>Dependencies to confirm</h3><ul>${describeDependencies(state.spec).map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : '';
  return `<p><b>${esc(message)}</b></p>
  <p>Dinner clock: <b>${t(now)}</b> (simulated, ${state.clock.mode}) · version ${state.version} · revision ${state.factsRevision}</p>
  ${hold}<h2>${open ? (open.kind === 'setup' ? 'Confirm the plan' : 'Your decision') : 'Decisions'}</h2>${open ? `<p>${esc(open.reason)}</p>` : ''}${deps}${choices}
  <h2>Demo clock</h2><form method="post" action="/${secret}/clock"><input name="now" value="${t(now)}" size="6"> <button>Set dinner clock</button> <small>Simulated time for local tests and recorded replays.</small></form>
  <p><a href="/${secret}/board">Open the board</a></p>`;
}

const shell = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Vigilia host console</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:24px;max-width:860px}form{margin:8px 0}button{font:inherit;padding:4px 12px}</style></head>
<body><h1>Vigilia · host console</h1><p><small>Local page for the host only. Choices here are the only way to approve a plan.</small></p>${body}</body></html>`;

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const [, key, action] = url.pathname.split('/');
  if (key !== secret) { res.writeHead(404).end('Not found'); return; }
  const origin = req.headers.origin;
  if (req.method === 'POST' && origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) { res.writeHead(403).end('Forbidden'); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const form = new URLSearchParams(body);
  let message = '';
  try {
    if (req.method === 'POST' && action === 'approve') {
      const { result } = await store.update(dinnerId, (s, now) => hostApprove(s, {
        proposalId: form.get('proposalId') ?? '', optionId: form.get('optionId') ?? '',
        factsRevision: Number(form.get('factsRevision')), consentId: form.get('consentId') ?? '',
      }, now));
      message = `Approved. Plan revision ${result.revision}.`;
    } else if (req.method === 'POST' && action === 'clock') {
      await store.update(dinnerId, (s) => {
        const m = toMinute(s.spec.origin, form.get('now') ?? '');
        if (typeof m !== 'number' || !Number.isInteger(m)) throw new VigiliaError('bad_time', 'Use HH:MM.');
        s.clock = { mode: 'manual', now: m };
        s.version += 1;
        s.timeline.push({ version: s.version, at: m, kind: 'clock', text: `Demo clock set to ${clockLabel(s.spec.origin, m)} on the host console (simulated time).` });
      });
      message = 'Clock set.';
    } else if (action === 'board') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(join(store.dir(dinnerId), 'board.html')));
      return;
    }
  } catch (e) {
    message = e instanceof VigiliaError ? `Refused: ${e.message}` : 'Unexpected error.';
    if (!(e instanceof VigiliaError)) console.error(e);
  }
  if (req.method === 'POST') { res.writeHead(303, { location: `/${secret}/?m=${encodeURIComponent(message)}` }).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(shell(page(url.searchParams.get('m') ?? '')));
}).listen(Number(values.port), '127.0.0.1', () => {
  console.log(`Host console: http://127.0.0.1:${values.port}/${secret}/`);
});
