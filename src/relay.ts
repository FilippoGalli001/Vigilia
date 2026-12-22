// Optional outbound relay: after deliver_cue has updated a cook's local card or
// delivered a status question, post one short message to that cook's own topic
// of a private test group. Four events reach the chat: a planned task moved, a
// task put on hold, a hold lifted (each from comparing the cook's card with the
// previous one, whoever committed the plan), and a status question that is
// still unanswered. Reminders, progress and time passing stay on local cards.
//
// Off unless the private plugin config enables it for one named dinner. The
// model never supplies a destination, a text or a permission: the recipient
// comes from the delivered action, the topic from the private config and the
// words from the engine's data.
//
// Order of work, per card update: check and claim under the store lock, then
// release the lock and call the transport, then record the outcome under the
// lock. A claim is never sent twice, not after a timeout, an error, a crash or
// a restart. That is at most once per claim, not a promise of exactly once.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { clockLabel } from './clock.ts';
import type { DinnerState, Delivery } from './engine.ts';
import { heldTasks, idProblem } from './engine.ts';
import type { DinnerSpec, Task } from './model.ts';
import type { ClaimTarget } from './inbound.ts';
import type { DinnerStore } from './store.ts';
import { replaceFile } from './store.ts';

// ---------------------------------------------------------------- config

export interface RelayConfig {
  dinnerId: string;
  channel: 'telegram';
  account?: string;
  /** Group chat id. Private: never logged, never in the ledger. */
  chatId: string;
  /** Person id to forum topic id. Private: never logged, never in the ledger. */
  topics: Record<string, string>;
  /** Ask OpenClaw for a dry run: payload printed, nothing sent. */
  dryRun: boolean;
  cliEntry?: string;
  timeoutMs: number;
  /** Most claims ever made for this dinner in this mode, counted from the ledger on disk. */
  maxSends?: number;
}

const DINNER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CHAT_ID = /^-100\d{6,14}$/;
/** A forum topic id: digits without leading zeros, so "12" and "012" cannot both pass. */
const TOPIC_ID = /^[1-9]\d{0,9}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Reads the private relay settings. Missing, or anything but `enabled: true`,
 * means off without complaint. Any problem means off, with the problems listed.
 * Topic 1 is a forum's General topic: refused, so nothing can land there.
 */
export function readRelayConfig(raw: unknown): { config: RelayConfig | null; problems: string[] } {
  if (raw === undefined || raw === null) return { config: null, problems: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { config: null, problems: ['relay settings must be an object'] };
  const r = raw as Record<string, unknown>;
  if (r.enabled !== true) return { config: null, problems: [] };
  const problems: string[] = [];
  const known = new Set(['enabled', 'dinnerId', 'channel', 'account', 'chatId', 'topics', 'dryRun', 'cliEntry', 'timeoutMs', 'maxSends']);
  for (const k of Object.keys(r)) if (!known.has(k)) problems.push(`unknown setting "${k}"`);
  if (typeof r.dinnerId !== 'string' || !DINNER_ID.test(r.dinnerId)) problems.push('dinnerId must name one dinner');
  if (r.channel !== 'telegram') problems.push('channel must be "telegram"');
  if (r.account !== undefined && (typeof r.account !== 'string' || !ACCOUNT.test(r.account))) problems.push('account is not a valid account id');
  if (typeof r.chatId !== 'string' || !CHAT_ID.test(r.chatId)) problems.push('chatId must be a group chat id (-100…)');
  const topics: Record<string, string> = {};
  if (!r.topics || typeof r.topics !== 'object' || Array.isArray(r.topics) || Object.keys(r.topics).length === 0) {
    problems.push('topics must map cook ids to topic ids');
  } else {
    const seen = new Set<string>();
    for (const [person, v] of Object.entries(r.topics as Record<string, unknown>)) {
      const bad = person === 'host' ? 'the host has no topic' : idProblem(person, 'person');
      if (bad) problems.push(`topic key "${person}": ${bad}`);
      // Numbers and digit strings are compared in one canonical spelling.
      const topic = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
      if (typeof topic !== 'string' || !TOPIC_ID.test(topic) || Number(topic) <= 1) {
        problems.push(`topic for "${person}" must be a forum topic id other than General`);
        continue;
      }
      if (seen.has(topic)) problems.push(`topic for "${person}" is used twice`);
      seen.add(topic);
      topics[person] = topic;
    }
  }
  if (r.dryRun !== undefined && typeof r.dryRun !== 'boolean') problems.push('dryRun must be true or false');
  if (r.cliEntry !== undefined && (typeof r.cliEntry !== 'string' || !isAbsolute(r.cliEntry) || !/openclaw\.mjs$/.test(r.cliEntry))) {
    problems.push('cliEntry must be the absolute path of openclaw.mjs');
  }
  const timeoutMs = r.timeoutMs === undefined ? 150_000 : r.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 5_000 || timeoutMs > 300_000) problems.push('timeoutMs must be 5000–300000');
  if (r.maxSends !== undefined && (typeof r.maxSends !== 'number' || !Number.isInteger(r.maxSends) || r.maxSends < 1 || r.maxSends > 50)) problems.push('maxSends must be 1–50');
  if (problems.length) return { config: null, problems };
  return {
    config: {
      dinnerId: r.dinnerId as string, channel: 'telegram', account: r.account as string | undefined, chatId: r.chatId as string,
      topics, dryRun: r.dryRun === true, cliEntry: r.cliEntry as string | undefined, timeoutMs: timeoutMs as number,
      ...(r.maxSends !== undefined ? { maxSends: r.maxSends as number } : {}),
    },
    problems: [],
  };
}

// ---------------------------------------------------------------- what to say

export interface PlanUpdateMessage {
  recipient: string;
  planRevision: number;
  actionId: string;
  text: string;
}

const clean = (s: string, max = 80): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const lowerFirst = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
const joinAnd = (xs: string[]): string => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

const primaryCourse = (spec: DinnerSpec) => spec.courses.find((c) => !c.notBefore) ?? spec.courses[0];

export type RelayEventKind = 'plan-change' | 'question';

/**
 * The message for one delivered card update or status question, or why there
 * is none. Card updates are compared, task by task, with the cook's previous
 * card: a planned task that moved, was put on hold, or came back from a hold.
 * Progress (a task started or done), time passing and changes to other cooks'
 * tasks say nothing. Questions go out only while the task is still unreported.
 * Reminders stay on the local cards.
 */
export function relayMessage(state: DinnerState, delivery: Delivery): { message: PlanUpdateMessage & { kind: RelayEventKind } } | { skip: string } {
  const spec = state.spec;
  const r = delivery.recipient;
  if (r === 'host') return { skip: 'host card' };
  const who = spec.people.find((p) => p.id === r);
  if (!who) return { skip: 'recipient is not a cook of this dinner' };
  if (delivery.planRevision !== state.planRevision) return { skip: 'prepared for an earlier plan revision' };
  const name = clean(who.name, 40);
  const at = (m: number) => clockLabel(spec.origin, m);
  const idx = state.deliveries.findIndex((d) => d.actionId === delivery.actionId);

  if (delivery.kind === 'question') {
    const task = delivery.task ? spec.tasks.find((t) => t.id === delivery.task) : undefined;
    if (!task || delivery.version === undefined) return { skip: 'question without task data' };
    if (task.status !== 'planned') return { skip: 'task already reported' };
    const answered = state.facts.some((f) => f.task === task.id && (f.kind === 'started' || f.kind === 'not_started' || f.kind === 'done') && f.version > delivery.version!);
    if (answered) return { skip: 'question already answered' };
    if (state.deliveries.slice(idx + 1).some((d) => d.kind === 'question' && d.task === task.id)) return { skip: 'a later question replaced this one' };
    const text = `${name}, has "${clean(task.label)}" started? Reply here: "started" or "not started".`;
    return { message: { kind: 'question', recipient: r, planRevision: delivery.planRevision, actionId: delivery.actionId, text } };
  }
  if (delivery.kind !== 'card_update') return { skip: 'reminders stay on the local cards' };

  const card = state.cards[r];
  if (!card || card.revision !== state.planRevision || JSON.stringify(card.lines) !== JSON.stringify(delivery.lines)) {
    return { skip: 'card was replaced by a later update' };
  }
  const prev = state.deliveries.slice(0, idx).filter((d) => d.kind === 'card_update' && d.recipient === r).at(-1);
  if (!prev) return { skip: 'first instructions' };
  if (!prev.tasks || !delivery.tasks) return { skip: 'no task data to compare' };
  const held = heldTasks(state);
  const moved: Task[] = [];
  const resumed: Task[] = [];
  const paused: Array<{ t: Task; why: 'decision' | 'infeasible' }> = [];
  for (const t of spec.tasks) {
    const now = delivery.tasks[t.id];
    const before = prev.tasks[t.id];
    if (!now || !before || now.status !== 'planned' || before.status !== 'planned') continue;
    // Recheck against the live state, not only the card.
    if (t.status !== 'planned' || state.plan?.assignees[t.id] !== r) continue;
    if (now.hold && !before.hold) { if (held.includes(t.id)) paused.push({ t, why: now.hold }); }
    else if (!now.hold && before.hold) { if (!held.includes(t.id)) resumed.push(t); }
    else if (!now.hold && !before.hold && now.at[0] !== before.at[0]) { if (!held.includes(t.id)) moved.push(t); }
  }
  if (!moved.length && !resumed.length && !paused.length) return { skip: 'nothing to announce for this cook' };
  const shown = (t: Task) => delivery.tasks![t.id]!;
  const sentences: string[] = [];
  if (moved.length) sentences.push(joinAnd(moved.map((t) => `${lowerFirst(clean(t.label))} at ${at(shown(t).at[0])} instead of ${at(prev.tasks![t.id]!.at[0])}`)));
  for (const t of resumed) sentences.push(`the hold on "${clean(t.label)}" is lifted: start it at ${at(shown(t).at[0])}`);
  for (const { t, why } of paused) {
    sentences.push(why === 'decision'
      ? `don't start "${clean(t.label)}" yet: it's on hold until the host decides`
      : `don't start "${clean(t.label)}": it can't run as planned, and the host has been told`);
  }
  const body = sentences.map((x, i) => (i === 0 ? x : x.charAt(0).toUpperCase() + x.slice(1))).join('. ');
  let course = '';
  const c = primaryCourse(spec);
  if (c && (moved.length || resumed.length)) {
    const before = prev.courses?.[c.id];
    const now = delivery.courses?.[c.id];
    if (now !== undefined) course = before !== undefined && before !== now ? ` ${clean(c.label, 40)} moves to ${at(now)}.` : ` ${clean(c.label, 40)} stays at ${at(now)}.`;
  }
  const text = `${name}, ${body}.${course}`.slice(0, 400);
  return { message: { kind: 'plan-change', recipient: r, planRevision: delivery.planRevision, actionId: delivery.actionId, text } };
}

// ---------------------------------------------------------------- transport

export interface SendRequest {
  channel: 'telegram';
  account?: string;
  chatId: string;
  topic: string;
  text: string;
  dryRun: boolean;
}

export type SendResult =
  | { status: 'accepted' | 'dry-run'; detail?: string }
  | { status: 'failed' | 'uncertain'; detail: string };

export interface Transport {
  send(req: SendRequest): Promise<SendResult>;
}

/**
 * Arguments for `openclaw message send`, one element each, for execFile with
 * no shell. The topic travels in the documented `<chatId>:topic:<topicId>`
 * target, which OpenClaw's dry run echoes back.
 */
export function cliArgs(req: SendRequest): string[] {
  return [
    'message', 'send', '--channel', req.channel,
    ...(req.account ? ['--account', req.account] : []),
    '--target', `${req.chatId}:topic:${req.topic}`,
    '--message', req.text,
    '--json',
    ...(req.dryRun ? ['--dry-run'] : []),
  ];
}

/** Error text without ids, tokens or paths, for logs. */
export function scrub(s: string): string {
  return clean(s
    .replace(/\d{6,}:[A-Za-z0-9_-]{20,}/g, '<token>')
    .replace(/-?\d{5,}/g, '<id>')
    .replace(/[A-Za-z]:\\[^\s"']+|\/(?:[\w.-]+\/)+[\w.-]*/g, '<path>'), 160);
}

export interface Exit {
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Reads the CLI's answer to `openclaw message send --json`, following the
 * shape OpenClaw 2026.12.14 writes (message command, `reportMessageCommandResult`):
 * on success `{action:"send", channel, dryRun:false, handledBy:"core",
 * messageId, payload:{channel, to, via:"direct"|"gateway", deliveryStatus?,
 * result?}}`; on failure the same envelope plus `ok:false`, `error` and the
 * payload's `deliveryStatus` ("failed", "suppressed" or "partial_failed").
 *
 * Accepted only with positive evidence: a clean exit, a send by the core
 * Telegram path to the requested target, a platform message id, and no sign
 * of failure anywhere. A definite failure needs OpenClaw's own "failed" or
 * "suppressed" with nothing sent. Anything missing, contradictory or
 * malformed is uncertain, and nothing is ever resent.
 */
/**
 * The answer's structure without its values, for an uncertain outcome: keys and
 * types, plus the few enumerations that carry no ids. Never a chat, topic,
 * message id or text.
 */
export function shapeOf(v: unknown, depth = 0): string {
  const SAFE = new Set(['action', 'channel', 'dryRun', 'handledBy', 'via', 'deliveryStatus', 'status', 'ok', 'kind']);
  if (v === null) return 'null';
  if (Array.isArray(v)) return depth > 2 ? 'array' : `[${v.length ? shapeOf(v[0], depth + 1) : ''}]`;
  if (typeof v !== 'object') return typeof v;
  if (depth > 2) return 'object';
  return `{${Object.entries(v as Record<string, unknown>).slice(0, 14).map(([k, x]) => {
    const key = /^[A-Za-z_][A-Za-z0-9_]{0,30}$/.test(k) ? k : '?';
    const safe = SAFE.has(k) && (typeof x === 'boolean' || (typeof x === 'string' && /^[a-z_-]{1,24}$/.test(x)));
    return `${key}:${safe ? String(x) : shapeOf(x, depth + 1)}`;
  }).join(',')}}`;
}

/** "<chat>:topic:<topic>" into its parts. */
const splitTarget = (t: string | undefined): { chat: string; topic: string } | null => {
  const m = t ? /^(?:telegram:)?(-?\d+):topic:(\d+)$/.exec(t) : null;
  return m ? { chat: m[1]!, topic: m[2]! } : null;
};

/**
 * Reads OpenClaw's answer. Accepted only with positive evidence, on one of the
 * two paths the installed CLI takes:
 * - core: OpenClaw sent it itself (`handledBy: "core"`, `payload.via` direct
 *   or gateway), with the requested target in `payload.to` and a message id;
 * - plugin: OpenClaw handed it to the Telegram plugin through the Gateway
 *   (`handledBy: "plugin"`), whose result says `ok: true` with a message id,
 *   the requested chat and the requested topic as the thread.
 * Any sign of failure at any level, or anything missing, is uncertain.
 */
export function classify(exit: Exit, dryRun: boolean, expectedTo?: string): SendResult {
  if (exit.timedOut) return { status: 'uncertain', detail: 'no answer before the timeout' };
  let json: Record<string, unknown> | null = null;
  try {
    const start = exit.stdout.indexOf('{');
    const parsed: unknown = start >= 0 ? JSON.parse(exit.stdout.slice(start)) : null;
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { json = null; }
  const errorText = (v: unknown): string => (v && typeof v === 'object' ? String((v as { message?: unknown }).message ?? '') : String(v ?? ''));
  const why = scrub(errorText(json?.error) || exit.stderr || `exit ${exit.code}`);
  const shape = json ? ` [answer ${shapeOf(json)}]` : '';
  const uncertain = (reason: string): SendResult => ({ status: 'uncertain', detail: `${reason}${why && reason !== why ? ` (${why})` : ''}${shape}`.slice(0, 600) });
  if (!json) return uncertain(exit.code === 0 ? 'answer is not a JSON object' : `exit ${exit.code ?? 'killed'}`);
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
  const payload = obj(json.payload);
  const result = obj(payload?.result);
  // A plugin's tool-style answer may wrap its data in `details`.
  const details = obj(payload?.details);
  const envelope = json.action === 'send' && json.channel === 'telegram' && payload !== null;
  // Every level the answer carries is read: the envelope, the payload, the
  // channel's own result. One sign of trouble anywhere outweighs a "sent" elsewhere.
  const levels = [json, payload, result, details].filter((l): l is Record<string, unknown> => l !== null);
  const statuses = levels.map((l) => l.deliveryStatus).filter((v) => v !== undefined);
  const partlySent = levels.some((l) => l.sentBeforeError === true);
  const badStatus = levels.some((l) => l.status !== undefined && l.status !== 'ok' && l.status !== 'sent');
  const failureSigns = partlySent || badStatus || levels.some((l) => l.ok === false || l.error !== undefined) || statuses.some((v) => v !== 'sent');

  // Dry run: requested and confirmed by OpenClaw, nothing else.
  if (dryRun || json.dryRun === true || payload?.dryRun === true) {
    if (dryRun && exit.code === 0 && envelope && payload!.channel === 'telegram' && json.dryRun === true && payload!.dryRun === true && !failureSigns) {
      return { status: 'dry-run', detail: 'OpenClaw dry run: nothing sent' };
    }
    return uncertain('dry run not confirmed, or a dry run that was not asked for');
  }

  const anyId = levels.some((l) => l.messageId !== undefined);
  if (failureSigns) {
    const definite = envelope && json.ok === false && !partlySent && !anyId
      && statuses.length > 0 && statuses.every((v) => v === 'failed' || v === 'suppressed');
    if (definite) return { status: 'failed', detail: `OpenClaw reported ${String(statuses[0])}: ${why}`.slice(0, 200) };
    return uncertain('OpenClaw reported a problem, or the answer contradicts itself');
  }
  if (exit.code !== 0) return uncertain(`exit ${exit.code ?? 'killed'}`);
  if (!envelope || json.dryRun !== false) return uncertain('not a Telegram send result');
  const present = (id: unknown) => (typeof id === 'string' || typeof id === 'number') && String(id).trim() !== '';

  if (json.handledBy === 'plugin') {
    const r = details ?? payload!;
    const want = splitTarget(expectedTo);
    if (r.ok !== true) return uncertain('the Telegram plugin did not report ok');
    if (!present(r.messageId)) return uncertain('no platform message id');
    if (json.messageId !== undefined && String(json.messageId) !== String(r.messageId)) return uncertain('two different message ids');
    const thread = obj(r.receipt)?.threadId;
    if (!want || r.chatId === undefined || String(r.chatId) !== want.chat) return uncertain('sent to an unexpected chat, or no chat in the answer');
    if (thread === undefined || String(thread) !== want.topic) return uncertain('sent to an unexpected topic, or no topic in the answer');
    return { status: 'accepted' };
  }
  if (json.handledBy !== 'core' || payload!.channel !== 'telegram') return uncertain('send was not handled by OpenClaw core or its Telegram plugin');
  if (payload!.via !== 'direct' && payload!.via !== 'gateway') return uncertain('unknown delivery path');
  if (payload!.via === 'direct' && !statuses.includes('sent')) return uncertain('direct send without a sent status');
  const to = typeof payload!.to === 'string' ? payload!.to.replace(/^telegram:/, '') : null;
  if (!to || (expectedTo !== undefined && to !== expectedTo.replace(/^telegram:/, ''))) return uncertain('sent to an unexpected target');
  const id = json.messageId ?? payload!.messageId ?? result?.messageId;
  if (!present(id)) return uncertain('no platform message id');
  return { status: 'accepted' };
}

export type Runner = (file: string, args: string[], timeoutMs: number) => Promise<Exit>;

const execRunner: Runner = (file, args, timeoutMs) => new Promise((resolve) => {
  execFile(file, args, { shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 1 << 20, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
    const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
    resolve({
      code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
      timedOut: Boolean(e?.killed),
      stdout: String(stdout ?? ''),
      stderr: String(stderr ?? ''),
    });
  });
});

/** OpenClaw's own `message send`, run as `node openclaw.mjs …` without a shell. */
export function cliTransport(opts: { node: string; entry: string; timeoutMs: number }, run: Runner = execRunner): Transport {
  return {
    async send(req) {
      const exit = await run(opts.node, [opts.entry, ...cliArgs(req)], opts.timeoutMs);
      return classify(exit, req.dryRun, `${req.chatId}:topic:${req.topic}`);
    },
  };
}

/** In-memory transport for tests and local checks. Never touches the network. */
export function memoryTransport(answer: (req: SendRequest, n: number) => SendResult | Promise<SendResult> = (r) => ({ status: r.dryRun ? 'dry-run' : 'accepted' })) {
  const sent: SendRequest[] = [];
  const transport: Transport = {
    async send(req) {
      sent.push(req);
      return answer(req, sent.length);
    },
  };
  return { transport, sent };
}

// ---------------------------------------------------------------- ledger and relay

export type RelayStatus = 'claimed' | 'accepted' | 'dry-run' | 'failed' | 'uncertain';

export interface LedgerEntry {
  key: string;
  planRevision: number;
  recipient: string;
  actionId: string;
  text: string;
  mode: 'send' | 'dry-run';
  status: RelayStatus;
  claimedAt: string;
  settledAt?: string;
  detail?: string;
}

interface Ledger {
  schema: 1;
  entries: Record<string, LedgerEntry>;
}

export const LEDGER_FILE = 'outbox.json';

export function readLedger(dir: string): Ledger {
  const f = join(dir, LEDGER_FILE);
  if (!existsSync(f)) return { schema: 1, entries: {} };
  return JSON.parse(readFileSync(f, 'utf8')) as Ledger;
}

function writeLedger(dir: string, ledger: Ledger): void {
  const tmp = join(dir, `${LEDGER_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(ledger, null, 2));
  replaceFile(tmp, join(dir, LEDGER_FILE));
}

/** One update per dinner, plan revision, cook and card transition. */
export const relayKey = (dinnerId: string, m: PlanUpdateMessage): string => `${dinnerId}|r${m.planRevision}|${m.recipient}|${m.actionId}`;

export type Claim =
  | { status: 'off' | 'skipped'; reason: string }
  | { status: 'duplicate'; recipient: string; previous: RelayStatus }
  | { status: 'claimed'; recipient: string; text: string; key: string };

export interface RelayEvent {
  dinnerId: string;
  status: Claim['status'] | RelayStatus;
  recipient?: string;
  planRevision?: number;
  reason?: string;
}

export class Relay {
  private readonly store: DinnerStore;
  private readonly config: RelayConfig;
  private readonly transport: Transport;
  private readonly log: (e: RelayEvent) => void;

  constructor(store: DinnerStore, config: RelayConfig, transport: Transport, log: (e: RelayEvent) => void = () => {}) {
    this.store = store;
    this.config = config;
    this.transport = transport;
    this.log = log;
  }

  /** Texts claimed and not yet settled. */
  claimedTexts(): string[] {
    return this.claims().map((c) => c.text);
  }

  /**
   * Messages claimed for sending and not yet settled, each with its dinner,
   * chat and topic from the private config: what the outbound guard checks a
   * Telegram message against. Never logged.
   */
  claims(): ClaimTarget[] {
    const c = this.config;
    const dir = this.store.dir(c.dinnerId);
    return Object.values(readLedger(dir).entries)
      .filter((x) => x.status === 'claimed' && x.mode === 'send' && x.key.startsWith(`${c.dinnerId}|`) && c.topics[x.recipient] !== undefined)
      .map((x) => ({ dinnerId: c.dinnerId, chatId: c.chatId, topic: c.topics[x.recipient]!, text: x.text }));
  }

  /** Chat of the relay, for the outbound guard. Private: never logged. */
  get chatId(): string { return this.config.chatId; }

  /**
   * Call after deliver_cue succeeded. Resolves once the claim is decided; `done`
   * resolves when the transport has answered and the outcome is recorded.
   */
  async afterDelivery(dinnerId: string, actionId: string): Promise<{ claim: Claim; done: Promise<RelayStatus | null> }> {
    const c = this.config;
    if (dinnerId !== c.dinnerId) return { claim: { status: 'off', reason: 'not the dinner selected for the relay' }, done: Promise.resolve(null) };
    const claim = await this.store.withLock(dinnerId, (state, dir): Claim & { planRevision?: number } => {
      if (!state) return { status: 'skipped', reason: 'no dinner' };
      const unknown = Object.keys(c.topics).filter((p) => !state.spec.people.some((x) => x.id === p));
      if (unknown.length) return { status: 'skipped', reason: `relay settings name unknown cooks: ${unknown.join(', ')}` };
      const delivery = state.deliveries.find((d) => d.actionId === actionId);
      if (!delivery) return { status: 'skipped', reason: 'no such delivery' };
      const out = relayMessage(state, delivery);
      if ('skip' in out) return { status: 'skipped', reason: out.skip };
      const m = out.message;
      if (!c.topics[m.recipient]) return { status: 'skipped', reason: `no topic configured for ${m.recipient}`, planRevision: m.planRevision };
      const key = relayKey(dinnerId, m);
      const ledger = readLedger(dir);
      const seen = ledger.entries[key];
      if (seen) return { status: 'duplicate', recipient: m.recipient, previous: seen.status, planRevision: m.planRevision };
      // The authorized total, enforced before the claim and across restarts.
      const mode = c.dryRun ? 'dry-run' : 'send';
      if (c.maxSends !== undefined && Object.values(ledger.entries).filter((x) => x.mode === mode).length >= c.maxSends) {
        return { status: 'skipped', reason: `send limit of ${c.maxSends} reached`, planRevision: m.planRevision };
      }
      ledger.entries[key] = {
        key, planRevision: m.planRevision, recipient: m.recipient, actionId: m.actionId, text: m.text,
        mode: c.dryRun ? 'dry-run' : 'send', status: 'claimed', claimedAt: new Date().toISOString(),
      };
      writeLedger(dir, ledger);
      return { status: 'claimed', recipient: m.recipient, text: m.text, key, planRevision: m.planRevision };
    });
    const { planRevision, ...pub } = claim;
    this.log({ dinnerId, status: claim.status, recipient: 'recipient' in claim ? claim.recipient : undefined, planRevision, reason: 'reason' in claim ? claim.reason : undefined });
    if (claim.status !== 'claimed') return { claim: pub as Claim, done: Promise.resolve(null) };
    // The lock is released: the network call holds nothing of the engine.
    const done = (async (): Promise<RelayStatus> => {
      let result: SendResult;
      try {
        result = await this.transport.send({
          channel: c.channel, account: c.account, chatId: c.chatId, topic: c.topics[claim.recipient]!, text: claim.text, dryRun: c.dryRun,
        });
      } catch (e) {
        result = { status: 'uncertain', detail: scrub(String((e as Error)?.message ?? e)) };
      }
      await this.store.withLock(dinnerId, (_s, dir) => {
        const ledger = readLedger(dir);
        const entry = ledger.entries[claim.key];
        if (!entry) return;
        entry.status = result.status;
        entry.settledAt = new Date().toISOString();
        if (result.detail) entry.detail = result.detail;
        writeLedger(dir, ledger);
      });
      this.log({ dinnerId, status: result.status, recipient: claim.recipient, planRevision, reason: result.detail });
      return result.status;
    })();
    return { claim: pub as Claim, done };
  }
}

/**
 * Ledger entries as a reader should see them. A claim with no outcome is still
 * in flight or was interrupted; either way it is never sent again.
 */
export function ledgerView(dir: string): Array<Omit<LedgerEntry, 'status'> & { status: RelayStatus | 'no-outcome' }> {
  return Object.values(readLedger(dir).entries).map((e) => (e.status === 'claimed' ? { ...e, status: 'no-outcome' as const } : e));
}
