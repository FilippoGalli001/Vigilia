// Vigilia dashboard client. It renders the server's projection and nothing
// else: no scheduling, no plan logic. Updates are applied in place so focus,
// open panels and scroll survive polling, and bars slide between positions.
// In a replay it steps through chapters; the play timer only moves between
// saved frames.
const $ = (id) => document.getElementById(id);
const app = $('app');
const base = location.pathname.endsWith('/') ? location.pathname : `${location.pathname}/`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let etag = null;
let current = null;
let lastOk = 0;
let lastData = 0;
let pending = false;
let timer = null;
const picked = new Map(); // proposalId -> optionId shown in the preview row

// ---------------------------------------------------------------- links

const params = new URLSearchParams(location.search);
const strictInt = (raw) => (raw !== null && /^\d{1,4}$/.test(raw) ? Number(raw) : null);
let query = null; // { chapter } | { frame } | null: what the replay shows
let linkNote = '';
for (const key of ['chapter', 'frame']) {
  if (!params.has(key)) continue;
  const n = strictInt(params.get(key));
  if (n && n > 0) query = { [key]: n };
  else linkNote = `This link asked for ${key} “${params.get(key).slice(0, 8)}”, which is not a number. Showing the start instead.`;
  break;
}
const dwellSec = strictInt(params.get('dwell'));
const dwell = dwellSec && dwellSec >= 2 && dwellSec <= 30 ? dwellSec * 1000 : 5000;
let playing = false;
let playTimer = null;

function writeUrl() {
  const p = new URLSearchParams(location.search);
  for (const k of ['chapter', 'frame', 'play']) p.delete(k);
  if (query?.chapter) p.set('chapter', String(query.chapter));
  if (query?.frame) p.set('frame', String(query.frame));
  const s = p.toString();
  history.replaceState(null, '', `${location.pathname}${s ? `?${s}` : ''}`);
}

// ---------------------------------------------------------------- static export
//
// The static demo sets <html data-static="data/run.json">: the same views,
// already projected and presented at build time, read from one file next to
// the page. No server, no polling, no POST: a recording only.
const STATIC = document.documentElement.dataset.static || null;
let bundle = null;
let lastStatic = '';
async function staticBody(q) {
  bundle ??= await (await fetch(STATIC, { cache: 'force-cache' })).json();
  const r = bundle.recording;
  let frame = r.open;
  if (q?.chapter) {
    if (q.chapter > r.chapters.length) return { bad: `There is no chapter ${q.chapter}. Chapters go from 1 to ${r.chapters.length}.` };
    frame = r.chapters[q.chapter - 1].frame;
  } else if (q?.frame) {
    if (q.frame > r.count) return { bad: `There is no frame ${q.frame}. Frames go from 1 to ${r.count}.` };
    frame = q.frame;
  }
  const chapter = [...r.chapters].reverse().find((c) => c.frame <= frame) ?? null;
  return { body: { view: bundle.frames[frame - 1], recording: { index: frame, count: r.count, open: r.open, chapters: r.chapters, chapterSource: r.chapterSource, chapter: chapter?.n ?? null, atChapter: chapter?.frame === frame } } };
}
async function pollStatic() {
  try {
    const out = await staticBody(query);
    if (out.bad) {
      linkNote = `${out.bad} Showing the start instead.`;
      query = null;
      writeUrl();
      return pollStatic();
    }
    lastOk = Date.now();
    const key = `${out.body.recording.index}|${linkNote}`;
    if (key === lastStatic && current) return;
    lastStatic = key;
    current = out.body;
    lastData = Date.now();
    render(current);
  } catch {
    setText($('event'), 'The recording could not be loaded.');
  } finally {
    connection();
  }
}

// ---------------------------------------------------------------- polling

async function poll() {
  if (STATIC) return pollStatic();
  clearTimeout(timer);
  try {
    const q = query?.chapter ? `?chapter=${query.chapter}` : query?.frame ? `?frame=${query.frame}` : '';
    const res = await fetch(`${base}api/view${q}`, { headers: etag ? { 'if-none-match': etag } : {}, cache: 'no-store' });
    if (res.status === 400) {
      const out = await res.json().catch(() => ({}));
      linkNote = `${out.message ?? 'That link does not fit this replay.'} Showing the start instead.`;
      query = null;
      writeUrl();
      etag = null;
      timer = setTimeout(poll, 0);
      return;
    }
    if (res.status !== 304 && !res.ok) throw new Error(String(res.status));
    lastOk = Date.now();
    if (res.status !== 304) {
      etag = res.headers.get('etag');
      current = await res.json();
      lastData = Date.now();
      render(current);
    }
  } catch {
    /* shown by the connection indicator */
  } finally {
    connection();
    clearTimeout(timer);
    timer = setTimeout(poll, 1000);
  }
}

function connection() {
  const el = $('conn');
  if (current?.recording) { app.dataset.conn = 'recorded'; setText(el, 'Saved frames'); return; }
  const offline = Date.now() - lastOk > 3500;
  app.dataset.conn = offline ? 'offline' : 'live';
  const since = lastData ? new Date(lastData).toTimeString().slice(0, 8) : '';
  setText(el, offline ? `Disconnected · data from ${since || 'never'}` : 'Live');
}

// ---------------------------------------------------------------- small DOM helpers

function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
function setHTML(el, html) {
  if (el.__html === html) return false;
  const focus = document.activeElement?.dataset?.focus;
  const inside = focus && el.contains(document.activeElement);
  el.innerHTML = html;
  el.__html = html;
  if (inside) el.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus();
  return true;
}
function show(el, text) { el.hidden = !text; setText(el, text ?? ''); }

// ---------------------------------------------------------------- render

function render(data) {
  const v = data.view;
  if (!v) {
    setText($('title'), 'No dinner yet');
    setText($('event'), 'Paste the dinner chat in WebChat to start.');
    app.dataset.state = 'empty';
    return;
  }
  app.dataset.state = 'ready';
  const d = v.display;
  document.title = `Vigilia · ${v.title}`;
  setText($('title'), v.title);
  const src = $('source');
  setText(src, v.source.label);
  src.className = `chip source ${v.source.kind}${v.source.recorded ? ' recorded' : ''}`;
  setText($('clock'), v.clock.time);
  setText($('clockMode'), v.clock.mode.startsWith('simulated') ? 'simulated' : v.clock.mode);
  $('clockMode').title = `Dinner clock: ${v.clock.mode}. Not the computer's clock.`;

  // Hero: when we eat, what changed, what the host is asked.
  $('serve').dataset.status = d.serve.status;
  setText($('serveCaption'), d.serve.label);
  const big = $('serveTime');
  const parts = d.serve.time.split(' or ');
  big.classList.toggle('multi', parts.length > 1);
  setHTML(big, parts.map((p) => `<span>${esc(p)}</span>`).join('<small>or</small>'));
  setText($('serveNote'), d.serve.note ?? '');
  setText($('event'), [d.event, d.effect].filter(Boolean).join(' '));
  show($('ask'), d.ask);
  show($('cardsLine'), d.cards);
  setHTML($('chips'), d.attention.map((c) => `<span class="chip ${esc(c.kind)}">${esc(c.text)}</span>`).join(''));
  renderOpenClaw(v);

  renderTimeline(v);
  renderDecision(v, data.host);
  renderPeople(v);
  renderProof(v);
  renderTesting(data.host);
  renderRecording(data.recording, v);
  if (app.classList.contains('loading')) requestAnimationFrame(() => requestAnimationFrame(() => app.classList.remove('loading')));
  // For a page around the dashboard (the static demo): which frame is on screen.
  document.dispatchEvent(new CustomEvent('vigilia:render', { detail: { recording: data.recording ?? null, clock: v.clock.time } }));
}

function renderOpenClaw(v) {
  const oc = v.display.openclaw;
  const el = $('ocLine');
  let html;
  if (oc.source === 'none') {
    html = `<span class="tag">OpenClaw</span> <span>${esc(v.source.label)}: no OpenClaw log in this view. Tool calls come from a local runner.</span>`;
  } else {
    // At the moment of the block, the full sentence; afterwards a quiet count of what happened earlier.
    // One shared cause is named; different causes stay generic. Each block's own reason is in "How we know".
    const stale = oc.blockedReason === 'prepared for an outdated plan revision';
    const dup = oc.blockedKind === 'duplicate' && oc.blockedSummary;
    const blocked = !oc.blocked ? ''
      : oc.blockedRecent
        ? dup
          ? ` <b class="oc-blocked">${esc(oc.blockedSummary)} by OpenClaw before ${oc.blocked === 1 ? 'it' : 'they'} ran.</b> <small class="oc-why">${oc.blocked === 1 ? 'It' : 'Each'} had already been delivered.</small>`
          : ` <b class="oc-blocked">OpenClaw blocked ${oc.blocked} ${oc.blockedTool === 'deliver_cue' ? 'delivery ' : ''}attempt${oc.blocked === 1 ? '' : 's'}${stale ? ` ${esc(oc.blockedReason)}` : ''}.</b>`
        : dup
          ? ` <span class="oc-history" title="Blocked by OpenClaw: each had already been delivered.">· ${esc(oc.blockedSummary.replace(/^\S+ /, `${oc.blocked} `))} earlier</span>`
          : ` <span class="oc-history" title="${esc(stale ? `Blocked by OpenClaw: ${oc.blockedReason}.` : 'Blocked by OpenClaw.')}">· ${oc.blocked} ${stale ? 'stale ' : ''}attempt${oc.blocked === 1 ? '' : 's'} blocked earlier</span>`;
    // The static demo keeps one clock on screen, the dinner's: the computer time stays under "How we know".
    const last = STATIC ? `<span>Last action: ${esc(oc.text)}.</span>` : `<span>Last action <b class="num">${esc(oc.at)}</b> <small>computer time</small>: ${esc(oc.text)}.</span>`;
    html = `<span class="tag">OpenClaw</span> ${oc.text ? last : '<span>No action yet.</span>'}${blocked}`;
  }
  el.hidden = false;
  el.dataset.blocked = String(oc.blocked);
  el.dataset.blockedRecent = String(!!oc.blockedRecent);
  setHTML(el, html);
}

// ---------------------------------------------------------------- timeline

const bars = new Map();
const marks = new Map();
let measure = null;
function textWidth(text, el) {
  measure ??= document.createElement('canvas').getContext('2d');
  const cs = getComputedStyle(el);
  measure.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  return measure.measureText(text).width;
}

function previewFor(v) {
  const tl = v.timeline;
  if (!tl || !tl.previews.length || !v.decision) return null;
  const want = picked.get(v.decision.proposalId);
  return tl.previews.find((p) => p.optionId === want) ?? tl.previews[0];
}

function renderTimeline(v) {
  const tl = v.timeline;
  $('tl').hidden = !tl;
  $('tlEmpty').hidden = !!tl;
  if (!tl) return;
  const { start, end } = tl.axis;
  const span = end - start;
  const pct = (m) => ((m - start) / span) * 100;
  const body = $('tlBody');
  body.style.setProperty('--tick', `${(10 / span) * 100}%`);

  // Positions go through the CSSOM: the page's CSP forbids inline style attributes.
  const axis = $('axis');
  const tickKey = tl.axis.ticks.map((t) => t.minute).join(',') + `|${start}|${end}`;
  if (axis.__key !== tickKey) {
    axis.__key = tickKey;
    axis.replaceChildren(...tl.axis.ticks.map((t, i) => {
      const el = document.createElement('span');
      el.className = i === 0 ? 'first' : i === tl.axis.ticks.length - 1 ? 'last' : '';
      el.style.left = `${pct(t.minute)}%`;
      el.textContent = t.label;
      return el;
    }));
  }

  // Lanes keep their elements; only labels and order are refreshed.
  const labels = $('tlLabels');
  const tracks = $('tracks');
  const held = (lane) => tl.bars.filter((b) => b.lane === lane && b.state === 'held').length;
  setHTML(labels, tl.lanes.map((l) => `<div class="lane-label">${esc(l.label)}${held(l.id) ? '<small>on hold</small>' : ''}</div>`).join(''));
  tl.lanes.forEach((l, i) => {
    let lane = tracks.querySelector(`[data-lane="${CSS.escape(l.id)}"]`);
    if (!lane) {
      lane = document.createElement('div');
      lane.className = 'lane';
      lane.dataset.lane = l.id;
      lane.innerHTML = '<div class="row primary"></div><div class="row secondary"></div>';
    }
    // Move only when the order changed: moving a node would cut its bars' transitions.
    if (tracks.children[i] !== lane) tracks.insertBefore(lane, tracks.children[i] ?? null);
  });
  for (const lane of [...tracks.children]) if (!tl.lanes.some((l) => l.id === lane.dataset.lane)) lane.remove();

  const preview = previewFor(v);
  const secondary = preview ? preview.bars.map((b) => ({ ...b, state: 'preview', time: `${preview.optionId === 'auto' ? '' : `${preview.optionId} · `}${b.time}` }))
    : (tl.before?.bars ?? []);
  const wanted = [
    ...tl.bars.map((b) => ({ ...b, row: 'primary' })),
    ...secondary.map((b) => ({ ...b, row: 'secondary', key: `${preview ? 'o' : 'b'}:${b.task}` })),
  ];
  const trackWidth = tracks.clientWidth || 800;
  const seen = new Set();
  for (const b of wanted) {
    seen.add(b.key);
    const left = Math.max(0, pct(b.start));
    const right = Math.min(100, pct(b.end));
    let el = bars.get(b.key);
    const fresh = !el;
    if (fresh) {
      el = document.createElement('div');
      el.innerHTML = '<span class="b-label"></span><span class="b-time"></span>';
      bars.set(b.key, el);
    }
    const row = tracks.querySelector(`[data-lane="${CSS.escape(b.lane)}"] .row.${b.row}`);
    if (row && el.parentElement !== row) row.appendChild(el);
    el.className = `bar c${b.color % 6} s-${b.state}${b.elapsed ? ' elapsed' : ''}${b.start < start ? ' clip-left' : ''}${fresh && !app.classList.contains('loading') ? ' entering' : ''}`;
    el.style.left = `${left}%`;
    el.style.width = `${Math.max(0, right - left)}%`;
    // The longest wording that fits the bar's final width: full name first, then the short display name.
    const room = ((right - left) / 100) * trackWidth - 16;
    const short = b.short ?? b.label;
    const fit = (el, options) => setText(el, options.find((t) => textWidth(t, el) <= room) ?? options.at(-1));
    if (b.row === 'secondary') fit(el.children[0], [short, '']);
    else if (b.state === 'held') fit(el.children[0], [`${b.label} · on hold`, `${short} · on hold`, short, '']);
    else fit(el.children[0], [b.label, short, '']);
    const who = b.cook && b.row === 'primary' ? ` · ${b.cook}` : '';
    const tail = b.elapsed ? ['past planned end', 'past end'] : b.state === 'started' ? ['under way'] : b.state === 'unknown' ? ['not confirmed'] : [];
    fit(el.children[1], [
      ...tail.map((x) => `${b.time}${who} · ${x}`), ...tail.map((x) => `${b.time} · ${x}`), `${b.time}${who}`, b.time,
    ]);
    el.style.paddingLeft = '';
    el.title = `${b.label}${b.cook ? ` (${b.cook})` : ''}: ${b.time}${b.state === 'held' ? ', on hold' : ''}${b.elapsed ? '. The planned end has passed and nobody has marked it done.' : ''}`;
    el.setAttribute('aria-label', el.title);
    if (fresh) requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('entering')));
  }
  for (const [key, el] of bars) {
    if (seen.has(key)) continue;
    bars.delete(key);
    el.classList.add('entering');
    setTimeout(() => el.remove(), 380);
  }
  // A held bar under a running one writes "On hold" only in the part still visible.
  for (const b of tl.bars.filter((x) => x.state === 'held')) {
    const el = bars.get(b.key);
    const covering = tl.bars.filter((o) => o !== b && o.lane === b.lane && o.state !== 'held' && o.start < b.end && b.start < o.end);
    const coveredTo = covering.length ? Math.max(...covering.map((o) => Math.min(o.end, b.end))) : b.start;
    el.classList.toggle('covered', covering.length > 0);
    el.classList.toggle('hidden-label', b.end - coveredTo < 7);
    el.style.paddingLeft = covering.length ? `calc(${((coveredTo - Math.max(b.start, start)) / span) * 100}% + 6px)` : '';
    if (covering.length) setText(el.children[0], 'On hold');
  }

  // Changeovers, service times, preview times and now. Lines sit behind the bars;
  // their labels sit in rows of their own above and below the lanes.
  const want = new Map();
  tl.changeovers.forEach((c, i) => want.set(`co:${c.lane}:${i}`, { lane: c.lane, cls: 'co', left: pct(c.start), width: pct(c.end) - pct(c.start), title: c.label }));
  for (const c of tl.courses) want.set(`course:${c.label}`, { cls: 'm course', left: pct(c.minute), text: `Serving · ${c.label}` });
  for (const c of preview?.courses ?? []) want.set(`pcourse:${c.minute}`, { cls: 'm preview', left: pct(c.minute), text: `${preview.optionId === 'auto' ? '' : `If ${preview.optionId}: `}${c.label} ${c.time}` });
  if (v.clock.now >= start && v.clock.now <= end) want.set('now', { cls: 'm now', left: pct(v.clock.now), text: v.clock.time });
  $('tl').classList.toggle('has-preview', !!preview?.courses.length);
  for (const [key, m] of want) {
    let el = marks.get(key);
    if (!el) { el = document.createElement('div'); marks.set(key, el); }
    const parent = m.lane ? tracks.querySelector(`[data-lane="${CSS.escape(m.lane)}"] .row.primary`)?.parentElement : $('markers');
    if (parent && el.parentElement !== parent) parent.appendChild(el);
    el.className = m.cls;
    el.style.left = `${m.left}%`;
    if (m.width !== undefined) el.style.width = `${m.width}%`;
    if (m.title) el.title = m.title;
    setHTML(el, m.text ? `<span>${esc(m.text)}</span>` : '');
    // A label that would run past the right edge hangs to the left of its line instead.
    if (m.text && !m.lane && el.firstChild) {
      const room = ((100 - m.left) / 100) * trackWidth;
      el.classList.toggle('right', textWidth(m.text, el.firstChild) + 10 > room);
    }
  }
  for (const [key, el] of marks) if (!want.has(key)) { el.remove(); marks.delete(key); }

  // Legend: only what the timeline shows.
  const items = [];
  const has = (s) => tl.bars.some((b) => b.state === s);
  // In the static demo one swatch per state would suggest the ochre means "confirmed": colour names the task there.
  items.push(STATIC ? '<span><i class="k-tasks"></i>Color identifies the task</span>' : `<span><i class="k-plan"></i>${v.planRevision ? 'Confirmed plan' : 'Proposed plan'}</span>`);
  if (has('started')) items.push('<span><i class="k-under"></i>Under way</span>');
  if (tl.bars.some((b) => b.elapsed)) items.push('<span><i class="k-elapsed"></i>Past planned end, not marked done</span>');
  if (has('held')) items.push('<span><i class="k-hold"></i>On hold</span>');
  if (preview) items.push(`<span><i class="k-preview"></i>${preview.optionId === 'auto' ? 'Reorder' : `Previewing ${esc(preview.optionId)}`}</span>`);
  else if (tl.before) items.push('<span><i class="k-before"></i>Where it was before</span>');
  for (const label of [...new Set(tl.changeovers.map((c) => c.label))]) items.push(`<span><i class="k-switch"></i>${esc(label)}</span>`);
  items.push('<span><i class="k-serve"></i>Serving</span>');
  setHTML($('legend'), items.join(''));
}
new ResizeObserver(() => { if (current?.view) renderTimeline(current.view); }).observe($('tracks'));

// ---------------------------------------------------------------- decision

function renderDecision(v, host) {
  const d = v.decision;
  const canChoose = !!host?.canApprove;
  setText($('decTitle'), d ? (d.kind === 'setup' ? 'Confirm the plan' : d.kind === 'standing-order' ? 'Reorder' : 'The host decides') : v.hold ? 'On hold' : 'Host decision');
  let html = '';
  if (!d) {
    if (v.hold) html += `<p class="held-note">Since ${esc(v.hold.since)}: ${esc(v.hold.reason)}.</p><p class="lead">On hold: ${esc(v.hold.tasks.join(', ') || 'nothing')}. Everything else continues. The host tells the agent what to change.</p>`;
    else html += '<p class="lead">Nothing to decide right now.</p>';
    if (v.lastCommit?.by === 'standing-order') html += `<p class="note">At ${esc(v.lastCommit.time)} the agent reordered tasks under the standing orders: same times, same cooks, so the host did not need to approve.</p>`;
    if (v.lastChoice) html += `<div class="opt chosen"><div class="letter">${esc(v.lastChoice.option)}</div><div class="o-title">${esc(v.lastChoice.title)}</div><div class="o-meta">Approved on the host's console at ${esc(v.lastChoice.time)}.</div><div class="o-state">Chosen</div></div>`;
  } else {
    html += `<p class="lead">${esc(v.display.lead ?? '')}</p>`;
    const preview = previewFor(v);
    for (const o of d.options) {
      const od = v.display.options.find((x) => x.id === o.id) ?? {};
      const consent = host?.consent?.[o.id];
      const actions = [];
      if (d.kind === 'host-choice' && od.canPreview) {
        const on = preview?.optionId === o.id;
        actions.push(`<button type="button" class="quiet${on ? ' on' : ''}" data-preview="${esc(o.id)}" data-focus="preview-${esc(o.id)}" aria-pressed="${on}">${on ? `Previewing ${esc(o.id)}` : `Preview ${esc(o.id)}`}</button>`);
      }
      if (canChoose && d.kind !== 'standing-order' && (o.state === 'open' || o.state === 'needs-answer')) {
        const label = d.kind === 'setup' ? 'Confirm the plan' : `Approve ${o.id}`;
        const off = o.state !== 'open' || !consent || pending;
        actions.push(`<button type="button" class="primary" data-choose="${esc(o.id)}" data-focus="choose-${esc(o.id)}"${off ? ' disabled' : ''}${o.state === 'needs-answer' ? ` aria-describedby="why-${esc(o.id)}"` : ''}>${esc(label)}</button>`);
      }
      const gate = o.state === 'needs-answer' ? `<div class="o-gate">${canChoose ? `Approve ${esc(o.id)} stays off` : `${esc(o.id)} cannot be approved`} until ${esc(od.waitingFor ?? 'someone')} answers.</div>` : '';
      html += `<div class="opt ${esc(o.state)}${preview?.optionId === o.id && d.kind === 'host-choice' ? ' previewing' : ''}" data-option="${esc(o.id)}">
        <div class="letter">${esc(o.id === 'setup' ? '✓' : o.id === 'auto' ? '↻' : o.id)}</div>
        <div class="o-title">${esc(o.title)}</div>
        ${od.needs ? `<div class="o-meta">${esc(od.needs)}</div>` : ''}
        ${od.why ? `<div class="o-why" id="why-${esc(o.id)}">${esc(od.why)}</div>` : ''}
        ${gate}
        <div class="o-state">${esc(od.status ?? o.state)}</div>
        ${actions.length ? `<div class="o-actions">${actions.join('')}</div>` : ''}
      </div>`;
    }
    if (d.dependencies.length) html += `<details class="dep-box"${depsOpen ? ' open' : ''}><summary class="note">${d.dependencies.length} dependencies to check</summary><ul class="deps">${d.dependencies.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`;
    if (!canChoose && d.kind !== 'standing-order') html += '<p class="note">Approval happens only on the host\'s private console. This page cannot approve anything.</p>';
  }
  setHTML($('decBody'), html);
}
let depsOpen = false;
document.addEventListener('toggle', (e) => { if (e.target.classList?.contains('dep-box')) depsOpen = e.target.open; }, true);

$('decBody').addEventListener('click', async (e) => {
  const prev = e.target.closest('[data-preview]');
  if (prev && current?.view?.decision) {
    picked.set(current.view.decision.proposalId, prev.dataset.preview);
    render(current);
    return;
  }
  const btn = e.target.closest('[data-choose]');
  if (!btn || btn.disabled || pending) return;
  const consent = current?.host?.consent?.[btn.dataset.choose];
  if (!consent) return;
  pending = true;
  for (const b of document.querySelectorAll('[data-choose]')) b.disabled = true;
  result($('decResult'), 'Sending the choice…', '');
  try {
    const out = await post('approve', consent);
    result($('decResult'), out.ok ? out.message : explain(out), out.ok ? 'good' : 'bad');
  } finally {
    pending = false;
    etag = null;
    poll();
  }
});

function explain(out) {
  if (out.code === 'consent_reused') return 'Already applied: this choice was used once.';
  if (['stale_consent', 'stale_revision', 'stale_proposal', 'stale_draft', 'option_unavailable'].includes(out.code)) return `Not applied: the situation changed before the choice arrived. ${out.message}`;
  return `Not applied: ${out.message}`;
}

async function post(action, body) {
  if (STATIC) return { ok: false, code: 'read_only', message: 'This page is a static recording. Nothing can be changed or sent from it.' };
  try {
    const res = await fetch(`${base}api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return await res.json();
  } catch {
    return { ok: false, code: 'offline', message: 'The dashboard server did not answer. Nothing was sent.' };
  }
}

function result(el, text, kind) {
  el.textContent = text;
  el.className = `result ${kind}`;
}

// ---------------------------------------------------------------- people

function renderPeople(v) {
  const html = v.people.map((p) => {
    const tag = !p.card ? '<span class="p-tag same">No card yet</span>'
      : p.pending.includes('card') ? '<span class="p-tag due">New card due</span>'
        : p.unchangedSince ? `<span class="p-tag same">Plan unchanged since ${esc(p.unchangedSince)}</span>`
          : p.change === 'plan-update' ? `<span class="p-tag update">New plan · ${esc(p.card.time)}</span>`
            : p.change === 'status' ? `<span class="p-tag same">Progress noted · ${esc(p.card.time)}</span>`
              : `<span class="p-tag first">First card · ${esc(p.card.time)}</span>`;
    const showDiff = p.change === 'plan-update' && !p.unchangedSince;
    const lines = p.lines.map((l) => {
      const changed = showDiff && (l.before !== undefined || l.isNew);
      const state = l.hold ? '' : l.elapsed ? '<em>past planned end, not marked done</em>' : l.underway ? '<em>under way</em>' : '';
      const value = l.hold ? 'On hold' : l.value;
      return `<li class="${changed ? 'changed' : ''}${l.hold ? ' hold' : ''}${l.elapsed ? ' elapsed' : ''}"${l.hold ? ` title="${esc(l.value)}"` : ''}><span class="l">${esc(l.label || l.value)}</span><span class="v">${changed && l.before !== undefined ? `<del>${esc(l.before)}</del>` : ''}${l.label ? esc(value) : ''}</span>${state ? `<span class="s">${state}</span>` : ''}</li>`;
    }).join('');
    const n = p.notices[0];
    let notice = '';
    if (n?.kind === 'reminder') notice = `<div class="notice reminder"><b>Reminder · ${esc(n.time)}</b>${esc(n.text)}</div>`;
    else if (n?.answered) notice = `<div class="notice answered"><b>Asked ${esc(n.time)} · answered</b>${esc(upper(n.answered.text))}${n.answered.quote ? ` <span class="q">“${esc(n.answered.quote)}”</span>` : ''}</div>`;
    else if (n) notice = `<div class="notice question"><b>Question · ${esc(n.time)} · no answer yet</b>${esc(n.text)}</div>`;
    const pend = p.pending.length ? `<div class="pending">${esc(p.pending.map((k) => ({ card: 'New card', question: 'Question', reminder: 'Reminder' })[k]).join(', '))} due, not delivered yet</div>` : '';
    return `<article class="person ${showDiff ? 'plan-update' : ''}" data-person="${esc(p.id)}"><h3>${esc(p.name)} ${tag}</h3>${lines ? `<ul>${lines}</ul>` : `<div class="none">${esc(p.tasks.join(', ') || 'No tasks')}</div>`}${notice}${pend}</article>`;
  }).join('');
  setHTML($('people'), html || '<p class="note">No cooks with tasks yet.</p>');
}
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------------------------------------------------------------- proof

function renderProof(v) {
  const pr = v.proof;
  const oc = v.display.openclaw;
  setText($('proofSummary'), `store version ${v.version} · plan revision ${v.planRevision} · ${pr.deliveries.length} local deliveries${oc.blocked ? ` · ${oc.blocked} blocked` : ''}`);
  const rows = (xs, f) => xs.length ? `<table>${xs.map(f).join('')}</table>` : '<p class="src">None yet.</p>';
  const blocked = (pr.observed ?? []).filter((o) => o.kind === 'hook' && o.blocked);
  // Who a blocked delivery was for is known only when its logged reason names the action ("Action card:bea:4:… was …").
  const forWhom = blocked.map((o) => /^Action [a-z]+:([a-z]+):/.exec(o.reason ?? '')?.[1]);
  const whoNote = forWhom.length && forWhom.every(Boolean)
    ? `Each logged reason names its card: ${forWhom.map((w) => `${upper(w)}'s`).join(', then ')}.`
    : 'The log does not say who the blocked deliveries were for.';
  const blockedBox = blocked.length ? `<div class="blocked-box"><b>${blocked.length} ${blocked.length === 1 ? 'attempt' : 'attempts'} blocked by OpenClaw's <code>before_tool_call</code> hook</b>${blocked.map((o) => `<div><span class="num">${esc(o.at)}</span> computer time · ${esc(o.tool)}${o.trigger ? ` · ${esc(o.trigger === 'cron' ? 'scheduled wake' : o.trigger === 'user' ? 'chat turn' : o.trigger)}` : ''} · ${o.reason ? `${esc(o.reason)} <small>(from ${esc(o.reasonSource ?? 'plugin log')})</small>` : '<small>no reason in this record</small>'}</div>`).join('')}<small>${esc(whoNote)}</small></div>` : '';
  const observed = pr.observed === null
    ? `<p class="src">None in this view. ${esc(v.source.label)}: every tool call here came from the local scene runner or a local command, not from OpenClaw.</p>`
    : `<p class="src">From the plugin's own log inside the Gateway process. Times are the computer's clock, not the dinner clock. Trigger is what OpenClaw reported to the hook.</p>${blockedBox}${rows(pr.observed.slice().reverse(), (o) => `<tr class="${o.kind === 'hook' && o.blocked ? 'blocked' : ''}"><td class="t">${esc(o.at)}</td><td>${esc(o.kind === 'hook' ? `hook before ${o.tool}` : o.tool)}</td><td>${esc(o.kind === 'hook' ? `${o.blocked ? 'BLOCKED' : 'allowed'}${o.trigger ? ` · ${o.trigger}` : ''}` : o.ok ? 'ok' : 'refused')}</td></tr>`)}`;
  const html = `
    <section><h3>Facts recorded <small>dinner clock</small></h3><p class="src">Names are claimed by the message, not verified.</p>${rows(pr.facts.slice().reverse(), (f) => `<tr><td class="t">${esc(f.time)}</td><td>${esc(f.text)}${f.quote ? `<br><span class="dim">“${esc(f.quote)}”</span>` : ''}</td></tr>`)}</section>
    <section><h3>Delivered to local cards <small>dinner clock</small></h3><p class="src">Written by <code>deliver_cue</code> after rechecking revision, recipient and uniqueness.</p>${rows(pr.deliveries.slice().reverse(), (d) => `<tr><td class="t">${esc(d.time)}</td><td>${esc(d.recipient)} · ${esc(d.kind)} · rev ${d.revision}<br><code>${esc(d.actionId)}</code></td></tr>`)}</section>
    <section><h3>Host consent <small>dinner clock</small></h3><p class="src">Bound to proposal, option and facts revision; single use.</p>${rows(pr.consents.slice().reverse(), (c) => `<tr><td class="t">${esc(c.time)}</td><td>Option ${esc(c.option)} · ${esc(c.via)}<br><code>${esc(c.proposal)}</code></td></tr>`)}</section>
    <section class="${blocked.length ? 'has-blocks' : ''}"><h3>Plugin calls observed <small>computer time</small></h3>${observed}</section>
    <section><h3>Engine events <small>dinner clock</small></h3><p class="src">Every stored version, newest first.</p>${rows(pr.events.slice().reverse(), (e) => `<tr><td class="t">v${e.version} ${esc(e.time)}</td><td><b>${esc(e.kind)}</b> ${esc(e.text)}</td></tr>`)}</section>`;
  const body = $('proofBody');
  const top = body.scrollTop;
  if (setHTML(body, html)) body.scrollTop = top;
}

// ---------------------------------------------------------------- host test controls

function renderTesting(host) {
  const box = $('testing');
  box.hidden = !host;
  if (!host) return;
  const s = host.scenes;
  $('sceneRow').hidden = !s;
  if (s) {
    setText($('sceneNow'), s.last ? `${s.index} of ${s.count} · ${s.last.at} ${s.last.title}` : `0 of ${s.count}`);
    setText($('sceneNext'), s.blocked ? s.blocked : s.next ? `Next: ${s.next.at} ${s.next.title}` : '');
    $('sceneNextBtn').disabled = !!s.blocked;
    setHTML($('sceneLog'), (s.last?.log ?? []).map((l) => `<li>${esc(l)}</li>`).join(''));
  }
  const input = $('clockInput');
  if (host.clock && document.activeElement !== input) input.placeholder = host.clock.time;
}

$('sceneNextBtn').addEventListener('click', async () => {
  const btn = $('sceneNextBtn');
  btn.disabled = true;
  const out = await post('scene', { action: 'next' });
  result($('testResult'), out.message, out.ok ? 'good' : 'bad');
  etag = null;
  poll();
});
$('sceneRestart').addEventListener('click', async () => {
  const out = await post('scene', { action: 'restart' });
  result($('testResult'), out.message, out.ok ? 'good' : 'bad');
  result($('decResult'), '', '');
  etag = null;
  poll();
});
$('clockForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('clockInput');
  const out = await post('clock', { now: input.value.trim() });
  result($('testResult'), out.message, out.ok ? 'good' : 'bad');
  if (out.ok) input.value = '';
  etag = null;
  poll();
});

// ---------------------------------------------------------------- replay

function renderRecording(rec, v) {
  const box = $('recording');
  box.hidden = !rec;
  if (!rec) return;
  const ch = rec.chapters;
  const c = rec.chapter ? ch[rec.chapter - 1] : null;
  app.dataset.chapter = rec.atChapter ? String(rec.chapter) : '';
  setText($('chapterTag'), rec.atChapter ? `Chapter ${c.n} of ${ch.length} · dinner clock ${v.clock.time}` : `${c ? `After chapter ${c.n}` : 'Before chapter 1'} · frame ${rec.index} of ${rec.count} · dinner clock ${v.clock.time}`);
  setText($('chapterTitle'), rec.atChapter ? c.title : c ? `${c.title} (moment in between)` : 'Before the first chapter');
  $('rpPrev').disabled = !c || (rec.atChapter && c.n === 1);
  $('rpNext').disabled = !!c && c.n === ch.length && rec.index >= c.frame;
  // Titles of chapters still ahead stay hidden, so the list does not give the ending away.
  const reached = c ? c.n : 0;
  // The static demo shows the current title once, above; the list is compact (number and time),
  // with each title in the button's accessible name once reached.
  setHTML($('chapterList'), ch.map((x) => STATIC
    ? `<li><button type="button" class="quiet ch-pill${x.n > reached ? ' ahead' : ''}" data-chapter="${x.n}" data-focus="chapter-${x.n}" aria-label="Chapter ${x.n}, ${esc(x.clock)}${x.n > reached ? '' : `: ${esc(x.title)}`}"${rec.atChapter && x.n === c.n ? ' aria-current="step"' : ''}><b class="num">${x.n}</b><span class="num ch-time">${esc(x.clock)}</span></button></li>`
    : `<li><button type="button" class="quiet${x.n > reached ? ' ahead' : ''}" data-chapter="${x.n}" data-focus="chapter-${x.n}"${rec.atChapter && x.n === c.n ? ' aria-current="step"' : ''}><b class="num">${esc(x.clock)}</b> ${x.n > reached ? `Chapter ${x.n}` : esc(x.title)}</button></li>`).join(''));
  setText($('frameNow'), `All frames · frame ${rec.index} of ${rec.count}`);
  $('framePrev').disabled = rec.index <= 1;
  $('frameNext').disabled = rec.index >= rec.count;
  setText($('rpNote'), linkNote);
  // Play moves to the next chapter after a pause and stops on the last one.
  clearTimeout(playTimer);
  if (playing) {
    if (rec.atChapter && c.n === ch.length) setPlaying(false, true);
    else playTimer = setTimeout(() => goChapter(+1, true), dwell);
  }
}

function setPlaying(on, ended = false) {
  playing = on;
  if (!on) clearTimeout(playTimer);
  const b = $('rpPlay');
  b.textContent = on ? 'Pause' : 'Play';
  b.setAttribute('aria-pressed', String(on));
  app.dataset.playing = on ? 'yes' : ended ? 'ended' : 'no';
}

function go(q, fromPlay = false) {
  if (!fromPlay) setPlaying(false);
  linkNote = '';
  query = q;
  writeUrl();
  etag = null;
  poll();
}
function goChapter(d, fromPlay = false) {
  const rec = current?.recording;
  if (!rec) return;
  const c = rec.chapter ?? 0;
  const target = d < 0 ? (rec.atChapter ? c - 1 : c) : c + 1;
  if (target < 1 || target > rec.chapters.length) { if (fromPlay) setPlaying(false, true); return; }
  go({ chapter: target }, fromPlay);
}
function goFrame(n) {
  const rec = current?.recording;
  if (!rec) return;
  go({ frame: Math.min(rec.count, Math.max(1, n)) });
}

$('rpPrev').addEventListener('click', () => goChapter(-1));
$('rpNext').addEventListener('click', () => goChapter(+1));
$('rpRestart').addEventListener('click', () => { const was = playing; go({ chapter: 1 }, was); });
$('rpPlay').addEventListener('click', () => {
  const rec = current?.recording;
  if (!rec) return;
  if (playing) { setPlaying(false); return; }
  setPlaying(true);
  const last = rec.atChapter && rec.chapter === rec.chapters.length;
  if (last) go({ chapter: 1 }, true);
  else renderRecording(rec, current.view);
});
$('chapterList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-chapter]');
  if (b) go({ chapter: Number(b.dataset.chapter) });
});
$('framePrev').addEventListener('click', () => goFrame((current?.recording?.index ?? 1) - 1));
$('frameNext').addEventListener('click', () => goFrame((current?.recording?.index ?? 1) + 1));
$('frameInput').addEventListener('change', (e) => {
  const n = strictInt(e.target.value.trim());
  if (n) goFrame(n);
  else setText($('rpNote'), 'Type a frame number.');
  e.target.value = '';
});
document.addEventListener('keydown', (e) => {
  if (!current?.recording || e.target.closest('input,textarea,select') || app.closest('[hidden]')) return;
  if (e.key === 'ArrowRight') { e.preventDefault(); if (e.shiftKey) goFrame(current.recording.index + 1); else goChapter(+1); }
  if (e.key === 'ArrowLeft') { e.preventDefault(); if (e.shiftKey) goFrame(current.recording.index - 1); else goChapter(-1); }
  if ((e.key === ' ' || e.key === 'k') && !e.target.closest('button,summary')) { e.preventDefault(); $('rpPlay').click(); }
});

// ---------------------------------------------------------------- motion

const motion = $('motion');
function setMotion(reduced) {
  app.classList.toggle('reduced', reduced);
  motion.setAttribute('aria-pressed', String(reduced));
  motion.textContent = reduced ? 'Motion reduced' : 'Reduce motion';
}
setMotion(localStorage.getItem('vigilia-motion') === 'reduced' || params.get('motion') === 'reduced');
motion.addEventListener('click', () => {
  const next = !app.classList.contains('reduced');
  localStorage.setItem('vigilia-motion', next ? 'reduced' : 'full');
  setMotion(next);
});

app.classList.add('loading');
if (params.get('play') === '1') setPlaying(true);
if (linkNote) writeUrl();
poll();
