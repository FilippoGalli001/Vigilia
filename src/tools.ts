// Tool implementations shared by the OpenClaw plugin, the replay script and the
// tests. Each call is one serialized store transition. Inputs accept "HH:MM"
// clock strings or integer minutes from the dinner origin.
import { createHash } from 'node:crypto';
import type { Clock } from './clock.ts';
import type { DinnerState, DraftInput, FactInput } from './engine.ts';
import { commitStandingOrder, deliver, dueActions, FACT_KINDS, recordFacts, stripAuthority, sweep, VigiliaError, view } from './engine.ts';
import type { DinnerStore } from './store.ts';

export const DEFAULT_DINNER = 'christmas-eve';

const TIME_KEYS = new Set(['availableFrom', 'availableAt', 'time', 'agreedStart', 'at', 'locked']);

/**
 * "HH:MM" to minutes from the origin. Numbers pass through for the engine to
 * check; any other string, or an impossible clock time such as "25:61", is refused.
 */
export function toMinute(origin: string, v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new VigiliaError('bad_time', `"${v}" is not a clock time. Use HH:MM, for example 19:40.`);
  const [oh, om] = origin.split(':').map(Number) as [number, number];
  let d = Number(m[1]) * 60 + Number(m[2]) - (oh * 60 + om);
  if (d < -12 * 60) d += 24 * 60;
  return d;
}

function normalizeTimes<T>(origin: string, value: T): T {
  if (Array.isArray(value)) return value.map((v) => normalizeTimes(origin, v)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = TIME_KEYS.has(k)
        ? (Array.isArray(v) ? v.map((x) => toMinute(origin, x)) : toMinute(origin, v))
        : normalizeTimes(origin, v);
    }
    return out as T;
  }
  return value;
}

export interface ToolOutcome {
  ok: boolean;
  text: string;
  data: unknown;
}

const ok = (text: string, data: unknown): ToolOutcome => ({ ok: true, text, data });

export async function run(fn: () => Promise<ToolOutcome>): Promise<ToolOutcome> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof VigiliaError) return { ok: false, text: `Refused (${e.code}): ${e.message}`, data: { code: e.code, message: e.message } };
    const code = (e as NodeJS.ErrnoException).code ?? 'internal';
    return { ok: false, text: `Failed (${code}). Nothing was changed unless read_dinner shows it; check before retrying.`, data: { code } };
  }
}

export interface ToolEnv {
  store: DinnerStore;
  defaultClock: () => Clock;
}

const idOf = (p: { dinnerId?: string }) => p.dinnerId ?? DEFAULT_DINNER;

export function draftDinner(env: ToolEnv, params: { dinnerId?: string; draft: DraftInput }): Promise<ToolOutcome> {
  return run(async () => {
    const dropped: string[] = [];
    const raw = stripAuthority(params.draft ?? {}, dropped);
    const origin = typeof raw.origin === 'string' ? raw.origin : '19:00';
    toMinute('00:00', origin); // refuses an impossible origin before anything is converted
    const draft = normalizeTimes(origin, raw);
    const { state, draft: res } = await env.store.create(idOf(params), draft, env.defaultClock());
    if (!state) {
      return { ok: false, text: `Need answers before planning:\n- ${res.questions.join('\n- ')}`, data: { questions: res.questions, ignoredFields: dropped } };
    }
    const v = view(state, env.store.now(state));
    return ok(
      `Draft saved (version ${state.version}). The host must confirm it on the local host console; you cannot confirm it.\n`
        + `Dependencies to confirm:\n- ${res.dependencies.join('\n- ')}`,
      { view: v, dependencies: res.dependencies, ignoredFields: dropped },
    );
  });
}

export function readDinner(env: ToolEnv, params: { dinnerId?: string }): Promise<ToolOutcome> {
  return run(async () => {
    const state = env.store.read(idOf(params));
    if (!state) return { ok: false, text: 'No dinner yet. Ask the host to paste the conversation.', data: null };
    return ok('Current dinner state.', view(state, env.store.now(state)));
  });
}

export function previewChange(env: ToolEnv, params: { dinnerId?: string; facts: FactInput[]; eventKey?: string }): Promise<ToolOutcome> {
  return run(async () => {
    const facts = params.facts ?? [];
    for (const f of facts) if (!FACT_KINDS.includes(f.kind)) throw new VigiliaError('bad_fact', `Unknown fact kind "${String(f.kind)}".`);
    const eventKey = params.eventKey ?? `auto:${createHash('sha256').update(JSON.stringify(facts)).digest('hex').slice(0, 16)}`;
    const { state, result } = await env.store.update(idOf(params), (s, now) => {
      const normalized = normalizeTimes(s.spec.origin, facts);
      return recordFacts(s, { facts: normalized, eventKey }, now);
    });
    const v = view(state, env.store.now(state));
    if (result.duplicate) {
      // A receipt, not a new decision: nothing was applied, and nothing is suggested.
      const r = result.receipt!;
      return ok(`Duplicate event ${r.eventKey}: already recorded at version ${r.version} (effect then: ${r.effect}). Nothing changed and there is nothing to commit. Read the dinner for the current state.`,
        { duplicate: true, receipt: r, ignoredFields: result.ignoredFields, version: state.version });
    }
    const next = result.effect === 'standing-order' && result.proposal
      ? `Within standing orders. Commit with commit_change(proposalId="${result.proposal.id}", optionId="auto", factsRevision=${state.factsRevision}).`
      : result.effect === 'host-choice'
        ? 'Needs the host. Explain the options and their deadlines; the host chooses on the local host console.'
        : result.effect === 'clarify' ? `Nothing was recorded. Ask the questions.${result.hints.length ? ` Agent note: ${result.hints.join(' ')}` : ''}`
          : result.effect === 'infeasible' ? 'No option fits. Tasks that cannot run are on hold; tell the host what is blocked and ask what to change. Deliver the due card updates.'
            : result.effect === 'none' ? (result.alreadyKnown && !result.recorded ? 'Already on record. No kitchen changes.' : 'No kitchen changes.') : '';
    return ok(`Effect: ${result.effect}. ${next}`, { ...result, view: v });
  });
}

export function commitChange(env: ToolEnv, params: { dinnerId?: string; proposalId: string; optionId: string; factsRevision: number }): Promise<ToolOutcome> {
  return run(async () => {
    const { state, result } = await env.store.update(idOf(params), (s, now) => commitStandingOrder(s, params, now));
    return ok(`Committed plan revision ${result.revision} under standing orders. Now call due_actions and deliver what changed.`, { planRevision: result.revision, view: view(state, env.store.now(state)) });
  });
}

export function listDue(env: ToolEnv, params: { dinnerId?: string }): Promise<ToolOutcome> {
  return run(async () => {
    const { state, result } = await env.store.update(idOf(params), (s, now) => {
      const unknown = sweep(s, now);
      return { unknown, actions: dueActions(s, now, unknown) };
    });
    const v = view(state, env.store.now(state));
    return ok(
      result.actions.length ? `${result.actions.length} action(s) due at ${v.now}. Deliver each with deliver_cue.` : `Nothing due at ${v.now}.`,
      { now: v.now, planRevision: state.planRevision, actions: result.actions, openProposal: v.openProposal },
    );
  });
}

export function deliverCue(env: ToolEnv, params: { dinnerId?: string; actionId: string; planRevision: number; recipient?: string }): Promise<ToolOutcome> {
  return run(async () => {
    const { result } = await env.store.update(idOf(params), (s, now) => deliver(s, params, now));
    return ok(`Local card updated for ${result.action.recipient}. Not sent on any messaging channel.`, result);
  });
}

/** Early check for before_tool_call. The tools repeat every check when they apply. */
export function staleReason(store: DinnerStore, toolName: string, params: Record<string, unknown>): string | null {
  const state = store.read(typeof params.dinnerId === 'string' ? params.dinnerId : DEFAULT_DINNER);
  if (!state) return null;
  if (toolName === 'deliver_cue') {
    if (typeof params.planRevision === 'number' && params.planRevision !== state.planRevision) {
      return `Stale instruction: prepared for plan revision ${params.planRevision}, current revision is ${state.planRevision}.`;
    }
    if (state.deliveries.some((d) => d.actionId === params.actionId)) return `Action ${String(params.actionId)} was already delivered.`;
  }
  if (toolName === 'commit_change' && typeof params.factsRevision === 'number' && params.factsRevision !== state.factsRevision) {
    return `Stale commit: based on revision ${params.factsRevision}, current is ${state.factsRevision}.`;
  }
  return null;
}
