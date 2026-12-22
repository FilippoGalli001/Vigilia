// Read-only projection of a dinner for the dashboard. It is the only shape the
// web page ever sees: explicit, minimal, derived from the stored state with the
// engine's own functions. No scheduling happens here or in the browser. It
// carries no secrets, consent tokens, event keys, session ids or file paths.
import { createHash } from 'node:crypto';
import { clockLabel } from './clock.ts';
import type { Binding, DinnerState, FactRecord, Option, PlanSnapshot, Proposal } from './engine.ts';
import { describeDependencies, describeFact, dueActions, heldTasks, sweep, unconfirmedBindings, unknownTasks } from './engine.ts';
import type { Course, DinnerSpec, Interval, Minute, Task } from './model.ts';

export type SourceKind = 'simulation' | 'local' | 'openclaw';

export interface Source {
  kind: SourceKind;
  /** True when the page replays frames saved earlier instead of following a store. */
  recorded: boolean;
}

/** One plugin call or hook decision taken from the plugin's own log in the Gateway process. */
export interface ObservedCall {
  /** Wall-clock time, HH:MM:SS. */
  at: string;
  kind: 'tool' | 'hook';
  tool: string;
  ok?: boolean;
  blocked?: boolean;
  trigger?: string | null;
  /** Why a hook blocked the call, as the plugin logged it. */
  reason?: string;
  /** Where the reason was read: the plugin log, or a sanitized excerpt of it. */
  reasonSource?: string;
}

export type BarState = 'started' | 'planned' | 'done' | 'held' | 'unknown' | 'proposed' | 'before';

export interface Bar {
  key: string;
  task: string;
  lane: string;
  label: string;
  cook: string | null;
  start: Minute;
  end: Minute;
  time: string;
  state: BarState;
  /** Index into the page's palette, by task order. */
  color: number;
  /** Display name for narrow places; `label` stays the full name. Set by the presentation layer. */
  short?: string;
  /** Under way, its planned end has passed, and nobody has marked it done. Set by the presentation layer. */
  elapsed?: boolean;
}

export interface Marker {
  minute: Minute;
  time: string;
  label: string;
}

export interface Changeover {
  lane: string;
  start: Minute;
  end: Minute;
  label: string;
}

export interface Preview {
  optionId: string;
  label: string;
  bars: Bar[];
  courses: Marker[];
}

export interface TimelineView {
  axis: { start: Minute; end: Minute; ticks: Marker[] };
  lanes: Array<{ id: string; label: string }>;
  bars: Bar[];
  changeovers: Changeover[];
  courses: Marker[];
  /** Where moved tasks were before the latest plan revision. */
  before: { label: string; bars: Bar[] } | null;
  /** Placements of each option still open, for the preview row. */
  previews: Preview[];
}

export interface CardLine {
  label: string;
  value: string;
  hold: boolean;
  underway: boolean;
  /** Value on the previous card, when this line changed. */
  before?: string;
  isNew?: boolean;
  /** Under way on the card, and its planned end has passed with no "done". Set by the presentation layer. */
  elapsed?: boolean;
}

export interface Notice {
  kind: 'reminder' | 'question';
  at: Minute;
  time: string;
  text: string;
  /** For a question: the recorded answer, once there is one. Set by the presentation layer. */
  answered?: { time: string; text: string; quote: string | null };
}

export interface PersonView {
  id: string;
  name: string;
  tasks: string[];
  lines: CardLine[];
  card: { time: string; revision: number; seq: number } | null;
  /** plan-update: a time or a hold changed; status: only progress (under way) changed. */
  change: 'first' | 'plan-update' | 'status' | null;
  /** Set when later plan revisions left this card as it was. */
  unchangedSince: string | null;
  notices: Notice[];
  /** Something for this card is due but has not been delivered yet. */
  pending: Array<'card' | 'question' | 'reminder'>;
}

export type OptionState = 'open' | 'needs-answer' | 'withdrawn' | 'chosen';

export interface OptionView {
  id: string;
  title: string;
  /** minute: from the dinner origin; absent in older frames. */
  courses: Array<{ label: string; time: string; minute?: Minute }>;
  state: OptionState;
  /** Last minute it can still be chosen if nothing starts early. */
  until: string | null;
  requires: string[];
  waitingFor: { person: string; question: string } | null;
  note: string | null;
}

export interface DecisionView {
  proposalId: string;
  kind: Proposal['kind'];
  factsRevision: number;
  title: string;
  options: OptionView[];
  dependencies: string[];
  onHold: string[];
}

export interface DashboardView {
  schema: 1;
  title: string;
  source: Source & { label: string };
  clock: { now: Minute; time: string; mode: string };
  version: number;
  factsRevision: number;
  planRevision: number;
  serve: { big: string; caption: string; others: Array<{ label: string; time: string }> };
  headline: string;
  chips: Array<{ kind: 'confirmed' | 'proposed' | 'awaiting' | 'hold' | 'recorded'; text: string }>;
  timeline: TimelineView | null;
  people: PersonView[];
  decision: DecisionView | null;
  lastChoice: { option: string; title: string; time: string; by: string } | null;
  lastCommit: { revision: number; time: string; by: PlanSnapshot['committedBy'] } | null;
  hold: { since: string; reason: string; tasks: string[] } | null;
  proof: {
    /** time: the fact's own time (a declared start, or when it was recorded). recordedAt: minute it was recorded; absent in older frames. */
    facts: Array<{ id: string; time: string; text: string; quote: string | null; recordedAt?: Minute }>;
    deliveries: Array<{ time: string; recipient: string; kind: string; actionId: string; revision: number; text: string }>;
    consents: Array<{ time: string; proposal: string; option: string; via: string }>;
    events: Array<{ version: number; time: string; kind: string; text: string }>;
    observed: ObservedCall[] | null;
  };
}

// ---------------------------------------------------------------- helpers

const quote = (s: string) => `“${s}”`;
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const joinAnd = (xs: string[]) => xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;
const minutes = (n: number) => `${Math.abs(n)} minute${Math.abs(n) === 1 ? '' : 's'}`;


export function sourceLabel(s: Source): string {
  if (s.recorded) return s.kind === 'openclaw' ? 'Recorded OpenClaw run' : s.kind === 'simulation' ? 'Recorded local simulation' : 'Recorded local store';
  return s.kind === 'openclaw' ? 'OpenClaw run · live' : s.kind === 'simulation' ? 'Local simulation' : 'Local store';
}

/** Committed plans in order, read from the proposals the host or the standing orders chose. */
export function planHistory(state: DinnerState): Array<{ proposal: Proposal; option: Option }> {
  const out: Array<{ proposal: Proposal; option: Option }> = [];
  for (const p of state.proposals) {
    if (p.status !== 'committed') continue;
    const o = p.options.find((x) => x.status === 'chosen');
    if (o) out.push({ proposal: p, option: o });
  }
  return out;
}

function primaryCourse(spec: DinnerSpec): Course | undefined {
  return spec.courses.find((c) => !c.notBefore) ?? spec.courses[0];
}

/** "Everything at 20:10" or "Dinner at 20:00, tart at 20:10". */
export function courseSummary(spec: DinnerSpec, courses: Record<string, Minute>): string {
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const groups = new Map<Minute, string[]>();
  for (const c of spec.courses) {
    const m = courses[c.id];
    if (m === undefined) continue;
    groups.set(m, [...(groups.get(m) ?? []), c.label]);
  }
  const sorted = [...groups].sort((a, b) => a[0] - b[0]);
  if (sorted.length === 1 && spec.courses.length > 1) return `Everything at ${t(sorted[0]![0])}`;
  return upperFirst(sorted.map(([m, names]) => `${lowerFirst(joinAnd(names))} at ${t(m)}`).join(', then '));
}

/** An item label written from its holder's point of view: "Sam's tart" held by Sam reads "the tart". */
function itemPhrase(label: string, holderName: string | undefined): string {
  if (holderName) {
    for (const mark of ["'s ", '’s ']) if (label.startsWith(holderName + mark)) return `the ${label.slice(holderName.length + mark.length)}`;
  }
  return /^(the|a|an|my|our|his|her|their)\s/i.test(label) ? lowerFirst(label) : `the ${lowerFirst(label)}`;
}

/** Plain sentence for one recorded fact, from data only. */
function factSentence(state: DinnerState, f: FactRecord): string {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const person = spec.people.find((p) => p.id === f.person);
  const task = spec.tasks.find((x) => x.id === f.task);
  switch (f.kind) {
    case 'delay': {
      const carried = spec.items.filter((i) => i.holder === person?.id && spec.tasks.some((x) => x.needs.includes(i.id) && x.status === 'planned'));
      const what = carried.length ? ` with ${joinAnd(carried.map((i) => itemPhrase(i.label, person?.name)))}` : '';
      return `${person?.name ?? f.person} is ${minutes(f.minutes ?? 0)} ${f.minutes! > 0 ? 'late' : 'early'}${what}`;
    }
    case 'expected_at': return `${person?.name ?? f.person} is now expected at ${t(f.at!)}`;
    case 'arrived': return `${person?.name ?? f.person} arrived at ${t(f.at!)}`;
    case 'custody': {
      const it = spec.items.find((i) => i.id === f.item);
      const holder = spec.people.find((p) => p.id === f.holder);
      return holder ? `${upperFirst(itemPhrase(it?.label ?? f.item ?? 'item', undefined))} is now with ${holder.name}` : `${upperFirst(itemPhrase(it?.label ?? f.item ?? 'item', undefined))} is in the kitchen`;
    }
    case 'started': return `${quote(task?.label ?? f.task!)} started at ${t(f.at!)}`;
    case 'not_started': return `${quote(task?.label ?? f.task!)} has not started`;
    case 'done': return `${quote(task?.label ?? f.task!)} is done`;
    case 'extended': return `${quote(task?.label ?? f.task!)} needs ${Math.abs(f.minutes ?? 0)} more minute${Math.abs(f.minutes ?? 0) === 1 ? '' : 's'}${task?.status === 'started' ? ' and is already under way' : ''}`;
  }
}

function lastFactBatch(state: DinnerState): FactRecord[] {
  const last = state.facts.at(-1);
  return last ? state.facts.filter((f) => f.version === last.version) : [];
}

const commitVersion = (state: DinnerState): number =>
  state.timeline.filter((e) => e.kind === 'commit').at(-1)?.version ?? 0;

// ---------------------------------------------------------------- timeline

function laneOf(spec: DinnerSpec, task: Task): { id: string; label: string } {
  const r = task.resources[0];
  if (r) return { id: `r-${r}`, label: spec.resources.find((x) => x.id === r)?.label ?? r };
  if (task.station) return { id: `s-${task.station.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, label: task.station };
  return { id: `t-${task.id}`, label: task.label };
}

const prettySetting = (s: string) => /^\d+\s*C$/i.test(s) ? `${s.replace(/\s*C$/i, '')} °C` : s;

function timeline(state: DinnerState, now: Minute): TimelineView | null {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const span = (i: Interval) => `${t(i[0])}–${t(i[1])}`;
  const name = (id: string | null | undefined) => spec.people.find((p) => p.id === id)?.name ?? null;
  const open = state.proposals.find((p) => p.status === 'open') ?? null;
  const setup = !state.confirmed ? (open?.kind === 'setup' ? open.options[0] : undefined) : undefined;
  const plan = state.plan;
  if (!plan && !setup) return null;

  const placements = plan?.placements ?? setup!.placements;
  const assignees = plan?.assignees ?? setup!.assignees;
  const courses = plan?.courses ?? setup!.courses;
  const held = new Set(heldTasks(state));
  const unknown = new Set(unknownTasks(state, now));
  const color = (id: string) => Math.max(0, spec.tasks.findIndex((x) => x.id === id));

  const lanes: Array<{ id: string; label: string }> = [];
  const addLane = (l: { id: string; label: string }) => { if (!lanes.some((x) => x.id === l.id)) lanes.push(l); };
  for (const r of spec.resources) {
    const user = spec.tasks.find((x) => x.resources[0] === r.id);
    if (user) addLane(laneOf(spec, user));
  }
  for (const task of spec.tasks) addLane(laneOf(spec, task));

  const current = (task: Task): Interval | undefined =>
    (task.status !== 'planned' && task.locked) ? task.locked : placements[task.id];

  const bars: Bar[] = [];
  for (const task of spec.tasks) {
    const at = current(task);
    if (!at) continue;
    const state_: BarState = task.status === 'done' ? 'done' : task.status === 'started' ? 'started'
      : held.has(task.id) ? 'held' : unknown.has(task.id) ? 'unknown' : setup ? 'proposed' : 'planned';
    bars.push({
      key: `p:${task.id}`, task: task.id, lane: laneOf(spec, task).id, label: task.label, cook: name(assignees[task.id] ?? task.assignee),
      start: at[0], end: at[1], time: span(at), state: state_, color: color(task.id),
    });
  }

  // Equipment switching between settings, between consecutive jobs that run.
  const changeovers: Changeover[] = [];
  for (const r of spec.resources) {
    if (!r.changeover) continue;
    const jobs = spec.tasks
      .filter((x) => x.resources.includes(r.id) && !held.has(x.id) && current(x))
      .map((x) => ({ task: x, at: current(x)! }))
      .sort((a, b) => a.at[0] - b.at[0]);
    for (let i = 1; i < jobs.length; i++) {
      const a = jobs[i - 1]!;
      const b = jobs[i]!;
      const sa = a.task.settings?.[r.id];
      const sb = b.task.settings?.[r.id];
      if (!sa || !sb || sa === sb) continue;
      const end = Math.min(a.at[1] + r.changeover, Math.max(a.at[1], b.at[0]));
      if (end > a.at[1]) changeovers.push({ lane: laneOf(spec, a.task).id, start: a.at[1], end, label: `${prettySetting(sa)} → ${prettySetting(sb)}` });
    }
  }

  const markers = (cs: Record<string, Minute>): Marker[] => {
    const groups = new Map<Minute, string[]>();
    for (const c of spec.courses) if (cs[c.id] !== undefined) groups.set(cs[c.id]!, [...(groups.get(cs[c.id]!) ?? []), c.label]);
    return [...groups].sort((a, b) => a[0] - b[0]).map(([m, names]) => ({ minute: m, time: t(m), label: names.join(' · ') }));
  };

  // Where moved tasks were before the latest revision.
  const history = planHistory(state);
  let before: TimelineView['before'] = null;
  if (plan && history.length >= 2) {
    const prev = history.at(-2)!.option;
    const moved = spec.tasks.filter((x) => prev.placements[x.id] && plan.placements[x.id] && prev.placements[x.id]![0] !== plan.placements[x.id]![0] && x.status !== 'done');
    if (moved.length) {
      before = {
        label: `Before revision ${plan.revision}`,
        bars: moved.map((x) => {
          const at = prev.placements[x.id]!;
          return { key: `b:${x.id}`, task: x.id, lane: laneOf(spec, x).id, label: x.label, cook: name(prev.assignees[x.id]), start: at[0], end: at[1], time: `was ${span(at)}`, state: 'before' as const, color: color(x.id) };
        }),
      };
    }
  }

  const previews: Preview[] = [];
  if (open && open.kind !== 'setup') {
    for (const o of open.options) {
      if (o.status !== 'open') continue;
      const diff = spec.tasks.filter((x) => {
        const a = o.placements[x.id];
        const b = current(x);
        return a && (!b || a[0] !== b[0] || a[1] !== b[1] || held.has(x.id));
      });
      previews.push({
        optionId: o.id,
        label: open.kind === 'standing-order' ? 'Reorder within standing orders' : `Option ${o.id}`,
        bars: diff.map((x) => ({ key: `o:${x.id}`, task: x.id, lane: laneOf(spec, x).id, label: x.label, cook: name(o.assignees[x.id]), start: o.placements[x.id]![0], end: o.placements[x.id]![1], time: span(o.placements[x.id]!), state: 'proposed' as const, color: color(x.id) })),
        courses: markers(o.courses).filter((m) => !markers(courses).some((c) => c.minute === m.minute)),
      });
    }
  }

  // Axis: from every placement the dinner has seen, so it only widens.
  const starts: number[] = [];
  const ends: number[] = [];
  let firstMax = Number.NEGATIVE_INFINITY;
  for (const p of state.proposals) {
    for (const o of p.options) {
      for (const task of spec.tasks) {
        const at = o.placements[task.id];
        if (!at) continue;
        if (task.locked && task.status !== 'planned') starts.push(task.locked[1]);
        else starts.push(at[0]);
        ends.push(at[1]);
      }
      const max = Math.max(...Object.values(o.courses));
      if (firstMax === Number.NEGATIVE_INFINITY) firstMax = max;
      ends.push(max + 10);
    }
  }
  for (const task of spec.tasks) if (task.locked) { starts.push(task.locked[1]); ends.push(task.locked[1] + 5); }
  const start = Math.floor((Math.min(...starts) - 15) / 10) * 10;
  const end = Math.ceil(Math.max(...ends, firstMax + 30, now + 5) / 10) * 10;
  const ticks: Marker[] = [];
  for (let m = start; m <= end; m += 10) ticks.push({ minute: m, time: t(m), label: t(m) });

  return { axis: { start, end, ticks }, lanes, bars, changeovers, courses: markers(courses), before, previews };
}

// ---------------------------------------------------------------- people

function splitLine(line: string): { label: string; value: string; hold: boolean; underway: boolean } {
  const m = /^(.*?):\s(.*)$/.exec(line);
  let raw = (m ? m[2]! : line).replace(/\.$/, '');
  const underway = /\s*\(under way\)$/.test(raw);
  raw = raw.replace(/\s*\(under way\)$/, '');
  const hold = /^ON HOLD\b/.test(raw);
  const value = hold ? upperFirst(raw.replace(/^ON HOLD,?\s*/, '')) : raw;
  return { label: m ? m[1]! : '', value, hold, underway };
}

function people(state: DinnerState, now: Minute): PersonView[] {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const open = state.proposals.find((p) => p.status === 'open');
  const assignees = state.plan?.assignees ?? (open?.kind === 'setup' ? open.options[0]!.assignees : {});
  const copy = structuredClone(state);
  const due = dueActions(copy, now, sweep(copy, now));
  const lastCommit = state.plan?.committedAt ?? null;
  const out: PersonView[] = [];
  for (const p of spec.people) {
    const tasks = spec.tasks.filter((x) => (assignees[x.id] ?? x.assignee) === p.id && x.status !== 'done');
    const cards = state.deliveries.filter((d) => d.recipient === p.id && d.kind === 'card_update');
    if (!tasks.length && !cards.length) continue;
    const last = cards.at(-1);
    const prev = cards.at(-2);
    const prevLines = (prev?.lines ?? []).map(splitLine);
    const lines: CardLine[] = (last?.lines ?? []).map((l) => {
      const now_ = splitLine(l);
      const old = prevLines.find((x) => x.label === now_.label);
      const line: CardLine = { ...now_ };
      if (prev && !old) line.isNew = true;
      else if (old && (old.value !== now_.value || old.hold !== now_.hold)) line.before = old.hold ? 'On hold' : old.value;
      return line;
    });
    const card = state.cards[p.id];
    // Reminders and questions delivered after the latest card update; older ones are history.
    const lastCardIndex = last ? state.deliveries.lastIndexOf(last) : -1;
    const notices = state.deliveries
      .filter((d, i) => i > lastCardIndex && d.recipient === p.id && (d.kind === 'cue' || d.kind === 'question'))
      .slice(-2).reverse()
      .map((d): Notice => ({ kind: d.kind === 'cue' ? 'reminder' : 'question', at: d.at, time: t(d.at), text: d.lines.join(' ') }));
    const pending = [...new Set(due.filter((a) => a.recipient === p.id).map((a) => a.kind === 'card_update' ? 'card' as const : a.kind === 'cue' ? 'reminder' as const : 'question' as const))];
    out.push({
      id: p.id, name: p.name, tasks: tasks.map((x) => x.label), lines,
      card: last && card ? { time: t(last.at), revision: last.planRevision, seq: card.seq } : null,
      change: !last ? null : cards.length === 1 ? 'first' : lines.some((l) => l.before !== undefined || l.isNew) || prevLines.length > lines.length ? 'plan-update' : 'status',
      unchangedSince: last && lastCommit !== null && last.at < lastCommit && last.planRevision < state.planRevision ? t(last.at) : null,
      notices, pending,
    });
  }
  return out;
}

// ---------------------------------------------------------------- decision

function optionView(state: DinnerState, p: Proposal, o: Option, now: Minute): OptionView {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const name = (id: string | null) => spec.people.find((x) => x.id === id)?.name ?? 'Someone';
  const label = (id: string) => spec.tasks.find((x) => x.id === id)?.label ?? id;
  const waiting: Binding[] = o.status === 'open' ? unconfirmedBindings(state, o, now) : [];
  const requires = o.binding.map((b) => `${name(b.person)} starts ${quote(label(b.task))} by ${t(b.startBy)}`);
  const withdrawnWhy = o.status === 'withdrawn'
    ? (o.binding.length ? `${o.binding.map((b) => `${quote(label(b.task))} did not start by ${t(b.startBy)}`).join('; ')}.` : (o.note ? `${upperFirst(o.note)}.` : 'No longer possible.'))
    : null;
  return {
    id: o.id,
    title: p.kind === 'setup' ? courseSummary(spec, o.courses) : courseSummary(spec, o.courses),
    courses: spec.courses.filter((c) => o.courses[c.id] !== undefined).map((c) => ({ label: c.label, time: t(o.courses[c.id]!), minute: o.courses[c.id]! })),
    state: o.status === 'chosen' ? 'chosen' : o.status === 'withdrawn' ? 'withdrawn' : waiting.length ? 'needs-answer' : 'open',
    until: o.expiresAt === null ? null : t(o.expiresAt),
    requires,
    waitingFor: waiting.length ? {
      person: joinAnd([...new Set(waiting.map((b) => name(b.person)))]),
      question: `Has ${joinAnd(waiting.map((b) => quote(label(b.task))))} started? It had to start by ${t(waiting[0]!.startBy)}.`,
    } : null,
    note: withdrawnWhy,
  };
}

function decision(state: DinnerState, now: Minute): DecisionView | null {
  const p = state.proposals.find((x) => x.status === 'open');
  if (!p) return null;
  const spec = state.spec;
  const title = p.kind === 'setup' ? 'Confirm the plan' : p.kind === 'standing-order' ? 'Reorder within standing orders' : 'Host decision';
  return {
    proposalId: p.id, kind: p.kind, factsRevision: p.factsRevision, title,
    options: p.options.map((o) => optionView(state, p, o, now)),
    dependencies: p.kind === 'setup' ? describeDependencies(spec) : [],
    onHold: p.suspendedTasks.map((id) => spec.tasks.find((x) => x.id === id)?.label ?? id),
  };
}

// ---------------------------------------------------------------- headline

function headline(state: DinnerState, now: Minute, dec: DecisionView | null): string {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const batch = lastFactBatch(state);
  const cause = batch.length ? upperFirst(joinAnd(batch.map((f) => factSentence(state, f)))) : '';
  const main = primaryCourse(spec);
  if (!state.confirmed) {
    if (dec?.kind === 'setup') return `Plan drafted from the pasted chat: ${lowerFirst(dec.options[0]!.title)}. The host confirms it before any card goes out.`;
    return 'No plan yet. Something in the chat needs an answer first.';
  }
  if (state.holds) {
    const names = state.holds.tasks.map((id) => quote(spec.tasks.find((x) => x.id === id)?.label ?? id));
    return `${cause ? `${cause}. ` : ''}No plan fits any more. ${names.length ? `${joinAnd(names)} on hold; ` : ''}the host decides what to change.`;
  }
  if (dec && dec.kind === 'host-choice') {
    const open = dec.options.filter((o) => o.state === 'open');
    const waiting = dec.options.filter((o) => o.state === 'needs-answer');
    const gone = dec.options.filter((o) => o.state === 'withdrawn');
    if (waiting.length) {
      const w = waiting[0]!.waitingFor!;
      return `Waiting for ${w.person}: ${lowerFirst(w.question.replace(/ It had to.*$/, ''))} Option ${joinAnd(waiting.map((o) => o.id))} depends on it, so it cannot be chosen yet.`;
    }
    if (gone.length && open.length) {
      const g = gone.at(-1)!;
      return `${g.note ?? 'An option expired.'} Option ${g.id} is gone. ${open.length === 1 ? `Option ${open[0]!.id} remains: ${lowerFirst(open[0]!.title)}. Nothing moves until the host chooses it.` : `Still open: ${open.map((o) => `${o.id}, ${lowerFirst(o.title)}`).join(' or ')}.`}`;
    }
    // The option that runs out first says what it needs from whom.
    const p = state.proposals.find((x) => x.id === dec.proposalId)!;
    const soonest = Math.min(...p.options.filter((o) => open.some((v) => v.id === o.id) && o.expiresAt !== null).map((o) => o.expiresAt!));
    const choices = open.map((o) => {
      const raw = p.options.find((x) => x.id === o.id)!;
      const urgent = open.length > 1 && raw.expiresAt === soonest && o.requires.length ? ` (${joinAnd(o.requires)})` : '';
      return `${o.id}, ${lowerFirst(o.title)}${urgent}`;
    }).join(', or ');
    const short = upperFirst(joinAnd(batch.map((f) => factSentence(state, f).replace(/ and is already under way$/, ''))));
    return `${short ? `${short}. ` : ''}Host chooses: ${choices}.`;
  }
  if (dec && dec.kind === 'standing-order') return `${cause ? `${cause}. ` : ''}A reorder that keeps every time and cook is ready; the agent applies it.`;

  const plan = state.plan!;
  const history = planHistory(state);
  const factVersion = batch[0]?.version ?? 0;
  const lastCommitV = commitVersion(state);
  if (lastCommitV > factVersion && plan.committedBy === 'host-console' && history.length > 1) {
    const chosen = history.at(-1)!;
    return `The host chose ${chosen.option.id}: ${lowerFirst(courseSummary(spec, chosen.option.courses))}.${updatedSince(state, plan)}`;
  }
  if (batch.length && plan.committedBy === 'standing-order' && lastCommitV > factVersion && history.length > 1) {
    const prev = history.at(-2)!.option;
    const earlier = spec.tasks
      .filter((x) => prev.placements[x.id] && plan.placements[x.id] && plan.placements[x.id]![0] < prev.placements[x.id]![0])
      .sort((a, b) => plan.placements[a.id]![0] - plan.placements[b.id]![0]);
    const keep = main ? ` to keep ${lowerFirst(main.label)} at ${t(plan.courses[main.id]!)}` : '';
    return earlier.length ? `${cause}. ${earlier[0]!.label} first${keep}.` : `${cause}. Reordered${keep}.`;
  }
  if (batch.length) {
    const effect = state.events[batch[0]!.eventKey]?.effect;
    if (effect === 'none') return `${cause}. No kitchen changes.`;
  }
  return `Plan confirmed: ${lowerFirst(courseSummary(spec, plan.courses))}.${history.length === 1 ? updatedSince(state, plan, 'First cards for') : ''}`;
}

function updatedSince(state: DinnerState, plan: PlanSnapshot, lead = 'New cards for'): string {
  const names = [...new Set(state.deliveries
    .filter((d) => d.kind === 'card_update' && d.planRevision === plan.revision && d.recipient !== 'host')
    .map((d) => state.spec.people.find((p) => p.id === d.recipient)?.name ?? d.recipient))];
  return names.length ? ` ${lead} ${joinAnd(names)}.` : '';
}

// ---------------------------------------------------------------- view

export function project(state: DinnerState, now: Minute, source: Source, observed: ObservedCall[] | null = null): DashboardView {
  const spec = state.spec;
  const t = (m: Minute) => clockLabel(spec.origin, m);
  const dec = decision(state, now);
  const main = primaryCourse(spec);
  const plan = state.plan;
  const setup = dec?.kind === 'setup' ? state.proposals.find((p) => p.id === dec.proposalId)!.options[0]! : null;
  const courses = plan?.courses ?? setup?.courses ?? {};

  const others = (cs: Record<string, Minute>) => spec.courses
    .filter((c) => c !== main && cs[c.id] !== undefined && main && cs[c.id] !== cs[main.id])
    .map((c) => ({ label: c.label, time: t(cs[c.id]!) }));
  let serve: DashboardView['serve'];
  const choosable = dec?.kind === 'host-choice' ? dec.options.filter((o) => o.state === 'open' || o.state === 'needs-answer') : [];
  if (!main || (!plan && !setup)) serve = { big: '–', caption: 'No plan yet', others: [] };
  else if (choosable.length) {
    const p = state.proposals.find((x) => x.id === dec!.proposalId)!;
    const times = [...new Set(p.options.filter((o) => choosable.some((c) => c.id === o.id)).map((o) => o.courses[main.id]!))].sort((a, b) => a - b);
    serve = { big: times.map(t).join(' or '), caption: `${main.label} · waiting for the host`, others: [] };
  } else if (state.holds) serve = { big: t(courses[main.id]!), caption: `${main.label} · at risk, tasks on hold`, others: others(courses) };
  else {
    const all = spec.courses.every((c) => courses[c.id] === courses[main.id]);
    serve = { big: t(courses[main.id]!), caption: `${all && spec.courses.length > 1 ? joinAnd(spec.courses.map((c, i) => i ? lowerFirst(c.label) : c.label)) : main.label} · ${plan ? 'confirmed' : 'proposed'}`, others: others(courses) };
  }

  const chips: DashboardView['chips'] = [];
  if (source.recorded) chips.push({ kind: 'recorded', text: 'Recorded run' });
  if (plan) chips.push({ kind: 'confirmed', text: `Confirmed · revision ${plan.revision}` });
  if (dec?.kind === 'setup') chips.push({ kind: 'proposed', text: 'Proposed' }, { kind: 'awaiting', text: 'Awaiting confirmation · host' });
  if (dec?.kind === 'host-choice') chips.push({ kind: 'proposed', text: `Proposed · ${dec.options.filter((o) => o.state === 'open' || o.state === 'needs-answer').map((o) => o.id).join(' or ')}` });
  if (dec?.kind === 'standing-order') chips.push({ kind: 'proposed', text: 'Proposed · reorder' });
  const waiting = dec?.options.filter((o) => o.waitingFor).map((o) => o.waitingFor!.person) ?? [];
  const unknown = unknownTasks(state, now).map((id) => spec.tasks.find((x) => x.id === id)!.assignee).filter((x): x is string => !!x)
    .map((id) => spec.people.find((p) => p.id === id)?.name ?? id);
  const who = [...new Set([...waiting, ...unknown])];
  if (who.length) chips.push({ kind: 'awaiting', text: `Awaiting confirmation · ${joinAnd(who)}` });
  const held = heldTasks(state);
  if (held.length) chips.push({ kind: 'hold', text: `On hold · ${held.length} task${held.length === 1 ? '' : 's'}` });

  const nameOf = (id: string) => id === 'host' ? 'Host' : spec.people.find((p) => p.id === id)?.name ?? id;
  const history = planHistory(state);
  const lastHost = [...history].reverse().find((h) => h.proposal.kind === 'host-choice');
  const consent = lastHost ? state.consents.find((c) => c.proposalId === lastHost.proposal.id) : undefined;

  return {
    schema: 1,
    title: spec.title,
    source: { ...source, label: sourceLabel(source) },
    clock: { now, time: t(now), mode: state.clock.mode === 'manual' ? 'simulated, set by hand' : `simulated, ×${Math.round(60000 / state.clock.msPerMinute)} speed` },
    version: state.version,
    factsRevision: state.factsRevision,
    planRevision: state.planRevision,
    serve,
    headline: headline(state, now, dec),
    chips,
    timeline: timeline(state, now),
    people: people(state, now),
    decision: dec,
    lastCommit: plan ? { revision: plan.revision, time: t(plan.committedAt), by: plan.committedBy } : null,
    lastChoice: lastHost && consent ? { option: lastHost.option.id, title: courseSummary(spec, lastHost.option.courses), time: t(consent.at), by: 'host console' } : null,
    hold: state.holds && { since: t(state.holds.since), reason: state.holds.reason, tasks: state.holds.tasks.map((id) => spec.tasks.find((x) => x.id === id)?.label ?? id) },
    proof: {
      facts: state.facts.map((f) => ({ id: f.id, time: t(f.at ?? f.recordedAt), text: describeFact(spec, f, f.recordedAt), quote: f.quote ?? null, recordedAt: f.recordedAt })),
      deliveries: state.deliveries.map((d) => ({ time: t(d.at), recipient: nameOf(d.recipient), kind: d.kind === 'card_update' ? 'card update' : d.kind === 'cue' ? 'reminder' : 'question', actionId: d.actionId, revision: d.planRevision, text: d.lines.join(' ') })),
      consents: state.consents.map((c) => ({ time: t(c.at), proposal: c.proposalId, option: c.optionId, via: c.via })),
      events: state.timeline.map((e) => ({ version: e.version, time: t(e.at), kind: e.kind, text: e.text })),
      observed,
    },
  };
}

/** Changes exactly when something on the page would change. */
export function stampOf(view: unknown): string {
  return createHash('sha256').update(JSON.stringify(view)).digest('hex').slice(0, 16);
}

/** A hook's reason, short and without anything that looks like a path or an id. */
function cleanReason(r: string): string | null {
  const s = r.replace(/[A-Za-z]:\\\S+|\/(?:Users|home)\/\S+/g, '<path>').replace(/\b(?:mcp|call|tok)[-_][\w-]+/gi, '<id>').trim().slice(0, 160);
  return s || null;
}

/** Plugin log lines for one dinner, reduced to what the page may show. */
export function observedCalls(jsonl: string, dinnerId: string): ObservedCall[] {
  const out: ObservedCall[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (e.dinnerId !== dinnerId) continue;
    const at = typeof e.at === 'string' ? new Date(e.at) : null;
    const time = at && !Number.isNaN(at.getTime()) ? at.toTimeString().slice(0, 8) : '';
    if (e.kind === 'tool' && typeof e.tool === 'string') out.push({ at: time, kind: 'tool', tool: e.tool, ok: e.ok === true });
    else if (e.kind === 'hook' && typeof e.tool === 'string') {
      const reason = e.blocked === true && typeof e.reason === 'string' ? cleanReason(e.reason) : null;
      out.push({ at: time, kind: 'hook', tool: e.tool, blocked: e.blocked === true, trigger: typeof e.trigger === 'string' ? e.trigger : null, ...(reason ? { reason, reasonSource: 'plugin log' } : {}) });
    }
  }
  return out.slice(-200);
}
