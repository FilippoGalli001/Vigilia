// Vigilia engine: pure state transitions over a dinner. The store serializes
// calls and persists the result; the OpenClaw tools and the host console are
// thin callers. Nothing here trusts model-authored authority fields: host
// consent only enters through hostApprove(), which the agent cannot reach.
import { createHash } from 'node:crypto';
import type { Clock } from './clock.ts';
import { clockLabel } from './clock.ts';
import type { Course, DinnerSpec, Interval, Item, Minute, Objective, Person, Resource, Task } from './model.ts';
import type { Binding, Option } from './options.ts';
import { decideChange, optionFrom, SEARCH_HORIZON, summarize } from './options.ts';
import type { PlanIssue } from './solver.ts';
import { compareRank, solve, validatePlan } from './solver.ts';

export type { Binding, Option } from './options.ts';
export { decideChange, expiryOf, SEARCH_HORIZON } from './options.ts';

// ---------------------------------------------------------------- types

export const FACT_KINDS = ['expected_at', 'delay', 'arrived', 'custody', 'started', 'not_started', 'done', 'extended'] as const;
export type FactKind = (typeof FACT_KINDS)[number];

export interface FactInput {
  kind: FactKind;
  person?: string;
  task?: string;
  item?: string;
  /** Delay or extension length. */
  minutes?: number;
  /** Dinner minute the fact refers to; defaults to the recording time. */
  at?: Minute;
  /** New holder for custody facts; null means the item is in the kitchen. */
  holder?: string | null;
  /** Verbatim source text the fact was extracted from. */
  quote?: string;
  /** Name the message claims as its author. Not verified. */
  reportedBy?: string;
  /**
   * For a start time that corrects an earlier report: the id of the fact it
   * replaces (from read_dinner), or "draft" for a start taken from the draft.
   * Without it a different start time is a conflict, never an overwrite.
   */
  corrects?: string;
}

export interface FactRecord extends FactInput {
  id: string;
  recordedAt: Minute;
  version: number;
  eventKey: string;
}

export interface PlanSnapshot {
  revision: number;
  placements: Record<string, Interval>;
  courses: Record<string, Minute>;
  assignees: Record<string, string | null>;
  committedAt: Minute;
  committedBy: 'standing-order' | 'host-console';
  reason: string;
  proposalId: string;
  optionId: string;
}

export type ProposalKind = 'setup' | 'standing-order' | 'host-choice';

export interface Proposal {
  id: string;
  /** Draft the proposal was computed from, and the exact dinner data it saw. */
  draftId: string;
  specHash: string;
  kind: ProposalKind;
  createdAt: Minute;
  factsRevision: number;
  reason: string;
  options: Option[];
  status: 'open' | 'committed' | 'superseded';
  suspendedTasks: string[];
}

export interface Consent {
  id: string;
  proposalId: string;
  optionId: string;
  factsRevision: number;
  at: Minute;
  via: 'local-host-console';
}

export interface Delivery {
  actionId: string;
  kind: ActionKind;
  recipient: string;
  planRevision: number;
  at: Minute;
  lines: string[];
  /** Store version written with this delivery. Absent in older records. */
  version?: number;
  /** Card updates: the cook's tasks as the card shows them. Absent in older records. */
  tasks?: Record<string, CardTask>;
  /** Card updates: course times of the plan the card belongs to. Absent in older records. */
  courses?: Record<string, Minute>;
  /** Cues and questions: the task they are about. Absent in older records. */
  task?: string;
}

/** One task on a cook's card, as structured data next to the card's text. */
export interface CardTask {
  label: string;
  /** Times shown on the card: the plan's, or the recorded ones once started. */
  at: Interval;
  status: Task['status'];
  /** Why the task must not start now, if it must not. */
  hold: 'decision' | 'infeasible' | null;
}

export interface TimelineEntry {
  version: number;
  at: Minute;
  kind: string;
  text: string;
}

/**
 * Tasks that can no longer run as planned and have no alternative yet. Kept
 * until a later fact makes the plan valid again or a proposal replaces it.
 */
export interface Hold {
  tasks: string[];
  since: Minute;
  factsRevision: number;
  reason: string;
}

export interface Card {
  /** Number of card updates delivered to this recipient; identifies the transition. */
  seq: number;
  revision: number;
  at: Minute;
  lines: string[];
  hash: string;
  notices?: string[];
  /** The cook's tasks as this card shows them. Absent in older records. */
  tasks?: Record<string, CardTask>;
  courses?: Record<string, Minute>;
}

export interface DinnerState {
  schema: 1;
  dinnerId: string;
  /** Identity of the draft this state was built from; changes with every new draft. */
  draftId: string;
  drafts: number;
  version: number;
  factsRevision: number;
  spec: DinnerSpec;
  sources: Record<string, string>;
  confirmed: boolean;
  plan: PlanSnapshot | null;
  planRevision: number;
  facts: FactRecord[];
  events: Record<string, { version: number; effect: string; digest?: string }>;
  proposals: Proposal[];
  holds: Hold | null;
  consents: Consent[];
  deliveries: Delivery[];
  cards: Record<string, Card>;
  timeline: TimelineEntry[];
  clock: Clock;
}

export type ActionKind = 'card_update' | 'cue' | 'question';

export interface Action {
  actionId: string;
  kind: ActionKind;
  recipient: string;
  planRevision: number;
  lines: string[];
  reason: string;
  tasks?: Record<string, CardTask>;
  courses?: Record<string, Minute>;
  task?: string;
}

export class VigiliaError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (code: string, message: string): never => { throw new VigiliaError(code, message); };

// ---------------------------------------------------------------- helpers

const hash = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
const clone = <T>(v: T): T => structuredClone(v);
const label = (spec: DinnerSpec, m: Minute): string => clockLabel(spec.origin, m);
const span = (spec: DinnerSpec, i: Interval): string => `${label(spec, i[0])}–${label(spec, i[1])}`;
const person = (spec: DinnerSpec, id: string | null | undefined): Person | undefined =>
  id ? spec.people.find((p) => p.id === id) : undefined;
const taskOf = (spec: DinnerSpec, id: string): Task | undefined => spec.tasks.find((t) => t.id === id);
const nameOf = (spec: DinnerSpec, id: string | null): string => person(spec, id)?.name ?? (id ?? 'nobody');

/** Keys a model might invent to claim authority. They are dropped, never honored. */
const AUTHORITY_KEYS = new Set(['approved', 'approval', 'role', 'consent', 'host', 'isHost', 'authorized', 'confirmed', 'owner', 'senderIsOwner']);

export function stripAuthority<T>(value: T, dropped: string[] = [], path = ''): T {
  if (Array.isArray(value)) return value.map((v, i) => stripAuthority(v, dropped, `${path}[${i}]`)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (AUTHORITY_KEYS.has(k)) { dropped.push(path ? `${path}.${k}` : k); continue; }
      out[k] = stripAuthority(v, dropped, path ? `${path}.${k}` : k);
    }
    return out as T;
  }
  return value;
}

function bump(state: DinnerState, at: Minute, kind: string, text: string): void {
  state.version += 1;
  state.timeline.push({ version: state.version, at, kind, text });
}

// ---------------------------------------------------------------- setup

export interface DraftInput {
  title?: string;
  origin?: string;
  people?: Array<Partial<Person>>;
  items?: Array<Partial<Item>>;
  resources?: Array<Partial<Resource>>;
  tasks?: Array<Partial<Task> & { source?: string }>;
  courses?: Array<Partial<Course>>;
  objectives?: Objective[];
}

export interface DraftResult {
  spec: DinnerSpec | null;
  questions: string[];
  dependencies: string[];
}

const isInt = (v: unknown): v is number => Number.isInteger(v);

/** Dinner minutes stay within a day either side of the origin. */
export const MAX_MINUTES = 24 * 60;
const isTime = (v: unknown): v is number => isInt(v) && Math.abs(v) <= MAX_MINUTES;

/**
 * Ids are short, lowercase and safe as file names on every platform: person
 * ids name card files. "host" is reserved for the host's own card.
 */
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;
export const RESERVED_PERSON_IDS = new Set(['host']);

export function idProblem(id: unknown, what: string): string | null {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return `The ${what} id "${String(id)}" must be 1-32 lowercase letters, digits or hyphens, starting with a letter.`;
  }
  if (WINDOWS_RESERVED.test(id)) return `The ${what} id "${id}" is reserved by the operating system. Pick another.`;
  return null;
}

const HH_MM = /^(\d{1,2}):(\d{2})$/;
const validOrigin = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const m = HH_MM.exec(v);
  return !!m && Number(m[1]) <= 23 && Number(m[2]) <= 59;
};

/** Normalizes an extracted draft. Missing or inconsistent data becomes questions. */
export function normalizeDraft(raw: DraftInput): DraftResult & { sources: Record<string, string> } {
  const draft = stripAuthority(raw);
  const questions: string[] = [];
  const ask = (q: string | null) => { if (q && !questions.includes(q)) questions.push(q); };
  const sources: Record<string, string> = {};
  const unique = (ids: string[], what: string) => {
    const seen = new Set<string>();
    for (const id of ids) { if (seen.has(id)) ask(`Two ${what}s share the id "${id}". Ids must be unique.`); seen.add(id); }
  };
  if (draft.origin !== undefined && !validOrigin(draft.origin)) ask(`The dinner start "${String(draft.origin)}" is not a valid HH:MM time.`);

  const people: Person[] = [];
  for (const p of draft.people ?? []) {
    if (!p.id || !p.name) { ask('A person is missing an id or a name.'); continue; }
    ask(idProblem(p.id, 'person'));
    if (RESERVED_PERSON_IDS.has(p.id)) ask(`"${p.id}" is reserved for the host's own card. Give ${p.name} another id.`);
    if (!isTime(p.availableFrom)) ask(`When will ${p.name} be in the kitchen?`);
    people.push({ id: p.id, name: p.name, availableFrom: isTime(p.availableFrom) ? p.availableFrom : 0 });
  }
  unique(people.map((p) => p.id), 'person');
  const has = (id: string | null | undefined) => !!id && people.some((p) => p.id === id);

  const items: Item[] = [];
  for (const it of draft.items ?? []) {
    if (!it.id) { ask('An item is missing an id.'); continue; }
    ask(idProblem(it.id, 'item'));
    const holder = it.holder ?? null;
    if (holder !== null && !has(holder)) ask(`Who is bringing ${it.label ?? it.id}?`);
    if (holder === null && !isTime(it.availableAt)) ask(`Since when is ${it.label ?? it.id} in the kitchen?`);
    items.push({ id: it.id, label: it.label ?? it.id, holder, ...(isTime(it.availableAt) ? { availableAt: it.availableAt } : {}) });
  }
  unique(items.map((i) => i.id), 'item');

  const resources: Resource[] = [];
  for (const r of draft.resources ?? []) {
    if (!r.id) { ask('A piece of equipment is missing an id.'); continue; }
    ask(idProblem(r.id, 'equipment'));
    const name = r.label ?? r.id;
    if (r.availableFrom !== undefined && !isTime(r.availableFrom)) ask(`From when can ${name} take new work?`);
    if (r.changeover !== undefined && (!isInt(r.changeover) || r.changeover < 0 || r.changeover > MAX_MINUTES)) ask(`How many minutes does ${name} need between jobs?`);
    resources.push({
      id: r.id, label: name, availableFrom: isTime(r.availableFrom) ? r.availableFrom : -MAX_MINUTES,
      ...(isInt(r.changeover) && r.changeover > 0 ? { changeover: r.changeover } : {}),
    });
  }
  unique(resources.map((r) => r.id), 'equipment');

  const courses: Course[] = [];
  for (const c of draft.courses ?? []) {
    if (!c.id || !isTime(c.time)) { ask(`What time is ${c.label ?? c.id ?? 'a course'} served?`); continue; }
    ask(idProblem(c.id, 'course'));
    courses.push({ id: c.id, label: c.label ?? c.id, time: c.time, ...(c.notBefore ? { notBefore: c.notBefore } : {}) });
  }
  unique(courses.map((c) => c.id), 'course');
  for (const c of courses) if (c.notBefore && !courses.some((x) => x.id === c.notBefore)) ask(`${c.label} follows "${c.notBefore}", which is not a course.`);

  const tasks: Task[] = [];
  for (const t of draft.tasks ?? []) {
    const name = t.label ?? t.id ?? 'a task';
    if (!t.id) { ask(`"${name}" needs an id.`); continue; }
    ask(idProblem(t.id, 'task'));
    const durationOk = isInt(t.duration) && t.duration > 0 && t.duration <= MAX_MINUTES;
    if (!durationOk) ask(`How long does "${name}" take?`);
    if (t.assignee === undefined || (t.assignee !== null && !has(t.assignee))) ask(`Who handles "${name}"?`);
    if (!t.course || !courses.some((c) => c.id === t.course)) ask(`Which course is "${name}" served with?`);
    for (const r of t.resources ?? []) if (!resources.some((x) => x.id === r)) ask(`"${name}" uses ${r}, which is not listed.`);
    for (const r of Object.keys(t.settings ?? {})) if (!(t.resources ?? []).includes(r)) ask(`"${name}" has a setting for ${r} but does not use it.`);
    for (const n of t.needs ?? []) if (!items.some((x) => x.id === n)) ask(`"${name}" needs ${n}, but nobody has it.`);
    const status = t.status ?? 'planned';
    if (!['planned', 'started', 'done'].includes(status)) ask(`Is "${name}" planned, started or done?`);
    if (status !== 'planned' && !t.locked) ask(`When did "${name}" start?`);
    if (status === 'planned' && t.locked) ask(`"${name}" has fixed times but is not under way. Has it started?`);
    if (t.locked) {
      const [a, b] = t.locked;
      if (!isTime(a) || !isTime(b) || b <= a) ask(`"${name}" needs a start time before its end time.`);
      else if (durationOk && b - a !== t.duration) ask(`"${name}" runs ${b - a} min by its times but takes ${t.duration} min. Which is right?`);
    }
    if (t.minHold !== undefined && (!isInt(t.minHold) || t.minHold < 0)) ask(`How long must "${name}" rest before serving?`);
    if (t.maxHold !== undefined && t.maxHold !== null && (!isInt(t.maxHold) || t.maxHold < (isInt(t.minHold) ? t.minHold : 0))) {
      ask(`How long can "${name}" wait before serving?`);
    }
    for (const h of t.hands ?? []) {
      if ((h.anchor !== 'start' && h.anchor !== 'end') || !isInt(h.offset) || !isInt(h.length) || h.length <= 0
        || (durationOk && Math.abs(h.offset) > t.duration!)) ask(`When is the cook busy during "${name}"?`);
    }
    if (isInt(t.agreedStart) && !isTime(t.agreedStart)) ask(`When was "${name}" agreed to start?`);
    if (t.source) sources[`task:${t.id}`] = t.source;
    tasks.push({
      id: t.id, label: name, duration: durationOk ? t.duration! : 0, assignee: t.assignee ?? null,
      resources: t.resources ?? [], ...(t.settings && Object.keys(t.settings).length ? { settings: { ...t.settings } } : {}),
      hands: t.hands ?? [], needs: t.needs ?? [], course: t.course ?? '',
      minHold: isInt(t.minHold) ? t.minHold : 0, maxHold: isInt(t.maxHold) ? t.maxHold : null,
      status,
      ...(t.locked ? { locked: [t.locked[0], t.locked[1]] as Interval } : {}),
      ...(isTime(t.agreedStart) ? { agreedStart: t.agreedStart } : {}),
      ...(typeof t.station === 'string' && t.station.trim() ? { station: t.station.trim().slice(0, 40) } : {}),
    });
  }
  unique(tasks.map((t) => t.id), 'task');
  if (tasks.length === 0) ask('Which dishes need cooking, and by whom?');
  if (courses.length === 0) ask('What time is dinner?');
  const kinds = new Set(['keepAgreedStart', 'freshness', 'slackTarget']);
  const objectives: Objective[] = draft.objectives && draft.objectives.length > 0
    ? draft.objectives.filter((o) => kinds.has(o.kind) && tasks.some((t) => t.id === o.task) && (o.kind !== 'slackTarget' || isInt(o.target)))
    : tasks.filter((t) => t.maxHold !== null).map((t) => ({ kind: 'freshness', task: t.id }) as Objective);
  const spec: DinnerSpec = {
    title: draft.title ?? 'Dinner', origin: validOrigin(draft.origin) ? draft.origin : '19:00', people, items, resources, tasks, courses, objectives,
  };
  return { spec: questions.length ? null : spec, questions, dependencies: questions.length ? [] : describeDependencies(spec), sources };
}

export function describeDependencies(spec: DinnerSpec): string[] {
  const out: string[] = [];
  for (const t of spec.tasks) {
    for (const n of t.needs) {
      const it = spec.items.find((i) => i.id === n)!;
      out.push(it.holder
        ? `"${t.label}" cannot start before ${nameOf(spec, it.holder)} arrives with ${it.label} (expected ${label(spec, person(spec, it.holder)!.availableFrom)}).`
        : `"${t.label}" uses ${it.label}, already in the kitchen.`);
    }
    for (const r of t.resources) {
      const users = spec.tasks.filter((x) => x.resources.includes(r));
      if (users.length < 2 || users[0] !== t) continue;
      const res = spec.resources.find((x) => x.id === r);
      out.push(`${users.map((x) => `"${x.label}"`).join(' and ')} share ${res?.label ?? r}, one at a time.`);
      const settings = [...new Set(users.map((x) => x.settings?.[r]).filter((v): v is string => !!v))];
      if (res?.changeover && settings.length > 1) {
        out.push(`${res.label} needs ${res.changeover} min to switch between ${settings.join(' and ')}.`);
      }
    }
    if (t.hands.length && t.assignee) {
      const busy = t.hands.map((h) => `${h.length} min at the ${h.anchor}`).join(' and ');
      out.push(`${nameOf(spec, t.assignee)} is busy for ${busy} of "${t.label}".`);
    }
    if (t.maxHold !== null) out.push(`"${t.label}" can wait at most ${t.maxHold} min before serving.`);
  }
  return out;
}

/** What a replaced draft hands on: versions keep growing, draft numbers too. */
export interface DraftBase {
  version: number;
  drafts: number;
}

export function createDinner(dinnerId: string, draft: DraftInput, now: Minute, clock: Clock, base?: DraftBase): { state: DinnerState | null; draft: DraftResult } {
  const result = normalizeDraft(draft);
  if (!result.spec) return { state: null, draft: result };
  const drafts = (base?.drafts ?? 0) + 1;
  const state: DinnerState = {
    schema: 1, dinnerId, draftId: `d${drafts}-${hash([dinnerId, drafts, base?.version ?? 0, result.spec])}`, drafts,
    version: base?.version ?? 0, factsRevision: 0, spec: result.spec, sources: result.sources,
    confirmed: false, plan: null, planRevision: 0, facts: [], events: {}, proposals: [], holds: null, consents: [],
    deliveries: [], cards: {}, timeline: [], clock,
  };
  bump(state, now, 'draft', `Draft recorded: ${result.spec.tasks.length} tasks, ${result.spec.people.length} people.`);
  evaluate(state, now, 'Initial plan from the pasted conversation.');
  return { state, draft: result };
}

// ---------------------------------------------------------------- facts

function statusFact(state: DinnerState, taskId: string): FactRecord | undefined {
  const facts = state.facts.filter((f) => f.task === taskId && (f.kind === 'started' || f.kind === 'not_started' || f.kind === 'done'));
  return facts[facts.length - 1];
}

function checkFact(spec: DinnerSpec, f: FactInput, now: Minute): string | null {
  if (!FACT_KINDS.includes(f.kind)) return `Unknown fact kind ${String(f.kind)}.`;
  const needsPerson = f.kind === 'expected_at' || f.kind === 'delay' || f.kind === 'arrived';
  const needsTask = f.kind === 'started' || f.kind === 'not_started' || f.kind === 'done' || f.kind === 'extended';
  if (needsPerson && !person(spec, f.person)) return `Who is "${f.person ?? '?'}"? Nobody by that id is coming.`;
  if (needsTask && !taskOf(spec, f.task ?? '')) return `Which task is "${f.task ?? '?'}"?`;
  if (f.kind === 'custody') {
    if (!spec.items.some((i) => i.id === f.item)) return `Which item is "${f.item ?? '?'}"?`;
    if (f.holder === undefined) return `Who has ${f.item} now?`;
    if (f.holder !== null && !person(spec, f.holder)) return `Who is "${f.holder}"?`;
  }
  if ((f.kind === 'delay' || f.kind === 'extended') && !(isInt(f.minutes) && f.minutes !== 0 && Math.abs(f.minutes) <= MAX_MINUTES)) return 'How many minutes?';
  if (f.kind === 'expected_at' && !isTime(f.at)) return `When is ${f.person} expected?`;
  if (f.at !== undefined && !isTime(f.at)) return 'Times must be HH:MM or whole minutes within a day of the dinner.';
  // Physical reports describe the past: a start "at 19:50" reported at 19:40 has not happened.
  const physical = f.kind === 'arrived' || f.kind === 'custody' || f.kind === 'started' || f.kind === 'not_started' || f.kind === 'done';
  if (physical && f.at !== undefined && f.at > now) return `That time (${label(spec, f.at)}) has not come yet. Report it once it happens.`;
  if (f.kind === 'delay') {
    const p = person(spec, f.person)!;
    if (!isTime(p.availableFrom + f.minutes!)) return `Is ${p.name} really ${f.minutes} min late?`;
  }
  if (f.kind === 'extended' || f.kind === 'done') {
    const t = taskOf(spec, f.task!)!;
    if (t.status === 'done') return `"${t.label}" was already reported done. Is it really still going?`;
    if (f.kind === 'extended') {
      const end = (t.locked?.[1] ?? 0) + f.minutes!;
      if (t.duration + f.minutes! <= 0 || (t.locked && end <= t.locked[0])) return `"${t.label}" would end before it starts. How many minutes are left?`;
    }
    if (f.kind === 'done' && t.locked && (f.at ?? now) <= t.locked[0]) return `"${t.label}" started at ${label(spec, t.locked[0])}. When did it finish?`;
  }
  if (f.corrects !== undefined && f.kind !== 'started') return 'Only a start time can correct an earlier report.';
  return null;
}

/** Facts that contradict each other or the record. Returns questions. */
function conflictsOf(state: DinnerState, batch: FactInput[], now: Minute): string[] {
  const out: string[] = [];
  const byTask = new Map<string, FactInput[]>();
  for (const f of batch) if (f.task && (f.kind === 'started' || f.kind === 'not_started' || f.kind === 'done')) {
    byTask.set(f.task, [...(byTask.get(f.task) ?? []), f]);
  }
  for (const [task, fs] of byTask) {
    const kinds = new Set(fs.map((f) => `${f.kind}@${f.at ?? now}`));
    if (kinds.size > 1) out.push(`Conflicting reports about "${taskOf(state.spec, task)!.label}". Which one is right?`);
  }
  for (const f of batch) {
    if (!f.task) continue;
    const t = taskOf(state.spec, f.task)!;
    const prev = statusFact(state, f.task);
    if (f.kind === 'not_started' && (t.status === 'started' || t.status === 'done')) {
      out.push(`"${t.label}" was reported started${prev ? ` (${prev.reportedBy ?? 'unverified'})` : ''}. Has it really not started?`);
    }
    if (f.kind === 'started' && t.status === 'done') out.push(`"${t.label}" was already reported done. Did it start again?`);
    if (f.kind === 'started' && prev?.kind === 'not_started' && (f.at ?? now) < prev.at!) {
      out.push(`"${t.label}" was reported not started at ${label(state.spec, prev.at!)}, but this says it started earlier. Which is right?`);
    }
    if (f.kind === 'started' && t.status === 'started' && t.locked && (f.at ?? now) !== t.locked[0]) {
      const ref = startReference(state, t.id);
      if (f.corrects === undefined || f.corrects !== ref) {
        const longer = t.locked[1] - t.locked[0] !== taskOf(state.spec, t.id)!.duration || state.facts.some((x) => x.task === t.id && x.kind === 'extended');
        out.push(`"${t.label}" was already reported started at ${label(state.spec, t.locked[0])}${longer ? `, now due out at ${label(state.spec, t.locked[1])}` : ''}. This says ${label(state.spec, f.at ?? now)}. Which start time is right?`);
      }
    }
    if (f.kind === 'started' && f.corrects !== undefined && t.status !== 'started') out.push(`"${t.label}" has no start time to correct. Did it start?`);
  }
  return out;
}

/** What a correcting start must name: the latest start fact, or "draft". */
function startReference(state: DinnerState, taskId: string): string {
  const f = state.facts.filter((x) => x.task === taskId && x.kind === 'started').at(-1);
  return f?.id ?? 'draft';
}

/** Agent-only hints that come with clarifications. */
function correctionHints(state: DinnerState, batch: FactInput[], now: Minute): string[] {
  const out: string[] = [];
  for (const f of batch) {
    const t = f.task ? taskOf(state.spec, f.task) : undefined;
    if (f.kind === 'started' && t?.status === 'started' && t.locked && (f.at ?? now) !== t.locked[0]) {
      out.push(`If the new start is confirmed, record it with corrects="${startReference(state, t.id)}". The extension already recorded is kept.`);
    }
  }
  return out;
}

/** A report that changes nothing already known. "Not started" always adds information. */
function redundant(spec: DinnerSpec, f: FactInput, now: Minute): boolean {
  if (f.kind === 'not_started') return false;
  const copy = clone(spec);
  applyFact(copy, f, now);
  return JSON.stringify(copy) === JSON.stringify(spec);
}

function applyFact(spec: DinnerSpec, f: FactInput, now: Minute): void {
  const at = f.at ?? now;
  const p = person(spec, f.person);
  const t = f.task ? taskOf(spec, f.task) : undefined;
  switch (f.kind) {
    case 'expected_at': p!.availableFrom = f.at!; break;
    case 'delay': p!.availableFrom += f.minutes!; break;
    case 'arrived': p!.availableFrom = at; break;
    case 'custody': {
      const it = spec.items.find((i) => i.id === f.item)!;
      it.holder = f.holder ?? null;
      if (it.holder === null) it.availableAt = at; else delete it.availableAt;
      break;
    }
    case 'started': {
      // A start already on record keeps its length, extensions included.
      const length = t!.status === 'started' && t!.locked ? t!.locked[1] - t!.locked[0] : t!.duration;
      if (t!.status === 'started' && t!.locked && t!.locked[0] === at) break;
      t!.status = 'started';
      t!.locked = [at, at + length];
      break;
    }
    case 'not_started': break;
    case 'done': {
      const start = t!.locked?.[0] ?? at - t!.duration;
      t!.status = 'done'; t!.locked = [start, at]; break;
    }
    case 'extended':
      if (t!.locked) t!.locked = [t!.locked[0], t!.locked[1] + f.minutes!];
      t!.duration += f.minutes!;
      break;
  }
}

export interface FactsResult {
  duplicate: boolean;
  recorded: number;
  /** Reports that matched what was already on record and changed nothing. */
  alreadyKnown: number;
  effect: 'none' | 'standing-order' | 'host-choice' | 'clarify' | 'infeasible' | 'setup' | 'duplicate';
  questions: string[];
  /** Notes for the agent, not for the guests. */
  hints: string[];
  proposal: Proposal | null;
  ignoredFields: string[];
  /** For a repeated event: what the first delivery of it did. */
  receipt?: { eventKey: string; version: number; effect: string };
}

export function recordFacts(state: DinnerState, input: { facts: FactInput[]; eventKey: string }, now: Minute): FactsResult {
  const ignoredFields: string[] = [];
  const facts = stripAuthority(input.facts, ignoredFields);
  const digest = hash(facts);
  const base = { recorded: 0, alreadyKnown: 0, hints: [] as string[], ignoredFields };
  const prior = state.events[input.eventKey];
  if (prior) {
    if (prior.digest !== undefined && prior.digest !== digest) {
      return { ...base, duplicate: false, effect: 'clarify', questions: [`Message ${input.eventKey} was already recorded with different content. Is this a new message?`], proposal: openProposal(state) };
    }
    // Idempotent receipt: nothing is applied, proposed or written again.
    return { ...base, duplicate: true, effect: 'duplicate', questions: [], proposal: null, receipt: { eventKey: input.eventKey, version: prior.version, effect: prior.effect } };
  }
  const invalid = facts.map((f) => checkFact(state.spec, f, now)).filter((q): q is string => q !== null);
  if (invalid.length) return { ...base, duplicate: false, effect: 'clarify', questions: invalid, proposal: openProposal(state) };
  const conflicting = conflictsOf(state, facts, now);
  if (conflicting.length) return { ...base, duplicate: false, effect: 'clarify', questions: conflicting, hints: correctionHints(state, facts, now), proposal: openProposal(state) };

  const fresh = facts.filter((f) => !redundant(state.spec, f, now));
  if (fresh.length === 0) {
    bump(state, now, 'facts', `Already on record, nothing changed: ${facts.map((f) => describeFact(state.spec, f, now)).join(' ')}`);
    state.events[input.eventKey] = { version: state.version, effect: 'none', digest };
    return { ...base, alreadyKnown: facts.length, duplicate: false, effect: 'none', questions: [], proposal: openProposal(state) };
  }
  const what = fresh.map((f) => describeFact(state.spec, f, now)).join(' ');
  for (const f of fresh) {
    applyFact(state.spec, f, now);
    state.facts.push({ ...f, at: f.at ?? now, id: `f${state.facts.length + 1}`, recordedAt: now, version: state.version + 1, eventKey: input.eventKey });
  }
  state.factsRevision += 1;
  bump(state, now, 'facts', what);
  const effect = evaluate(state, now, what);
  state.events[input.eventKey] = { version: state.version, effect: effect.effect, digest };
  return { ...base, recorded: fresh.length, alreadyKnown: facts.length - fresh.length, duplicate: false, effect: effect.effect, questions: effect.questions, proposal: openProposal(state) };
}

export function describeFact(spec: DinnerSpec, f: FactInput, now: Minute): string {
  const at = label(spec, f.at ?? now);
  const who = f.reportedBy ? ` (reported as ${f.reportedBy}, unverified)` : '';
  switch (f.kind) {
    case 'expected_at': return `${nameOf(spec, f.person!)} expected at ${label(spec, f.at!)}${who}.`;
    case 'delay': return `${nameOf(spec, f.person!)} is ${f.minutes} min late${who}.`;
    case 'arrived': return `${nameOf(spec, f.person!)} arrived at ${at}${who}.`;
    case 'custody': return `${spec.items.find((i) => i.id === f.item)?.label} is ${f.holder ? `with ${nameOf(spec, f.holder)}` : 'in the kitchen'} as of ${at}${who}.`;
    case 'started': return `"${taskOf(spec, f.task!)?.label}" started at ${at}${who}.`;
    case 'not_started': return `"${taskOf(spec, f.task!)?.label}" not started as of ${at}${who}.`;
    case 'done': return `"${taskOf(spec, f.task!)?.label}" done at ${at}${who}.`;
    case 'extended': return `"${taskOf(spec, f.task!)?.label}" needs ${f.minutes} more min${who}.`;
  }
}

// ---------------------------------------------------------------- planning

/**
 * Spec as the planner should see it at `now`. A planned task whose agreed start
 * has passed with no report is assumed on schedule and listed as unknown;
 * the engine asks instead of deducing a physical fact from silence.
 */
function assumedSpec(state: DinnerState, now: Minute, onHold: string[] = heldTasks(state)): { spec: DinnerSpec; unknown: string[] } {
  const spec = clone(state.spec);
  const unknown: string[] = [];
  const plan = state.plan;
  for (const t of spec.tasks) {
    if (plan && t.status === 'planned' && plan.placements[t.id]) t.agreedStart = plan.placements[t.id]![0];
    if (!plan || t.status !== 'planned') continue;
    const at = plan.placements[t.id];
    if (!at || at[0] >= now) continue;
    const f = statusFact(state, t.id);
    const suspended = onHold.includes(t.id);
    if (f?.kind === 'not_started' && f.at! >= at[0]) continue;
    if (suspended) continue;
    // Assumed on schedule for planning; asked about only when it can affect others.
    if (interactsWithOthers(spec, t)) unknown.push(t.id);
    t.status = 'started';
    t.locked = [at[0], at[1]];
  }
  return { spec, unknown };
}

/** A task's status matters when it shares a resource or a cook with another unfinished task. */
function interactsWithOthers(spec: DinnerSpec, t: Task): boolean {
  return spec.tasks.some((o) => o !== t && o.status !== 'done' &&
    (o.resources.some((r) => t.resources.includes(r)) || (t.assignee !== null && o.assignee === t.assignee && o.hands.length > 0 && t.hands.length > 0)));
}


function openProposal(state: DinnerState): Proposal | null {
  return state.proposals.find((p) => p.status === 'open') ?? null;
}

/** Tasks nobody should start now: waiting for a decision, or impossible as planned. */
export function heldTasks(state: DinnerState): string[] {
  const out = new Set(openProposal(state)?.suspendedTasks ?? []);
  for (const t of state.holds?.tasks ?? []) out.add(t);
  return [...out];
}

const specHashOf = (state: DinnerState): string => hash(state.spec);

function supersedeOpen(state: DinnerState): void {
  for (const p of state.proposals) if (p.status === 'open') p.status = 'superseded';
}

function newProposal(state: DinnerState, kind: ProposalKind, now: Minute, reason: string, options: Option[]): Proposal {
  const current = state.plan;
  const suspended = current
    ? state.spec.tasks.filter((t) => t.status === 'planned' && options.some((o) => JSON.stringify(o.placements[t.id]) !== JSON.stringify(current.placements[t.id]))).map((t) => t.id)
    : [];
  // Versions only grow, across drafts too, so the id is never reused. The hash
  // covers the exact data the proposal saw, holders and cooks included.
  const specHash = specHashOf(state);
  const p: Proposal = {
    id: `p${state.version}-${hash([state.dinnerId, state.draftId, state.factsRevision, specHash, kind, options.map((o) => [o.id, o.placements, o.courses, o.assignees])])}`,
    draftId: state.draftId, specHash,
    kind, createdAt: now, factsRevision: state.factsRevision, reason, options, status: 'open', suspendedTasks: suspended,
  };
  state.proposals.push(p);
  return p;
}

/** Planned tasks named by the issues: the ones that can no longer run as planned. */
function blockedBy(spec: DinnerSpec, issues: PlanIssue[]): string[] {
  const out: string[] = [];
  for (const i of issues) for (const id of i.tasks) {
    if (taskOf(spec, id)?.status === 'planned' && !out.includes(id)) out.push(id);
  }
  return out;
}

function releaseHolds(state: DinnerState, now: Minute, why: string): void {
  if (!state.holds) return;
  const names = state.holds.tasks.map((t) => `"${taskOf(state.spec, t)?.label ?? t}"`).join(', ');
  state.holds = null;
  bump(state, now, 'hold-lifted', `${why}${names ? ` Released: ${names}.` : ''}`);
}


/** Re-plans after facts change. Keeps a valid plan; otherwise proposes, or holds what cannot run. */
function evaluate(state: DinnerState, now: Minute, reason: string): { effect: FactsResult['effect']; questions: string[] } {
  const previousOpen = openProposal(state);
  const previousHeld = heldTasks(state);
  supersedeOpen(state);
  const { spec, unknown } = assumedSpec(state, now, previousHeld);
  const questions = unknown.map((id) => `Has "${taskOf(state.spec, id)!.label}" started?`);

  if (!state.confirmed) {
    const plan = solve({ spec, now });
    if (!plan) {
      bump(state, now, 'infeasible', 'No schedule satisfies these constraints. Something needs to change.');
      return { effect: 'infeasible', questions };
    }
    const p = newProposal(state, 'setup', now, reason, [optionFrom(spec, 'setup', plan, now)]);
    bump(state, now, 'proposal', `Plan ready for the host to confirm: ${p.options[0]!.summary}.`);
    return { effect: 'setup', questions };
  }

  const plan = state.plan!;
  const change = decideChange(spec, plan, now);
  const issues = change.issues;
  const problems = issues.map((i) => i.text);
  if (change.effect === 'none') {
    if (previousOpen) bump(state, now, 'proposal', 'The open decision is no longer needed: the current plan still works.');
    releaseHolds(state, now, 'The current plan works again.');
    return { effect: 'none', questions };
  }
  if (change.effect === 'standing-order') {
    const opt = change.option;
    newProposal(state, 'standing-order', now, `${reason} ${problems.join('; ')}.`, [opt]);
    state.holds = null;
    bump(state, now, 'proposal', `Reorder within standing orders: ${changedTasks(state.spec, plan.placements, opt.placements)}. Times of courses and cooks stay the same.`);
    return { effect: 'standing-order', questions };
  }
  const options = change.effect === 'host-choice' ? change.options : [];
  if (options.length === 0) {
    // Nothing to choose from: stop what cannot run, keep everything independent.
    const tasks = blockedBy(spec, issues);
    state.holds = { tasks, since: now, factsRevision: state.factsRevision, reason: `${problems.join('; ')}` };
    const names = tasks.map((t) => `"${taskOf(state.spec, t)!.label}"`).join(', ');
    bump(state, now, 'hold', `${problems.join('; ')}. No alternative within ${SEARCH_HORIZON / 60} hours of the current times; the host must decide what to change. On hold: ${names || 'nothing'}. Everything else continues.`);
    return { effect: 'infeasible', questions };
  }
  state.holds = null;
  if (previousOpen?.kind === 'host-choice') carryOver(state, previousOpen, options, now);
  const p = newProposal(state, 'host-choice', now, `${reason} ${problems.join('; ')}.`, options);
  bump(state, now, 'proposal', `Host decision needed: ${p.options.filter((o) => o.status === 'open').map((o) => `${o.id}) ${o.summary}`).join(' or ')}.${p.options.filter((o) => o.status !== 'open').map((o) => ` ${o.id} withdrawn: ${o.note}.`).join('')} On hold meanwhile: ${p.suspendedTasks.map((t) => `"${taskOf(state.spec, t)!.label}"`).join(', ') || 'nothing'}.`);
  return { effect: 'host-choice', questions };
}

/** Keeps option letters stable across re-evaluation and shows what became impossible. */
function carryOver(state: DinnerState, previous: Proposal, options: Option[], now: Minute): void {
  const key = (o: Option) => JSON.stringify(o.courses);
  const used = new Set<string>();
  for (const o of options) {
    const match = previous.options.find((x) => key(x) === key(o));
    if (match) { o.id = match.id; used.add(match.id); }
  }
  let next = 0;
  for (const o of options) {
    if (previous.options.some((x) => x.id === o.id && key(x) === key(o))) continue;
    while (previous.options.some((x) => x.id === String.fromCharCode(65 + next)) || options.some((x) => x !== o && x.id === String.fromCharCode(65 + next))) next++;
    o.id = String.fromCharCode(65 + next++);
  }
  for (const old of previous.options) {
    if (used.has(old.id)) continue;
    const why = old.binding.length
      ? `no longer possible at ${label(state.spec, now)}: ${old.binding.map((b) => `"${taskOf(state.spec, b.task)!.label}" had to start by ${label(state.spec, b.startBy)}`).join(', ')}`
      : `no longer possible at ${label(state.spec, now)}`;
    options.push({ ...clone(old), status: 'withdrawn', note: old.note ?? why });
  }
  options.sort((a, b) => a.id.localeCompare(b.id));
}

function changedTasks(spec: DinnerSpec, before: Record<string, Interval>, after: Record<string, Interval>): string {
  return spec.tasks
    .filter((t) => JSON.stringify(before[t.id]) !== JSON.stringify(after[t.id]))
    .map((t) => `"${t.label}" ${span(spec, after[t.id]!)}`)
    .join(', ');
}

// ---------------------------------------------------------------- commits

function commit(state: DinnerState, p: Proposal, o: Option, now: Minute, by: PlanSnapshot['committedBy']): PlanSnapshot {
  const { spec, unknown } = assumedSpec(state, now);
  const moved = new Set(spec.tasks.filter((t) => JSON.stringify(state.plan?.placements[t.id]) !== JSON.stringify(o.placements[t.id])).map((t) => t.id));
  const blocking = unknown.filter((id) => moved.has(id) || spec.tasks.some((x) => moved.has(x.id) && x.id !== id &&
    (x.resources.some((r) => taskOf(spec, id)!.resources.includes(r)) || x.assignee === taskOf(spec, id)!.assignee)));
  if (blocking.length) fail('status_unknown', `Confirm first whether ${blocking.map((t) => `"${taskOf(state.spec, t)!.label}"`).join(', ')} started.`);
  for (const t of spec.tasks) if (t.assignee !== o.assignees[t.id]) fail('assignee_changed', `"${t.label}" changed hands since this option was prepared.`);
  const problems = validatePlan(spec, { placements: o.placements, courses: o.courses }, now);
  if (problems.length) fail('no_longer_feasible', `Option ${o.id} no longer works at ${label(state.spec, now)}: ${problems.join('; ')}.`);
  state.planRevision += 1;
  const snap: PlanSnapshot = {
    revision: state.planRevision, placements: clone(o.placements), courses: clone(o.courses), assignees: clone(o.assignees),
    committedAt: now, committedBy: by, reason: p.reason, proposalId: p.id, optionId: o.id,
  };
  state.plan = snap;
  state.confirmed = true;
  p.status = 'committed';
  o.status = 'chosen';
  for (const other of p.options) if (other !== o && other.status === 'open') other.status = 'withdrawn';
  return snap;
}

function findOpen(state: DinnerState, proposalId: string, optionId: string, factsRevision: number): { p: Proposal; o: Option } {
  const p = state.proposals.find((x) => x.id === proposalId);
  if (!p) return fail('unknown_proposal', `No proposal ${proposalId}.`);
  if (p.status !== 'open') fail('stale_proposal', `Proposal ${proposalId} is ${p.status}. Read the dinner again.`);
  if (p.draftId !== state.draftId || p.specHash !== specHashOf(state)) {
    fail('stale_draft', `Proposal ${proposalId} was prepared for different dinner details. Review the current plan again.`);
  }
  if (factsRevision !== state.factsRevision || p.factsRevision !== state.factsRevision) {
    fail('stale_revision', `The situation changed (revision ${state.factsRevision}, you saw ${factsRevision}). Review again.`);
  }
  const o = p.options.find((x) => x.id === optionId);
  if (!o) return fail('unknown_option', `Proposal ${proposalId} has no option ${optionId}.`);
  if (o.status !== 'open') fail('option_unavailable', `Option ${optionId} is ${o.status}${o.note ? `: ${o.note}` : ''}.`);
  return { p, o };
}

/** Agent commit. Only standing-order reorders that keep course times and cooks. */
export function commitStandingOrder(state: DinnerState, input: { proposalId: string; optionId: string; factsRevision: number }, now: Minute): PlanSnapshot {
  const { p, o } = findOpen(state, input.proposalId, input.optionId, input.factsRevision);
  if (p.kind !== 'standing-order') fail('host_consent_required', 'This change needs the host. Ask them to choose on the host console.');
  const plan = state.plan!;
  if (JSON.stringify(o.courses) !== JSON.stringify(plan.courses)) fail('outside_standing_orders', 'Standing orders cannot move a course.');
  if (JSON.stringify(o.assignees) !== JSON.stringify(plan.assignees)) fail('outside_standing_orders', 'Standing orders cannot change who cooks.');
  if (Object.keys(o.placements).sort().join() !== Object.keys(plan.placements).sort().join()) fail('outside_standing_orders', 'Standing orders cannot add or drop dishes.');
  const snap = commit(state, p, o, now, 'standing-order');
  bump(state, now, 'commit', `Plan revision ${snap.revision} under standing orders: ${changedTasks(state.spec, plan.placements, snap.placements)}.`);
  return snap;
}

/**
 * Starts an option depended on whose deadline has passed with no report that
 * settles them. While any remain, the option cannot be chosen: the cook must
 * answer first. Empty before the deadline.
 */
export function unconfirmedBindings(state: DinnerState, o: Option, now: Minute): Binding[] {
  if (o.expiresAt === null || now <= o.expiresAt) return [];
  return o.binding.filter((b) => {
    const f = statusFact(state, b.task);
    return !(f?.kind === 'not_started' && f.at! > b.startBy);
  });
}

/** Planned tasks whose agreed start passed with no report, assumed on schedule and asked about. */
export function unknownTasks(state: DinnerState, now: Minute): string[] {
  return assumedSpec(state, now).unknown;
}

/** Host consent from the local console. Bound to proposal, option and revision; single use. */
export function hostApprove(state: DinnerState, input: { proposalId: string; optionId: string; factsRevision: number; consentId: string }, now: Minute): PlanSnapshot {
  if (state.consents.some((c) => c.id === input.consentId)) fail('consent_reused', 'This approval was already used.');
  const { p, o } = findOpen(state, input.proposalId, input.optionId, input.factsRevision);
  if (unconfirmedBindings(state, o, now).length) {
    fail('status_unknown', `Option ${o.id} needed ${o.binding.map((b) => `"${taskOf(state.spec, b.task)!.label}" started by ${label(state.spec, b.startBy)}`).join(', ')}. Confirm whether it started.`);
  }
  const before = state.plan;
  const snap = commit(state, p, o, now, 'host-console');
  state.consents.push({ id: input.consentId, proposalId: p.id, optionId: o.id, factsRevision: input.factsRevision, at: now, via: 'local-host-console' });
  bump(state, now, 'commit', `Host chose ${p.kind === 'setup' ? 'the plan' : `option ${o.id}`} on the local console: ${o.summary}. Plan revision ${snap.revision}${before ? `; ${changedTasks(state.spec, before.placements, snap.placements) || 'no task moves'}` : ''}.`);
  return snap;
}

// ---------------------------------------------------------------- sweep, actions, delivery

/** Withdraws options whose deadline passed when the facts prove it. Returns questions for unknown cases. */
export function sweep(state: DinnerState, now: Minute): string[] {
  const p = openProposal(state);
  const unknownTasks: string[] = [];
  if (!p) return unknownTasks;
  for (const o of p.options) {
    if (o.status !== 'open' || o.expiresAt === null || now <= o.expiresAt) continue;
    const unknown = o.binding.filter((b) => {
      const f = statusFact(state, b.task);
      return !(f && f.at! > b.startBy) && taskOf(state.spec, b.task)!.status === 'planned';
    });
    if (unknown.length) {
      for (const b of unknown) if (!unknownTasks.includes(b.task)) unknownTasks.push(b.task);
      continue;
    }
    const { spec } = assumedSpec(state, now);
    if (validatePlan(spec, { placements: o.placements, courses: o.courses }, now).length === 0) continue;
    if (solve({ spec, now, courseTimes: o.courses })) continue;
    o.status = 'withdrawn';
    o.note = `expired after ${label(state.spec, o.expiresAt)}; ${o.binding.map((b) => `"${taskOf(state.spec, b.task)!.label}" had not started`).join(', ')}`;
    bump(state, now, 'expired', `Option ${o.id} (${o.summary}) withdrawn: ${o.note}.`);
  }
  return unknownTasks;
}

function instructionLines(state: DinnerState, recipient: string): string[] {
  const spec = state.spec;
  const plan = state.plan;
  const open = openProposal(state);
  const lines: string[] = [];
  const holds = state.holds;
  const held = heldTasks(state);
  if (recipient === 'host') {
    if (holds) {
      const names = holds.tasks.map((t) => `"${taskOf(spec, t)?.label ?? t}"`).join(', ');
      lines.push(`Problem since ${label(spec, holds.since)}: ${holds.reason}. No option found. On hold: ${names || 'nothing'}; everything else continues. Tell me what to change.`);
    }
    if (open && open.kind !== 'standing-order') {
      for (const o of open.options) {
        const req = o.binding.map((b) => `${nameOf(spec, b.person)} must start "${taskOf(spec, b.task)!.label}" by ${label(spec, b.startBy)}`).join('; ');
        lines.push(`Decision ${open.id} option ${o.id} [${o.status}]: ${o.summary}${req && o.status === 'open' ? ` (${req})` : ''}${o.note ? ` (${o.note})` : ''}.`);
      }
    }
    if (plan) lines.push(`Current plan: ${summarize(spec, plan.courses)}.`);
    return lines;
  }
  if (!plan) return lines;
  for (const t of spec.tasks) {
    if (plan.assignees[t.id] !== recipient || !plan.placements[t.id]) continue;
    // A started task shows its recorded times, which may differ from the plan.
    const at = t.status === 'started' && t.locked ? t.locked : plan.placements[t.id]!;
    if (t.status === 'done') continue;
    if (open && open.suspendedTasks.includes(t.id)) lines.push(`${t.label}: ON HOLD, waiting for the host's decision.`);
    else if (held.includes(t.id)) lines.push(`${t.label}: ON HOLD, it cannot run as planned. Waiting for the host.`);
    else lines.push(`${t.label}: ${span(spec, at)}${t.status === 'started' ? ' (under way)' : ''}.`);
  }
  return lines;
}

/** The same tasks as instructionLines, as data. None for the host. */
function cardTasks(state: DinnerState, recipient: string): Record<string, CardTask> | undefined {
  const plan = state.plan;
  if (recipient === 'host' || !plan) return undefined;
  const open = openProposal(state);
  const held = heldTasks(state);
  const out: Record<string, CardTask> = {};
  for (const t of state.spec.tasks) {
    if (plan.assignees[t.id] !== recipient || !plan.placements[t.id] || t.status === 'done') continue;
    const at = t.status === 'started' && t.locked ? t.locked : plan.placements[t.id]!;
    const hold = open && open.suspendedTasks.includes(t.id) ? 'decision' : held.includes(t.id) ? 'infeasible' : null;
    out[t.id] = { label: t.label, at: [at[0], at[1]], status: t.status, hold };
  }
  return out;
}

const recipientsOf = (state: DinnerState): string[] => ['host', ...state.spec.people.map((p) => p.id)];

function cueLines(state: DinnerState, now: Minute): Array<{ recipient: string; task: Task; at: Interval }> {
  const plan = state.plan;
  if (!plan) return [];
  const held = heldTasks(state);
  return state.spec.tasks
    .filter((t) => t.status === 'planned' && plan.placements[t.id] && plan.assignees[t.id])
    .filter((t) => !held.includes(t.id))
    .map((t) => ({ recipient: plan.assignees[t.id]!, task: t, at: plan.placements[t.id]! }))
    .filter((c) => c.at[0] <= now && now < c.at[1]);
}

/** Everything that should be delivered now, given the current version. */
export function dueActions(state: DinnerState, now: Minute, unknownTasks: string[] = []): Action[] {
  const actions: Action[] = [];
  const rev = state.planRevision;
  for (const r of recipientsOf(state)) {
    const lines = instructionLines(state, r);
    const last = state.cards[r];
    if (lines.length === 0 && !last) continue;
    const h = hash(lines);
    if (last?.hash === h) continue;
    // The id names the transition (n-th update to this card, to this content),
    // so a card may return to an earlier content and a retry is still deduped.
    const seq = (last?.seq ?? 0) + 1;
    const tasks = cardTasks(state, r);
    const courses = tasks && state.plan ? { ...state.plan.courses } : undefined;
    actions.push({ actionId: `card:${r}:${seq}:${h}`, kind: 'card_update', recipient: r, planRevision: rev, lines, reason: last ? 'Instructions changed.' : 'First instructions.', ...(tasks ? { tasks, courses } : {}) });
  }
  for (const c of cueLines(state, now)) {
    // Functional identity: who starts which task at which minute. A new plan
    // revision that keeps it does not repeat the cue; moving the start does.
    actions.push({
      actionId: `cue:${c.recipient}:${c.task.id}@${c.at[0]}`, kind: 'cue', recipient: c.recipient, planRevision: rev,
      lines: [`Now: ${c.task.label} (${span(state.spec, c.at)}).`], reason: 'Start time reached.', task: c.task.id,
    });
  }
  const { unknown } = assumedSpec(state, now);
  const asks = new Map<string, string>();
  for (const id of unknown) {
    const t = taskOf(state.spec, id)!;
    asks.set(id, `Has "${t.label}" started? Please reply "started" or "not started".`);
  }
  for (const id of unknownTasks) {
    const t = taskOf(state.spec, id);
    if (t && !asks.has(t.id)) asks.set(t.id, `Has "${t.label}" started? Please reply "started" or "not started".`);
  }
  for (const [id, line] of asks) {
    const t = taskOf(state.spec, id)!;
    const to = t.assignee ?? 'host';
    const last = statusFact(state, id);
    actions.push({ actionId: `ask:${to}:${id}:${last?.id ?? 'none'}`, kind: 'question', recipient: to, planRevision: rev, lines: [line], reason: 'Status unknown; not deduced from silence.', task: id });
  }
  return actions.filter((a) => !state.deliveries.some((d) => d.actionId === a.actionId));
}

export interface DeliverResult {
  delivered: boolean;
  action: Action;
  card: string[];
}

/** Delivers one action to a local task card after rechecking version, recipient and uniqueness. */
export function deliver(state: DinnerState, input: { actionId: string; planRevision: number; recipient?: string }, now: Minute): DeliverResult {
  if (state.deliveries.some((d) => d.actionId === input.actionId)) fail('duplicate', `Action ${input.actionId} was already delivered.`);
  if (input.planRevision !== state.planRevision) fail('stale_revision', `Action was prepared for plan revision ${input.planRevision}; current is ${state.planRevision}.`);
  const unknownTasks = sweep(clone(state), now);
  const action = dueActions(state, now, unknownTasks).find((a) => a.actionId === input.actionId);
  if (!action) fail('not_due', `Action ${input.actionId} is not due under the current plan. It may have been superseded.`);
  if (input.recipient && input.recipient !== action!.recipient) fail('wrong_recipient', `Action ${input.actionId} is for ${action!.recipient}.`);
  const a = action!;
  const record: Delivery = { actionId: a.actionId, kind: a.kind, recipient: a.recipient, planRevision: a.planRevision, at: now, lines: a.lines };
  if (a.tasks) record.tasks = a.tasks;
  if (a.courses) record.courses = a.courses;
  if (a.task) record.task = a.task;
  state.deliveries.push(record);
  const prev = state.cards[a.recipient];
  if (a.kind === 'card_update') state.cards[a.recipient] = { seq: (prev?.seq ?? 0) + 1, revision: a.planRevision, at: now, lines: a.lines, hash: hash(a.lines), notices: prev?.notices ?? [], ...(a.tasks ? { tasks: a.tasks, courses: a.courses } : {}) };
  else state.cards[a.recipient] = { ...(prev ?? { seq: 0, revision: a.planRevision, at: now, lines: [], hash: hash([]) }), notices: [...(prev?.notices ?? []), `${label(state.spec, now)} ${a.lines.join(' ')}`].slice(-3) };
  bump(state, now, 'delivery', `Local card for ${a.recipient === 'host' ? 'the host' : nameOf(state.spec, a.recipient)}: ${a.lines.join(' ')}`);
  record.version = state.version;
  return { delivered: true, action: a, card: state.cards[a.recipient]?.lines ?? [] };
}

// ---------------------------------------------------------------- views

export function view(state: DinnerState, now: Minute) {
  const spec = state.spec;
  const open = openProposal(state);
  const { unknown } = assumedSpec(state, now);
  return {
    dinnerId: state.dinnerId,
    version: state.version,
    factsRevision: state.factsRevision,
    planRevision: state.planRevision,
    now: label(spec, now),
    nowMinute: now,
    confirmed: state.confirmed,
    people: spec.people.map((p) => ({ id: p.id, name: p.name, availableFrom: label(spec, p.availableFrom) })),
    items: spec.items.map((i) => ({ id: i.id, label: i.label, holder: i.holder ? nameOf(spec, i.holder) : 'kitchen' })),
    plan: state.plan && {
      revision: state.plan.revision,
      courses: Object.fromEntries(spec.courses.map((c) => [c.label, label(spec, state.plan!.courses[c.id]!)])),
      tasks: spec.tasks.map((t) => ({
        id: t.id, label: t.label, cook: nameOf(spec, state.plan!.assignees[t.id] ?? null),
        time: state.plan!.placements[t.id] ? span(spec, state.plan!.placements[t.id]!) : 'unscheduled',
        status: unknown.includes(t.id) ? 'unknown (asked)' : t.status,
        onHold: heldTasks(state).includes(t.id),
      })),
      committedBy: state.plan.committedBy,
    },
    openProposal: open && {
      id: open.id, kind: open.kind, factsRevision: open.factsRevision, reason: open.reason,
      options: open.options.map((o) => ({
        id: o.id, summary: o.summary, status: o.status, note: o.note,
        expiresAfter: o.expiresAt === null ? null : label(spec, o.expiresAt),
        requires: o.binding.map((b) => `${nameOf(spec, b.person)} starts "${taskOf(spec, b.task)!.label}" by ${label(spec, b.startBy)}`),
        tasks: Object.fromEntries(Object.entries(o.placements).map(([k, v]) => [k, span(spec, v)])),
      })),
      onHold: open.suspendedTasks,
      approval: open.kind === 'standing-order' ? 'agent may commit under standing orders' : 'host must choose on the local host console',
    },
    hold: state.holds && {
      since: label(spec, state.holds.since), reason: state.holds.reason,
      tasks: state.holds.tasks.map((t) => taskOf(spec, t)?.label ?? t),
      note: 'No alternative found. These tasks stay on hold until a new fact makes the plan work or the host changes something.',
    },
    dependencies: describeDependencies(spec),
    recentTimeline: state.timeline.slice(-8).map((e) => `v${e.version} ${label(spec, e.at)} ${e.kind}: ${e.text}`),
  };
}

export const _test = { assumedSpec, compareRank, instructionLines, hash };
