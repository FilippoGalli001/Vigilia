// Vigilia static demo: the page around the dashboard. Two modes, one page.
//
// - Watch the real run: app.js renders the recorded frames (read from
//   data/run.json, already presented at build time). This file adds the
//   Telegram transcript of each chapter, from data/story.json, built from the
//   run's transcribed inputs and relay ledger.
// - Try a delay: the plugin's own scheduling engine, built for the browser
//   (engine/*.js, types stripped from src/*.ts), answers "how late can Sam be?"
//
// No network beyond files next to this page, no storage of anything but the
// reduce-motion choice app.js already keeps, nothing sent anywhere.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------------------------------------------------------------- modes

const tabs = [$('tabRun'), $('tabDelay')];
const panels = { tabRun: $('runPanel'), tabDelay: $('delayPanel') };
const modeOf = (tab) => (tab.id === 'tabDelay' ? 'delay' : 'run');

function setMode(mode, { focus = false, push = true } = {}) {
  for (const t of tabs) {
    const on = modeOf(t) === mode;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    panels[t.id].hidden = !on;
    if (on && focus) t.focus();
  }
  document.body.dataset.mode = mode;
  if (mode === 'delay') {
    // A replay playing in the hidden tab would keep moving: pause it.
    if ($('rpPlay').getAttribute('aria-pressed') === 'true') $('rpPlay').click();
    startDelay();
  }
  if (push) {
    const p = new URLSearchParams(location.search);
    if (mode === 'delay') p.set('mode', 'delay'); else p.delete('mode');
    const s = p.toString();
    history.replaceState(null, '', `${location.pathname}${s ? `?${s}` : ''}`);
  }
}
for (const t of tabs) {
  t.addEventListener('click', () => setMode(modeOf(t)));
  t.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(t);
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length]
      : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs.at(-1) : null;
    if (!next) return;
    // The replay also listens for arrow keys on the page: these belong to the tabs.
    e.preventDefault();
    e.stopPropagation();
    setMode(modeOf(next), { focus: true });
  });
}

// ---------------------------------------------------------------- the run's transcript

let story = null;
let lastRec = null;
const storyReady = fetch('data/story.json', { cache: 'force-cache' }).then((r) => r.json()).then((s) => {
  story = s;
  $('limitsList').innerHTML = s.limits.map((l) => `<li>${esc(l)}</li>`).join('');
  $('limitsSource').textContent = `Source: ${s.run}/README.md, outbox.json and plugin-log-excerpt.jsonl, in the plugin's repository.`;
  $('buildNote').textContent = `Built from ${s.run} · ${s.frames} frames · engine from src/ at build time.`;
  if (lastRec) renderTranscript(lastRec);
}).catch(() => { $('trBody').textContent = 'The transcript could not be loaded.'; });

document.addEventListener('vigilia:render', (e) => {
  lastRec = e.detail.recording;
  if (story && lastRec) renderTranscript(lastRec);
});

const KIND = {
  telegram: (b) => `Telegram · ${esc(b.input.topic)} topic`,
  host: () => 'Host console',
  wake: () => 'OpenClaw · scheduled wake',
  observed: () => 'OpenClaw · plugin log',
  webchat: () => 'WebChat · setup',
};
const STATUS = { accepted: 'Confirmed', uncertain: 'Uncertain, not resent' };
let detailsOpen = false; // the visitor's choice survives chapter changes

// "{cook cards}" in a summary links to the cooks' cards, without changing chapter.
const linked = (text) => esc(text).replace(/\{([^}]+)\}/, '<a href="#cooks" class="tr-link" data-jump="cooks">$1</a>');

function inputHtml(b) {
  const i = b.input;
  const head = `<div class="tr-k">${KIND[i.kind](b)}</div>`;
  if (i.kind === 'telegram') return `${head}<p class="tr-bubble"><b>${esc(i.role)}:</b> ${esc(i.said)}</p>`;
  if (i.kind === 'host') return `${head}<p class="tr-text tr-console">${esc(i.text)}</p>`;
  return `${head}<p class="tr-text">${esc(i.text)}</p>`;
}

function relayHtml(b) {
  if (!b.relay?.length) return `<p class="tr-text dim">${esc(b.telegram ?? 'No bot message.')}</p>`;
  return `<ul class="tr-msgs">${b.relay.map((m) => `<li class="tr-msg">
      <div class="tr-to"><span>To ${esc(m.topic)}’s topic</span> <span class="tr-status ${m.status}">${STATUS[m.status]}</span></div>
      <p class="tr-bubble bot">${esc(m.text)}</p>
    </li>`).join('')}</ul>`;
}

function detailsHtml(b) {
  const i = b.input;
  const lines = [esc(b.detail)];
  if (i.kind === 'telegram') lines.push(`Typed by the test account, playing ${esc(i.role)}, with a mention of the bot.${i.aside ? ` ${esc(i.aside)}` : ''}`);
  for (const m of b.relay ?? []) {
    lines.push(`To ${esc(m.topic)}, plan revision ${m.planRevision}: claimed by the relay after the decision; OpenClaw's message CLI answered ${m.seconds} s later. ${m.status === 'accepted'
      ? 'Confirmed by its answer: message id, chat and topic.'
      : 'Its answer was not read as a send at the time: recorded as uncertain and not resent.'} Seen by the test account in that topic.`);
  }
  const chat = i.kind === 'webchat' ? `<p class="tr-k">The group chat pasted in WebChat</p><pre>${esc(i.chat)}</pre>` : '';
  return `<details class="tr-more"${detailsOpen ? ' open' : ''}><summary>Details</summary><ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>${chat}</details>`;
}

function beatHtml(b) {
  return `<div class="tr-step tr-in">${inputHtml(b)}</div>
    <div class="tr-step tr-do"><div class="tr-k">What happened</div><p class="tr-text tr-sum">${linked(b.summary)}</p></div>
    <div class="tr-step tr-out"><div class="tr-k">On Telegram</div>${relayHtml(b)}</div>
    ${detailsHtml(b)}`;
}

function renderTranscript(rec) {
  const body = $('trBody');
  const when = $('trWhen');
  const tail = story.tail;
  let html;
  if (rec.index >= tail.from) {
    when.textContent = 'After the finale';
    html = beatHtml({ input: { kind: 'wake', text: 'Scheduled wakes, 19:50 to 20:00.' }, summary: tail.summary, detail: tail.text, telegram: 'No bot message: the cap of seven was reached.' });
  } else if (!rec.chapter) {
    when.textContent = 'Before chapter 1';
    html = beatHtml(story.setup);
  } else {
    const b = story.chapters[rec.chapter - 1];
    when.textContent = rec.atChapter ? `Chapter ${rec.chapter} of ${story.chapters.length}` : `After chapter ${rec.chapter}`;
    html = beatHtml(b);
  }
  if (body.__html !== html) { body.innerHTML = html; body.__html = html; }
  body.closest('.transcript').classList.toggle('between', !rec.atChapter);
}

$('trBody').addEventListener('toggle', (e) => { if (e.target.matches('.tr-more')) detailsOpen = e.target.open; }, true);

// The link to the cook cards, and the way back to the story: same chapter, focus where the eye goes.
document.addEventListener('click', (e) => {
  const a = e.target.closest('[data-jump]');
  if (!a) return;
  e.preventDefault();
  const to = $(a.dataset.jump);
  if (to.tagName === 'DETAILS') to.open = true;
  const reduced = $('app').classList.contains('reduced') || matchMedia('(prefers-reduced-motion: reduce)').matches;
  to.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
  (to.tagName === 'DETAILS' ? to.querySelector('summary') : to).focus({ preventScroll: true });
});

$('tailBtn').addEventListener('click', async () => {
  await storyReady;
  const input = $('frameInput');
  input.value = String(story.tail.from);
  input.dispatchEvent(new Event('change'));
});

// ---------------------------------------------------------------- try a delay

let engine = null;
let delay = 0;
let picked = 'A';
const cache = new Map();

async function startDelay() {
  if (engine) return;
  try {
    const [scenario, clock] = await Promise.all([import('./engine/scenario.js'), import('./engine/clock.js')]);
    const spec = scenario.exampleSpec();
    engine = { scenario, spec, at: (m) => clock.clockLabel(spec.origin, m) };
  } catch {
    $('dlVerdictHead').textContent = 'The scheduling engine could not be loaded in this browser.';
    return;
  }
  bands();
  const want = Number(new URLSearchParams(location.search).get('late'));
  show(Number.isInteger(want) && want >= 0 && want <= 30 ? want : 0);
}

const outcome = (d) => {
  if (!cache.has(d)) cache.set(d, engine.scenario.delayOutcome(d));
  return cache.get(d);
};

const EFFECT = {
  none: { tag: 'No change', band: 'No change', cls: 'none' },
  'standing-order': { tag: 'Reorder within the standing orders', band: 'Reorder', cls: 'reorder' },
  'host-choice': { tag: 'The host decides', band: 'Host decides', cls: 'host' },
  infeasible: { tag: 'Nothing fits', band: 'Nothing fits', cls: 'host' },
};

// The coloured bands under the slider come from the engine itself, one answer per minute.
function bands() {
  const runs = [];
  for (let d = 0; d <= 30; d++) {
    const e = outcome(d).effect;
    if (runs.at(-1)?.effect === e) runs.at(-1).to = d; else runs.push({ effect: e, from: d, to: d });
  }
  const el = $('dlBands');
  el.replaceChildren(...runs.map((r) => {
    const s = document.createElement('span');
    s.className = `dl-band ${EFFECT[r.effect].cls}`;
    s.style.flexGrow = String(r.to - r.from + 1);
    s.innerHTML = `<b class="num">${r.from}–${r.to}</b> <span>${EFFECT[r.effect].band}</span>`;
    return s;
  }));
}

function show(d, { quiet = false } = {}) {
  delay = Math.max(0, Math.min(30, d));
  const range = $('dlRange');
  range.value = String(delay);
  const o = outcome(delay);
  const at = engine.at;
  const arrive = 20 + delay;
  range.setAttribute('aria-valuetext', `${delay} minutes late: ${EFFECT[o.effect].tag}`);
  $('dlNow').textContent = delay === 0 ? 'On time' : `${delay} min`;
  $('dlArrive').textContent = `The tart reaches the kitchen at ${at(arrive)}.`;
  $('dlMinus').disabled = delay === 0;
  $('dlPlus').disabled = delay === 30;
  if (!quiet && document.body.dataset.mode === 'delay') {
    const p = new URLSearchParams(location.search);
    if (delay) p.set('late', String(delay)); else p.delete('late');
    history.replaceState(null, '', `${location.pathname}?${p.toString()}`.replace(/\?$/, ''));
  }

  if (o.effect !== 'host-choice') picked = 'A';
  const chosen = o.effect === 'host-choice' ? o.options.find((x) => x.id === picked) ?? o.options[0] : o.options[0] ?? null;
  const after = chosen ?? o.before;
  const verdict = $('dlVerdict');
  verdict.dataset.effect = EFFECT[o.effect].cls;
  $('dlEffect').textContent = EFFECT[o.effect].tag;
  const before = o.before.placements;
  if (o.effect === 'none') {
    $('dlVerdictHead').textContent = 'Nothing changes.';
    $('dlDetail').textContent = `The tart arrives at ${at(arrive)}, in time to go in at ${at(before.tart[0])}. Same plan, same cards, no message.`;
  } else if (o.effect === 'standing-order') {
    const by = chosen.binding.map(mustStart).join('; ');
    $('dlVerdictHead').textContent = 'Same dinner time, new oven order.';
    $('dlDetail').textContent = `The tart arrives at ${at(arrive)}, too late for ${at(before.tart[0])}. The rolls go first and the tart bakes ${at(after.placements.tart[0])}–${at(after.placements.tart[1])}: ${chosen.summary.toLowerCase()}. No approval needed: the same course times and cooks are within the standing orders.${by ? ` ${by}.` : ''}${delay === 20 ? ' At 20 minutes this is the reorder of the recorded run.' : ''}`;
  } else if (o.effect === 'host-choice') {
    $('dlVerdictHead').textContent = 'Dinner at 20:00 together no longer works.';
    $('dlDetail').textContent = `The tart arrives at ${at(arrive)}: baked after it arrives, it cannot be ready at 20:00. The engine finds two compromises, and only the host can choose, on the private console. This page does not choose.`;
  } else {
    $('dlVerdictHead').textContent = 'No plan fits.';
    $('dlDetail').textContent = 'The engine finds no alternative; the host must decide what to change.';
  }
  $('dlOptions').innerHTML = o.effect === 'host-choice' ? o.options.map((x) => `<button type="button" class="dl-opt${x.id === chosen.id ? ' on' : ''}" data-opt="${esc(x.id)}" aria-pressed="${x.id === chosen.id}">
      <span class="letter">${esc(x.id)}</span><span class="o-title">${esc(x.summary)}</span>
      <span class="o-meta">${x.binding.length ? `${esc(x.binding.map(mustStart).join('; '))}.` : ''}</span>
      <span class="o-state">${x.id === chosen.id ? 'Shown below' : `Show ${esc(x.id)}`}</span></button>`).join('') : '';

  timeline(o, after);
  table(o, after);
}

const task = (id) => engine.spec.tasks.find((t) => t.id === id);
const name = (id) => engine.spec.people.find((p) => p.id === id)?.name ?? 'nobody';
const short = (label) => { const w = label.split(' ').at(-1); return w.charAt(0).toUpperCase() + w.slice(1); };
const mustStart = (b) => `${name(b.person)} must start “${task(b.task).label}” by ${engine.at(b.startBy)}`;

const LANES = [
  { id: 'oven', label: 'Oven', tasks: ['roast', 'tart', 'rolls'] },
  { id: 'sauce', label: 'Stove', tasks: ['sauce'] },
  { id: 'table', label: 'Table', tasks: ['table'] },
];
const COLOR = { roast: 'c0', tart: 'c1', rolls: 'c2', sauce: 'c3', table: 'c4' };

// Bar text, from the fullest to the shortest that fits without being cut; the table below has every time.
const variants = (t, iv, which) => {
  const at = engine.at;
  const span = `${at(iv[0])}–${at(iv[1])}`;
  return which === 'after'
    ? [[t.label, `${span} · ${name(t.assignee)}`], [t.label, span], [short(t.label), span], [short(t.label), ''], ['', '']]
    : [['', `${short(t.label)} ${at(iv[0])}`], ['', at(iv[0])], ['', '']];
};
function fit(bar, options) {
  for (const [label, time] of options) {
    bar.innerHTML = `${label ? `<span class="b-label">${esc(label)}</span>` : ''}${time ? `<span class="b-time">${esc(time)}</span>` : ''}`;
    if ([...bar.children].every((x) => x.scrollWidth <= x.clientWidth + 0.5)) return [label, time];
  }
  return ['', ''];
}

function timeline(o, after) {
  const at = engine.at;
  const el = $('dlTimeline');
  // Wide: from 19:00, the roast's last 20 minutes in view. Narrow: from 19:10, so a 10-minute task still fits its name.
  const narrow = el.clientWidth < 560;
  const start = narrow ? 10 : 0;
  const end = Math.max(75, ...Object.values(after.courses)) + 5;
  const pct = (m) => `${((Math.max(start, Math.min(end, m)) - start) / (end - start)) * 100}%`;
  const frag = document.createDocumentFragment();
  const axis = document.createElement('div');
  axis.className = 'dl-axis';
  for (let m = start; m <= end; m += 10) {
    const t = document.createElement('span');
    t.style.left = pct(m);
    if (m === start) t.className = 'first';
    if (m + 10 > end) t.className = 'last';
    // Narrow: the edge labels would crowd their neighbours; the first tick stays as the origin, unlabelled.
    t.textContent = narrow && t.className ? '' : at(m);
    axis.append(t);
  }
  frag.append(axis);
  const placed = [];
  for (const lane of LANES) {
    const row = document.createElement('div');
    row.className = 'dl-lane';
    const label = document.createElement('div');
    label.className = 'dl-lane-label';
    label.textContent = lane.label;
    const rows = document.createElement('div');
    rows.className = 'dl-rows';
    for (const [which, placements] of [['after', after.placements], ['before', o.before.placements]]) {
      const r = document.createElement('div');
      r.className = `dl-lrow ${which}`;
      for (const id of lane.tasks) {
        const iv = placements[id];
        if (!iv) continue;
        const moved = which === 'after' && (iv[0] !== o.before.placements[id][0] || iv[1] !== o.before.placements[id][1]);
        const b = document.createElement('div');
        b.className = `dl-bar ${COLOR[id]}${which === 'before' ? ' ghost' : ''}${moved ? ' moved' : ''}${iv[0] < start ? ' earlier' : ''}`;
        b.style.left = pct(iv[0]);
        b.style.width = `calc(${pct(iv[1])} - ${pct(iv[0])})`;
        b.dataset.task = id;
        const t = task(id);
        b.setAttribute('aria-label', `${t.label} (${name(t.assignee)}): ${at(iv[0])}–${at(iv[1])}${which === 'before' ? ', before the delay' : ''}`);
        r.append(b);
        placed.push([b, variants(t, iv, which), id, which]);
      }
      rows.append(r);
    }
    row.append(label, rows);
    frag.append(row);
  }
  const marks = document.createElement('div');
  marks.className = 'dl-marks';
  const mark = (m, cls, text) => {
    const x = document.createElement('div');
    x.className = `dl-mark ${cls}`;
    x.style.left = pct(m);
    x.innerHTML = `<span>${esc(text)}</span>`;
    marks.append(x);
  };
  mark(o.now, 'now', `now ${at(o.now)}`);
  mark(20 + delay, 'arrive', `tart arrives ${at(20 + delay)}`);
  const c = after.courses;
  if (c.main === c.dessert) mark(c.main, 'course', `dinner and tart ${at(c.main)}`);
  else { mark(c.main, 'course', `dinner ${at(c.main)}`); mark(c.dessert, 'course later', `tart served ${at(c.dessert)}`); }
  frag.append(marks);
  el.replaceChildren(frag);

  // Now that sizes are known: each bar gets the fullest text that fits, each marker label stays inside the chart.
  let roastShown = ['', ''];
  for (const [b, options, id, which] of placed) {
    const got = fit(b, options);
    if (id === 'roast' && which === 'after') roastShown = got;
  }
  const box = el.getBoundingClientRect();
  for (const span of marks.querySelectorAll('span')) {
    const r = span.getBoundingClientRect();
    if (r.right > box.right) span.parentElement.classList.add('right');
    else if (r.left < box.left) span.parentElement.classList.add('left');
  }
  // When the roast bar cannot say it all (it started at 18:00, before the chart), the note next to the chart does.
  const roast = after.placements.roast;
  const full = `${at(roast[0])}–${at(roast[1])} · ${name(task('roast').assignee)}`;
  const note = $('dlRoastNote');
  note.hidden = roastShown[0] === task('roast').label && roastShown[1] === full;
  note.textContent = `${task('roast').label}: ${full}, in the oven since before the chart starts.`;
  $('dlTlTitle').textContent = o.effect === 'host-choice' ? `Plan before and with option ${after.id}` : 'Plan before and after';
  $('dlLegend').innerHTML = '<span><i class="k-tasks"></i>Color identifies the task</span><span><i class="k-moved"></i>Moved</span><span><i class="k-before"></i>Before the delay</span><span><i class="k-serve"></i>Serving</span>';
}
let lastWidth = 0;
new ResizeObserver(([e]) => {
  const w = Math.round(e.contentRect.width);
  if (engine && w && w !== lastWidth) { lastWidth = w; show(delay, { quiet: true }); }
}).observe($('dlTimeline'));

function table(o, after) {
  const at = engine.at;
  const changed = new Set();
  const rows = ['tart', 'rolls', 'sauce', 'table'].map((id) => {
    const t = task(id);
    const b = o.before.placements[id];
    const a = after.placements[id];
    const moved = a[0] - b[0];
    if (moved !== 0 || a[1] !== b[1]) changed.add(t.assignee);
    return `<tr class="${moved ? 'changed' : ''}"><th scope="row">${esc(t.label)}</th><td>${esc(name(t.assignee))}</td><td class="num">${esc(at(b[0]))}–${esc(at(b[1]))}</td><td class="num">${moved ? `<b>${esc(at(a[0]))}–${esc(at(a[1]))}</b>` : esc(`${at(a[0])}–${at(a[1])}`)}</td><td>${moved ? `${moved > 0 ? '+' : '−'}${Math.abs(moved)} min` : 'same'}</td></tr>`;
  }).join('');
  $('dlTable').innerHTML = `<thead><tr><th scope="col">Task</th><th scope="col">Cook</th><th scope="col">Before</th><th scope="col">${o.effect === 'host-choice' ? `If ${esc(after.id)}` : 'After'}</th><th scope="col">Change</th></tr></thead><tbody>${rows}</tbody>`;
  const told = [...changed].map(name);
  const same = engine.spec.people.filter((p) => engine.spec.tasks.some((t) => t.assignee === p.id && t.status !== 'done' && t.id !== 'roast') && !changed.has(p.id)).map((p) => p.name);
  $('dlWho').textContent = o.effect === 'none' ? 'Nobody gets new instructions.'
    : `${o.effect === 'host-choice' ? `Once the host chooses ${after.id}: n` : 'N'}ew instructions for ${list(told) || 'nobody'}${same.length ? `; ${list(same)} ${same.length === 1 ? 'keeps' : 'keep'} the same plan` : ''}.`;
}
const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

$('dlRange').addEventListener('input', (e) => show(Number(e.target.value)));
$('dlMinus').addEventListener('click', () => show(delay - 1));
$('dlPlus').addEventListener('click', () => show(delay + 1));
$('dlReset').addEventListener('click', () => { picked = 'A'; show(0); $('dlRange').focus(); });
$('dlOptions').addEventListener('click', (e) => {
  const b = e.target.closest('[data-opt]');
  if (!b) return;
  picked = b.dataset.opt;
  show(delay);
  $('dlOptions').querySelector(`[data-opt="${CSS.escape(picked)}"]`)?.focus();
});

// ---------------------------------------------------------------- start

setMode(new URLSearchParams(location.search).get('mode') === 'delay' ? 'delay' : 'run', { push: false });
