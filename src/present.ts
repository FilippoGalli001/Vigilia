// Presentation layer for the dashboard: short sentences, display names and
// states, derived only from a projected view. A live view and a frame saved
// earlier go through this same function, so a recording is shown with today's
// wording without ever being rewritten. Nothing here schedules or decides.
import type { Bar, CardLine, DashboardView, Notice, ObservedCall, OptionView } from './projection.ts';

export type ServeStatus = 'confirmed' | 'proposed' | 'choice' | 'at-risk' | 'none';

export interface OpenClawLine {
  /** 'log': calls observed in the plugin's own log; 'none': no OpenClaw log in this view. */
  source: 'log' | 'none';
  /** Last relevant action, in plain English, or null. */
  text: string | null;
  /** Computer time of that action (HH:MM:SS), not the dinner clock. */
  at: string | null;
  /** Blocked attempts for this dinner so far. Zero when there is no log. */
  blocked: number;
  /** True while a block is the latest action; afterwards the count is history. */
  blockedRecent: boolean;
  blockedTool: string | null;
  /** Set only when every blocked entry carries a reason from the log and they all say the same thing. */
  blockedReason: string | null;
  /** The shared cause, when every blocked entry has one: outdated revision or an action already delivered. */
  blockedKind: 'stale' | 'duplicate' | null;
  /** A one-line summary for blocks with one shared cause, e.g. "Two duplicate card updates blocked". */
  blockedSummary: string | null;
  reasonSource: string | null;
}

export interface OptionDisplay {
  id: string;
  status: string;
  needs: string | null;
  why: string | null;
  waitingFor: string | null;
  canPreview: boolean;
}

export interface Display {
  event: string;
  effect: string | null;
  ask: string | null;
  cards: string | null;
  serve: { status: ServeStatus; time: string; label: string; note: string | null };
  attention: Array<{ kind: 'awaiting' | 'hold'; text: string }>;
  lead: string | null;
  options: OptionDisplay[];
  openclaw: OpenClawLine;
  /** Full task label → short display name. */
  names: Record<string, string>;
}

export type PresentedView = DashboardView & { display: Display };

export interface LogExcerptEntry {
  shownAs: string;
  kind: string;
  tool: string;
  trigger?: string | null;
  blocked?: boolean;
  reason?: string;
}

// ---------------------------------------------------------------- words

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const joinAnd = (xs: string[]) => xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`;
const plural = (short: string) => /[^s]s$/i.test(short);
const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`;

/** Short display name for a task label: its last word, unless two labels would share it. */
export function shortNames(labels: string[]): Record<string, string> {
  const unique = [...new Set(labels)];
  const guess = (l: string) => {
    const words = l.trim().split(/\s+/);
    if (words.length < 2) return l.trim();
    return upperFirst(words.at(-1)!.replace(/[^\p{L}\p{N}-]/gu, '')) || l.trim();
  };
  const out: Record<string, string> = {};
  for (const l of unique) {
    const g = guess(l);
    out[l] = unique.some((o) => o !== l && guess(o).toLowerCase() === g.toLowerCase()) ? l : g;
  }
  return out;
}

/** "the rolls", "the tart". */
const the = (short: string) => `the ${lowerFirst(short)}`;

interface ParsedFact {
  kind: 'delay' | 'expected_at' | 'arrived' | 'started' | 'not_started' | 'done' | 'extended' | 'custody' | 'other';
  subject: string;
  minutes: number | null;
  at: string | null;
  time: string;
  /** Minute the fact was recorded, from the dinner origin. Absent in older frames. */
  recordedAt?: number;
  quote: string | null;
  reporter: string | null;
  text: string;
}

/** Reads the engine's own fact sentence (describeFact) back into its parts. */
export function parseFact(f: { time: string; text: string; quote: string | null; recordedAt?: number }): ParsedFact {
  const reporter = /\(reported as (.+?), unverified\)/.exec(f.text)?.[1] ?? null;
  const text = f.text.replace(/\s*\(reported as .+?, unverified\)/, '').replace(/\.$/, '');
  const base = { time: f.time, quote: f.quote, reporter, text, minutes: null, at: null, ...(typeof f.recordedAt === 'number' ? { recordedAt: f.recordedAt } : {}) };
  let m: RegExpExecArray | null;
  if ((m = /^"(.+)" needs (\d+) more min$/.exec(text))) return { ...base, kind: 'extended', subject: m[1]!, minutes: Number(m[2]) };
  if ((m = /^"(.+)" not started as of (\d\d:\d\d)$/.exec(text))) return { ...base, kind: 'not_started', subject: m[1]!, at: m[2]! };
  if ((m = /^"(.+)" started at (\d\d:\d\d)$/.exec(text))) return { ...base, kind: 'started', subject: m[1]!, at: m[2]! };
  if ((m = /^"(.+)" done at (\d\d:\d\d)$/.exec(text))) return { ...base, kind: 'done', subject: m[1]!, at: m[2]! };
  if ((m = /^(.+?) is (-?\d+) min late$/.exec(text))) return { ...base, kind: 'delay', subject: m[1]!, minutes: Number(m[2]) };
  if ((m = /^(.+?) expected at (\d\d:\d\d)$/.exec(text))) return { ...base, kind: 'expected_at', subject: m[1]!, at: m[2]! };
  if ((m = /^(.+?) arrived at (\d\d:\d\d)$/.exec(text))) return { ...base, kind: 'arrived', subject: m[1]!, at: m[2]! };
  if (/ is (with .+|in the kitchen) as of /.test(text)) return { ...base, kind: 'custody', subject: text };
  return { ...base, kind: 'other', subject: text };
}

function factSentence(f: ParsedFact, names: Record<string, string>): string {
  const short = names[f.subject] ?? f.subject;
  const many = plural(short);
  switch (f.kind) {
    case 'delay': return f.minutes! >= 0 ? `${f.subject} is ${minutes(f.minutes!)} late.` : `${f.subject} is ${minutes(-f.minutes!)} early.`;
    case 'expected_at': return `${f.subject} is now expected at ${f.at}.`;
    case 'arrived': return `${f.subject} arrived at ${f.at}.`;
    case 'started': return `${upperFirst(the(short))} started at ${f.at}.`;
    case 'not_started': return `${upperFirst(the(short))} ${many ? 'have' : 'has'} not started.`;
    case 'done': return `${upperFirst(the(short))} ${many ? 'are' : 'is'} done.`;
    case 'extended': return `${upperFirst(the(short))} ${many ? 'need' : 'needs'} ${f.minutes} more minute${f.minutes === 1 ? '' : 's'}.`;
    default: return `${upperFirst(f.text)}.`;
  }
}

// ---------------------------------------------------------------- times

/**
 * Clock time "HH:MM" to minutes from the dinner origin, for frames that carry
 * only clock times. The origin comes from the frame's own clock; times up to
 * 12 hours before it count as earlier, the rest as later, so 00:05 after a
 * 23:00 origin is 65 and not -1375. Never compare clock strings directly.
 */
export function minuteOf(view: Pick<DashboardView, 'clock'>, hhmm: string): number | null {
  const m = /^(\d\d):(\d\d)$/.exec(hhmm);
  const c = /^(\d\d):(\d\d)$/.exec(view.clock.time);
  if (!m || !c) return null;
  const origin = Number(c[1]) * 60 + Number(c[2]) - view.clock.now;
  let d = (((Number(m[1]) * 60 + Number(m[2]) - origin) % 1440) + 1440) % 1440;
  if (d > 720) d -= 1440;
  return d;
}

// ---------------------------------------------------------------- courses

/** Course label → time and minute in the plan the page shows as current. */
function currentCourses(view: DashboardView): Map<string, { time: string; minute: number | null }> {
  const out = new Map<string, { time: string; minute: number | null }>();
  for (const m of view.timeline?.courses ?? []) {
    for (const label of m.label.split(' · ')) out.set(label, { time: m.time, minute: typeof m.minute === 'number' ? m.minute : minuteOf(view, m.time) });
  }
  return out;
}

/** What an option does to the course times, in words. */
function optionPhrase(o: OptionView, now: Map<string, { time: string; minute: number | null }>, withTime: boolean, minuteOfTime: (t: string) => number | null): string {
  const moved = o.courses.filter((c) => now.get(c.label)?.time !== c.time);
  if (!moved.length) return withTime ? `keep ${lowerFirst(o.title)}` : 'keep the times';
  const main = o.courses[0]!;
  const later = (c: { label: string; time: string; minute?: number }) => {
    const before = now.get(c.label)?.minute ?? null;
    const after = typeof c.minute === 'number' ? c.minute : minuteOfTime(c.time);
    return before === null || (after !== null && before < after);
  };
  const allSame = o.courses.every((c) => c.time === main.time);
  if (moved.some((c) => c.label === main.label)) {
    if (withTime) return allSame && o.courses.length > 1 ? `move everything to ${main.time}` : `move ${lowerFirst(main.label)} to ${main.time}`;
    return `move ${lowerFirst(main.label)}`;
  }
  const what = joinAnd(moved.map((c) => the(c.label)));
  if (withTime) return `serve ${what} at ${moved[0]!.time}`;
  return `serve ${what} ${moved.every(later) ? 'later' : 'earlier'}`;
}

// ---------------------------------------------------------------- OpenClaw line

const ACTION: Record<string, [ok: string, refused: string]> = {
  draft_dinner: ['drafted the plan from the pasted chat', 'asked a question before drafting'],
  preview_change: ['recorded a chat message', 'could not record a chat message'],
  commit_change: ['applied a reorder allowed by the standing orders', 'was refused a reorder'],
  deliver_cue: ['delivered a local card', 'was refused a delivery'],
  due_actions: ['checked what is due', 'could not check what is due'],
};

const COUNT_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const countWord = (n: number): string => COUNT_WORDS[n] ?? String(n);

function openclawLine(observed: ObservedCall[] | null): OpenClawLine {
  if (observed === null) return { source: 'none', text: null, at: null, blocked: 0, blockedRecent: false, blockedTool: null, blockedReason: null, blockedKind: null, blockedSummary: null, reasonSource: null };
  const blockedCalls = observed.filter((o) => o.kind === 'hook' && o.blocked);
  let text: string | null = null;
  let at: string | null = null;
  let recent = false;
  for (let i = observed.length - 1; i >= 0; i--) {
    const o = observed[i]!;
    if (o.kind === 'hook' && o.blocked) {
      text = `blocked a ${o.tool === 'deliver_cue' ? 'delivery' : o.tool} attempt before it ran${o.trigger === 'cron' ? ' (scheduled wake)' : ''}`;
      at = o.at;
      recent = true;
      break;
    }
    if (o.kind !== 'tool' || o.tool === 'due_actions') continue;
    const words = ACTION[o.tool] ?? [`called ${o.tool}`, `was refused ${o.tool}`];
    const hook = observed.slice(Math.max(0, i - 2), i).reverse().find((h) => h.kind === 'hook' && h.tool === o.tool && !h.blocked);
    const via = hook?.trigger === 'cron' ? ' on a scheduled wake' : hook?.trigger === 'user' ? ' after a chat message' : '';
    text = `${o.ok ? words[0] : words[1]}${via}`;
    at = o.at;
    break;
  }
  const reasons = blockedCalls.map((b) => b.reason ?? null);
  const verified = reasons.length > 0 && reasons.every((r) => r !== null);
  const stale = verified && reasons.every((r) => /^Stale instruction/.test(r!));
  // "Action card:bea:4:… was already delivered." Each block keeps its own reason in the trace;
  // the summary names the shared cause only when every block has it.
  const already = verified ? reasons.map((r) => /^Action (\S+) was already delivered\.$/.exec(r!)?.[1] ?? null) : [];
  const duplicate = verified && already.every((id) => id !== null);
  const tools = [...new Set(blockedCalls.map((b) => b.tool))];
  const kind = stale ? 'stale' as const : duplicate ? 'duplicate' as const : null;
  const cards = duplicate && already.every((id) => id!.startsWith('card:'));
  const n = blockedCalls.length;
  const summary = kind === 'duplicate'
    ? `${countWord(n)} duplicate ${cards ? (n === 1 ? 'card update' : 'card updates') : n === 1 ? 'delivery' : 'deliveries'} blocked`
    : null;
  return {
    source: 'log', text, at,
    blocked: n,
    blockedRecent: recent,
    blockedTool: tools.length === 1 ? tools[0]! : null,
    blockedReason: verified ? (stale ? 'prepared for an outdated plan revision' : new Set(reasons).size === 1 ? reasons[0]! : null) : null,
    blockedKind: kind,
    blockedSummary: summary,
    reasonSource: verified ? [...new Set(blockedCalls.map((b) => b.reasonSource ?? 'plugin log'))].join(', ') : null,
  };
}

/** Adds reasons from a sanitized log excerpt to blocked hook entries that match exactly. */
export function withLogExcerpt(observed: ObservedCall[] | null, excerpt: LogExcerptEntry[], source: string): ObservedCall[] | null {
  if (!observed || !excerpt.length) return observed;
  const pool = excerpt.filter((e) => e.kind === 'hook' && e.blocked && e.reason);
  return observed.map((o) => {
    if (o.kind !== 'hook' || !o.blocked || o.reason) return o;
    const i = pool.findIndex((e) => e.shownAs === o.at && e.tool === o.tool && (e.trigger ?? null) === (o.trigger ?? null));
    if (i < 0) return o;
    const [e] = pool.splice(i, 1);
    return { ...o, reason: e!.reason!, reasonSource: source };
  });
}

// ---------------------------------------------------------------- present

export function present(input: DashboardView, opts: { excerpt?: LogExcerptEntry[]; excerptSource?: string } = {}): PresentedView {
  const view = structuredClone(input) as DashboardView;
  if (opts.excerpt) view.proof.observed = withLogExcerpt(view.proof.observed, opts.excerpt, opts.excerptSource ?? 'log excerpt');
  // The source chip already says it is a recording.
  view.chips = view.chips.filter((c) => c.kind !== 'recorded');

  const tl = view.timeline;
  const labels = [...(tl?.bars ?? []), ...(tl?.before?.bars ?? []), ...(tl?.previews.flatMap((p) => p.bars) ?? [])].map((b) => b.label);
  for (const p of view.people) for (const l of p.lines) if (l.label) labels.push(l.label);
  for (const f of view.proof.facts) { const p = parseFact(f); if (['started', 'not_started', 'done', 'extended'].includes(p.kind)) labels.push(p.subject); }
  const names = shortNames(labels);
  const shortOf = (label: string) => names[label] ?? label;

  // Bars: display name, and a started task whose planned end has passed with no "done".
  const now = view.clock.now;
  const elapsed = new Set<string>();
  const mark = (b: Bar) => {
    b.short ??= shortOf(b.label);
    if (b.state === 'started' && b.end <= now) { b.elapsed = true; elapsed.add(b.label); }
  };
  tl?.bars.forEach(mark);
  tl?.before?.bars.forEach((b) => { b.short ??= shortOf(b.label); });
  tl?.previews.forEach((p) => p.bars.forEach((b) => { b.short ??= shortOf(b.label); }));

  // Cards: same "planned end passed" flag; questions answered later are history.
  const facts = view.proof.facts.map(parseFact);
  for (const p of view.people) {
    p.lines.forEach((l: CardLine) => { if (l.underway && elapsed.has(l.label)) l.elapsed = true; });
    p.notices.forEach((n: Notice) => {
      if (n.kind !== 'question') return;
      // Answered by a fact recorded at or after the question. Older frames have
      // no recording minute; there the fact's own time stands in, as before.
      const asked = typeof n.at === 'number' ? n.at : minuteOf(view, n.time);
      const answer = facts.find((f) => {
        if (!['started', 'not_started', 'done'].includes(f.kind) || !n.text.includes(`"${f.subject}"`)) return false;
        const when = f.recordedAt ?? minuteOf(view, f.time);
        return when !== null && asked !== null && when >= asked;
      });
      if (answer) n.answered = { time: answer.time, text: answer.kind === 'not_started' ? 'not started' : answer.kind === 'started' ? `started at ${answer.at}` : 'done', quote: answer.quote };
    });
  }

  const display: Display = {
    event: '', effect: null, ask: null, cards: null,
    serve: serveOf(view),
    attention: [], lead: null, options: [],
    openclaw: openclawLine(view.proof.observed),
    names,
  };

  // Who must act, and what waits.
  const dec = view.decision;
  for (const c of view.chips) {
    if (c.kind !== 'awaiting') continue;
    const who = c.text.split(' · ')[1] ?? '';
    display.attention.push({ kind: 'awaiting', text: who.toLowerCase() === 'host' ? 'Waiting for the host to confirm' : `Waiting for ${who}` });
  }
  if (dec?.kind === 'host-choice') display.attention.push({ kind: 'awaiting', text: 'Waiting for the host' });
  const held = (tl?.bars ?? []).filter((b) => b.state === 'held').map((b) => b.short!);
  if (held.length) display.attention.push({ kind: 'hold', text: `${upperFirst(joinAnd(held.map(lowerFirst)))} on hold` });

  // Options in plain words.
  const courses = currentCourses(view);
  if (dec) {
    display.options = dec.options.map((o) => {
      const req = o.requires.map((r) => /^(.+?) starts “(.+)” by (\d\d:\d\d)$/.exec(r));
      const needs = req.every(Boolean) && req.length ? `${joinAnd(req.map((m) => `${m![1]} must start ${the(shortOf(m![2]!))}`))} by ${req[0]![3]}.` : o.requires.length ? `${o.requires.join('; ')}.` : null;
      const asked = o.waitingFor ? /^Has (.+) started\? It had to start by (\d\d:\d\d)\.$/.exec(o.waitingFor.question) : null;
      const tasks = asked ? asked[1]!.split(/, | and /).map((x) => the(shortOf(x.replace(/^“|”$/g, '')))) : [];
      const why = o.state === 'needs-answer' && o.waitingFor
        ? (asked ? `${o.waitingFor.person} has not said whether ${joinAnd(tasks)} started. It had to start by ${asked[2]}.` : o.waitingFor.question)
        : o.state === 'withdrawn' && o.note
          ? o.note.replace(/“(.+?)”/g, (_, l: string) => the(shortOf(l))).replace(/^./, (c) => c.toUpperCase())
          : null;
      const status = o.state === 'open' ? (o.until && o.requires.length ? `Open until ${o.until}` : 'Open')
        : o.state === 'needs-answer' ? `Waiting for ${o.waitingFor?.person ?? 'an answer'}`
          : o.state === 'withdrawn' ? 'No longer possible' : 'Chosen';
      return {
        id: o.id, status, needs: o.state === 'withdrawn' ? null : needs, why,
        waitingFor: o.state === 'needs-answer' ? o.waitingFor?.person ?? null : null,
        canPreview: !!tl?.previews.some((p) => p.optionId === o.id) && (o.state === 'open' || o.state === 'needs-answer'),
      };
    });
    display.lead = dec.kind === 'setup' ? 'Drafted from the group chat. No card goes out until the host confirms.'
      : dec.kind === 'standing-order' ? 'Same times and same cooks, so the agent may apply this itself.'
        : held.length ? `${upperFirst(joinAnd(held.map((h) => the(h))))} wait until the host picks.` : 'Nothing moves until the host picks.';
  }

  story(view, display, facts, names, courses);
  return { ...view, display };
}

function serveOf(view: DashboardView): Display['serve'] {
  const s = view.serve;
  const dec = view.decision;
  if (s.big === '–') return { status: 'none', time: '–', label: 'No plan yet', note: null };
  const main = s.caption.split(' · ')[0] ?? 'Dinner';
  const choosable = dec?.kind === 'host-choice' ? dec.options.filter((o) => o.state === 'open' || o.state === 'needs-answer') : [];
  const others = s.others.length ? s.others.map((o) => `${o.label} ${o.time}`).join(' · ') : null;
  if (choosable.length > 1) return { status: 'choice', time: s.big, label: `${main} · proposed`, note: 'The host has not chosen yet.' };
  if (choosable.length === 1) {
    const confirmed = view.timeline?.courses.find((c) => c.label.split(' · ').includes(main))?.time ?? null;
    return { status: 'proposed', time: s.big, label: `${main} · proposed`, note: `Not confirmed yet.${confirmed ? ` Plan still says ${confirmed}.` : ''}` };
  }
  if (/at risk/.test(s.caption)) return { status: 'at-risk', time: s.big, label: `${main} · at risk`, note: 'Some tasks are on hold.' };
  if (/proposed$/.test(s.caption)) return { status: 'proposed', time: s.big, label: `${main} · proposed`, note: 'The host has not confirmed it yet.' };
  const c = view.lastCommit;
  const note = !c ? others
    : c.by === 'host-console' ? `Confirmed by the host at ${c.time}.${others ? ` ${others}.` : ''}`
      : `Same time after a reorder at ${c.time}.${others ? ` ${others}.` : ''}`;
  return { status: 'confirmed', time: s.big, label: `${main} · confirmed`, note };
}

function cardNames(view: DashboardView, revision: number): { done: string[]; due: string[] } {
  const got = new Set(view.proof.deliveries.filter((d) => d.kind === 'card update' && d.revision === revision).map((d) => d.recipient));
  const done = [...(got.has('Host') ? ['the host'] : []), ...[...got].filter((r) => r !== 'Host')];
  const due = view.people.filter((p) => p.pending.includes('card')).map((p) => p.name);
  return { done, due };
}

function cardsLine(view: DashboardView, revision: number, lead: string): string | null {
  const { done, due } = cardNames(view, revision);
  const parts: string[] = [];
  if (done.length) parts.push(`${lead} ${joinAnd(done)}.`);
  if (due.length) parts.push(`${done.length ? 'Still due' : `${lead.replace(/ for$/, '')} due`} for ${joinAnd(due)}, not delivered yet.`);
  return parts.length ? parts.join(' ') : null;
}

function story(view: DashboardView, d: Display, facts: ParsedFact[], names: Record<string, string>, courses: Map<string, { time: string; minute: number | null }>): void {
  const dec = view.decision;
  const mt = (t: string) => minuteOf(view, t);
  const last = facts.at(-1);
  const events = view.proof.events;
  const lastFactV = events.filter((e) => e.kind === 'facts').at(-1)?.version ?? 0;
  const lastCommitV = events.filter((e) => e.kind === 'commit').at(-1)?.version ?? 0;
  const cause = last ? factSentence(last, names) : '';
  const shortOf = (l: string) => names[l] ?? l;
  const summary = (() => {
    const cs = view.timeline?.courses ?? [];
    if (cs.length === 1 && cs[0]!.label.includes(' · ')) return `everything at ${cs[0]!.time}`;
    return cs.map((c) => `${lowerFirst(c.label.split(' · ').join(' and '))} at ${c.time}`).join(', then ');
  })();

  if (!view.timeline) { d.event = 'No plan yet.'; d.ask = dec ? null : 'Something in the chat needs an answer first.'; return; }
  if (dec?.kind === 'setup') {
    d.event = 'Plan drafted from the group chat.';
    d.ask = 'The host confirms it before any card goes out.';
    return;
  }
  if (view.hold) {
    d.event = cause || 'No plan fits any more.';
    d.ask = 'Nothing fits any more. What should change?';
    return;
  }
  if (dec?.kind === 'host-choice') {
    const open = dec.options.filter((o) => o.state === 'open');
    const waiting = dec.options.filter((o) => o.state === 'needs-answer');
    const gone = dec.options.filter((o) => o.state === 'withdrawn');
    if (waiting.length) {
      const w = waiting[0]!.waitingFor!;
      const m = /^Has (.+) started\? It had to start by (\d\d:\d\d)\.$/.exec(w.question);
      const what = m ? joinAnd(m[1]!.split(/, | and /).map((x) => the(shortOf(x.replace(/^“|”$/g, ''))))) : 'it';
      d.event = m ? `Has ${what} started? It had to start by ${m[2]}.` : w.question;
      d.ask = `Option ${joinAnd(waiting.map((o) => o.id))} waits for ${w.person}'s answer.`;
      return;
    }
    if (gone.length && open.length) {
      const g = gone.at(-1)!;
      const why = (g.note ?? '').replace(/“(.+?)”/g, (_, l: string) => the(shortOf(l))).replace(/\.$/, '');
      d.event = why ? `${upperFirst(why)}, so option ${g.id} is off.` : `Option ${g.id} is no longer possible.`;
      d.ask = open.length === 1 ? `${upperFirst(optionPhrase(open[0]!, courses, true, mt))}?` : `${upperFirst(open.map((o) => optionPhrase(o, courses, false, mt)).join(', or '))}?`;
      return;
    }
    d.event = cause;
    const opts = [...open];
    d.ask = opts.length === 1 ? `${upperFirst(optionPhrase(opts[0]!, courses, true, mt))}?` : `${upperFirst(opts.map((o) => optionPhrase(o, courses, false, mt)).join(', or '))}?`;
    return;
  }
  if (dec?.kind === 'standing-order') {
    d.event = cause;
    d.effect = 'A reorder with the same times and cooks is ready.';
    return;
  }

  const rev = view.planRevision;
  const c = view.lastCommit;
  if (c && lastCommitV > lastFactV && c.by === 'host-console' && rev > 1 && view.lastChoice) {
    d.event = `The host approved ${view.lastChoice.option}: ${lowerFirst(view.lastChoice.title)}.`;
    d.cards = cardsLine(view, rev, 'New cards for');
    return;
  }
  if (c && last && lastCommitV > lastFactV && c.by === 'standing-order') {
    const before = view.timeline.before?.bars ?? [];
    const earlier = before
      .map((b) => ({ b, now: view.timeline!.bars.find((x) => x.task === b.task) }))
      .filter((x) => x.now && x.now.start < x.b.start)
      .sort((a, b) => a.now!.start - b.now!.start);
    const main = d.serve.label.split(' · ')[0] ?? 'Dinner';
    const keep = `${lowerFirst(main)} ${/ and /.test(main) ? 'stay' : 'stays'} at ${d.serve.time}`;
    const first = earlier[0] ? the(shortOf(earlier[0].b.label)) : null;
    d.event = cause;
    d.effect = first ? `${upperFirst(first)} ${plural(shortOf(earlier[0]!.b.label)) ? 'go' : 'goes'} first, so ${keep}.` : `Reordered, so ${keep}.`;
    d.cards = cardsLine(view, rev, 'New cards for');
    return;
  }
  if (last && lastFactV > lastCommitV) {
    d.event = cause;
    d.effect = 'Nothing in the kitchen changes.';
    return;
  }
  d.event = `Plan confirmed: ${summary}.`;
  d.cards = rev === 1 ? cardsLine(view, rev, 'First cards for') : cardsLine(view, rev, 'New cards for');
}
