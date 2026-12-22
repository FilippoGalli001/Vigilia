// Static local board, regenerated after every write. Plain HTML, no scripts
// beyond a refresh tag. It shows only what the store recorded.
import { clockLabel } from './clock.ts';
import type { DinnerState } from './engine.ts';
import type { Minute } from './model.ts';

const esc = (s: unknown): string =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function renderBoard(state: DinnerState, now: Minute): string {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const name = (id: string) => (id === 'host' ? 'Host' : spec.people.find((p) => p.id === id)?.name ?? id);
  const open = state.proposals.find((p) => p.status === 'open');
  const holds = state.holds ?? null;
  const plan = state.plan;
  const rows = spec.tasks.map((task) => {
    const at = task.status === 'started' && task.locked ? task.locked : plan?.placements[task.id];
    const hold = open?.suspendedTasks.includes(task.id) || holds?.tasks.includes(task.id);
    return `<tr><td>${esc(task.label)}</td><td>${esc(name(plan?.assignees[task.id] ?? task.assignee ?? '-'))}</td>`
      + `<td>${at ? `${t(at[0])}–${t(at[1])}` : '–'}</td><td>${esc(task.status)}${hold ? ' · <b>on hold</b>' : ''}</td></tr>`;
  }).join('');
  const options = open ? open.options.map((o) => `<li><b>${esc(o.id)}</b> ${esc(o.summary)} · ${esc(o.status)}`
    + `${o.expiresAt !== null && o.status === 'open' ? ` · expires after ${t(o.expiresAt)}` : ''}${o.note ? ` · ${esc(o.note)}` : ''}</li>`).join('') : '';
  const cards = Object.entries(state.cards).map(([r, c]) =>
    `<div class="card"><h3>${esc(name(r))}</h3><small>delivered ${t(c.at)} · plan rev ${c.revision}</small><ul>${c.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>${c.notices?.length ? `<p><small>Latest: ${c.notices.map(esc).join(' · ')}</small></p>` : ''}</div>`).join('');
  const log = state.timeline.slice().reverse().map((e) => `<li><code>v${e.version} ${t(e.at)}</code> <b>${esc(e.kind)}</b> ${esc(e.text)}</li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="3">
<title>Vigilia · ${esc(spec.title)}</title>
<style>body{font:15px/1.45 system-ui,sans-serif;margin:24px;max-width:1100px;color:#1d1d1f}table{border-collapse:collapse}td,th{border-bottom:1px solid #ddd;padding:4px 10px;text-align:left}
.cards{display:flex;flex-wrap:wrap;gap:12px}.card{border:1px solid #ccc;border-radius:8px;padding:8px 12px;min-width:220px}.tag{background:#eef;padding:2px 8px;border-radius:6px;font-size:13px}</style></head><body>
<h1>${esc(spec.title)}</h1>
<p><span class="tag">Dinner clock ${t(now)} (${state.clock.mode === 'manual' ? 'set manually' : 'scaled wall clock'})</span>
<span class="tag">version ${state.version}</span> <span class="tag">plan revision ${state.planRevision}${plan ? ` · ${esc(plan.committedBy)}` : ' · not confirmed'}</span></p>
<h2>Plan</h2><table><tr><th>Task</th><th>Cook</th><th>Time</th><th>Status</th></tr>${rows}</table>
${plan ? `<p>${spec.courses.map((c) => `${esc(c.label)} ${t(plan.courses[c.id]!)}`).join(' · ')}</p>` : ''}
${holds ? `<h2>On hold since ${t(holds.since)}</h2><p>${esc(holds.reason)}. No option found; independent tasks continue.</p>` : ''}
${open ? `<h2>Open decision (${esc(open.kind)})</h2><p>${esc(open.reason)}</p><ul>${options}</ul>` : ''}
<h2>Local task cards</h2><p><small>Written to disk by <code>deliver_cue</code>. Nothing here was sent on a messaging channel.</small></p><div class="cards">${cards || '<p>No cards delivered yet.</p>'}</div>
<h2>Timeline</h2><ul>${log}</ul></body></html>`;
}
