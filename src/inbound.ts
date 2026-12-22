// Optional Telegram input for one dinner, and a quiet outbound guard.
//
// OpenClaw's own Telegram channel decides who reaches the vigilia agent: in the
// private config, one allowlisted group with its topics routed to vigilia, one
// allowed sender id, direct messages disabled, no streaming preview and no
// acknowledgement reaction. This module adds the plugin's own checks on top:
//
// - Every Vigilia tool call made in a Telegram turn acts on the one dinner
//   bound in the private plugin config. A call that names another dinner, comes
//   from another group or another sender, or tries to draft a dinner is refused.
//   Nothing a message says can choose a dinner, a destination or a consent: the
//   host still chooses only on the local host console.
// - While the binding or the relay is on, nothing reaches Telegram except the
//   relay's own claimed messages. Model replies, error notices and anything
//   else addressed to Telegram are cancelled before delivery.
import { idProblem } from './engine.ts';

export interface InboundConfig {
  dinnerId: string;
  channel: 'telegram';
  /** The one private group, as Telegram's chat id. */
  chatId: string;
  /** The one human sender allowed to write, as Telegram's numeric user id. */
  senderId: string;
}

const KNOWN = new Set(['enabled', 'dinnerId', 'channel', 'chatId', 'senderId']);
const CHAT_ID = /^-100\d{6,14}$/;
const USER_ID = /^[1-9]\d{4,14}$/;

/** Off unless enabled is true and every field is valid. Problems never echo the values. */
export function readInboundConfig(raw: unknown): { config: InboundConfig | null; problems: string[] } {
  if (raw === undefined || raw === null) return { config: null, problems: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { config: null, problems: ['inbound settings must be an object'] };
  const r = raw as Record<string, unknown>;
  if (r.enabled !== true) return { config: null, problems: [] };
  const problems: string[] = [];
  for (const k of Object.keys(r)) if (!KNOWN.has(k)) problems.push(`unknown inbound setting "${k.slice(0, 40)}"`);
  const dinner = typeof r.dinnerId === 'string' ? r.dinnerId : '';
  if (!dinner || idProblem(dinner, 'dinner')) problems.push('inbound dinnerId must name one dinner');
  if ((r.channel ?? 'telegram') !== 'telegram') problems.push('inbound channel must be telegram');
  const chat = typeof r.chatId === 'string' ? r.chatId : '';
  if (!CHAT_ID.test(chat)) problems.push('inbound chatId must be a Telegram group id');
  const sender = typeof r.senderId === 'number' && Number.isSafeInteger(r.senderId) ? String(r.senderId) : r.senderId;
  if (typeof sender !== 'string' || !USER_ID.test(sender)) problems.push('inbound senderId must be one numeric Telegram user id');
  if (problems.length) return { config: null, problems };
  return { config: { dinnerId: dinner, channel: 'telegram', chatId: chat, senderId: sender as string }, problems: [] };
}

/** What OpenClaw tells a tool or a tool hook about the turn. All optional. */
export interface TurnContext {
  sessionKey?: string;
  messageChannel?: string;
  channelId?: string;
  requesterSenderId?: string;
  requester?: { channel?: string; senderId?: string };
}

export function isTelegramTurn(ctx: TurnContext | undefined): boolean {
  if (!ctx) return false;
  return ctx.messageChannel === 'telegram' || ctx.channelId === 'telegram' || ctx.requester?.channel === 'telegram'
    || (typeof ctx.sessionKey === 'string' && ctx.sessionKey.includes(':telegram:'));
}

/**
 * Two Telegram chat ids name the same chat only as whole integers: "-1001234"
 * is not "-10012345". Anything that is not a plain integer never matches.
 */
export function sameChat(a: string | number | undefined, b: string | number | undefined): boolean {
  const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' ? v.trim() : '');
  const x = int(a); const y = int(b);
  if (!/^-?\d{1,20}$/.test(x) || !/^-?\d{1,20}$/.test(y)) return false;
  return BigInt(x) === BigInt(y);
}

/**
 * The group conversation of a session key, as OpenClaw 2026.12.14 builds it
 * for Telegram groups: `agent:<agent>:telegram:group:<chat>` with an optional
 * `:topic:<n>` (helpers' buildTelegramGroupPeerId). Any other shape, an extra
 * segment, or a direct-messages topic is not a group turn: null.
 */
export function telegramGroupSession(sessionKey: string | undefined): { chat: string; topic: string | null } | null {
  const m = typeof sessionKey === 'string' ? /^agent:[A-Za-z0-9_-]+:telegram:group:(-?\d+)(?::topic:(\d+))?$/.exec(sessionKey.trim()) : null;
  return m ? { chat: m[1]!, topic: m[2] ?? null } : null;
}

/**
 * An outbound Telegram address as OpenClaw spells it to `message_sending`:
 * the chat, optionally prefixed (`telegram:`, `tg:`, `group:`), then `:topic:<n>`
 * or `:<n>` for a forum topic (targets' TELEGRAM_TOPIC_SUFFIX_REGEX), or the
 * topic in `threadId`. Returns null when the address is ambiguous: not a
 * numeric chat, a direct-messages topic, or two topics that disagree.
 */
export function telegramAddress(to: unknown, threadId?: unknown): { chat: string; topic: string | null } | null {
  if (typeof to !== 'string') return null;
  const bare = to.trim().replace(/^(?:telegram|tg):(?:\s*(?:telegram|tg|group):)*/i, '').replace(/^group:/i, '').trim();
  const m = /^(-?\d+)(?::(?:topic:)?(\d+))?$/.exec(bare);
  if (!m) return null;
  const thread = threadId === undefined || threadId === null || threadId === '' ? null
    : (typeof threadId === 'number' && Number.isSafeInteger(threadId) && threadId > 0) || (typeof threadId === 'string' && /^\d+$/.test(threadId)) ? String(threadId) : undefined;
  if (thread === undefined) return null;
  const inTo = m[2] ?? null;
  if (inTo !== null && thread !== null && BigInt(inTo) !== BigInt(thread)) return null;
  const topic = inTo ?? thread;
  return { chat: m[1]!, topic: topic === null ? null : String(BigInt(topic)) };
}

/** What the relay holds for one message it has claimed and not yet settled. */
export interface ClaimTarget { dinnerId: string; chatId: string; topic: string; text: string }

export type Gate =
  | { allow: true; params: Record<string, unknown>; bound: boolean; senderSeen: boolean }
  | { allow: false; reason: string };

const TOOLS_FROM_CHAT = new Set(['read_dinner', 'preview_change', 'commit_change', 'due_actions', 'deliver_cue']);

/**
 * Decide one tool call. Turns that are not Telegram pass unchanged. A Telegram
 * turn acts only on the bound dinner: an absent dinnerId is filled in, any
 * other dinnerId is refused, and so is every call from outside the bound group
 * or from a sender other than the bound one when OpenClaw reports the sender.
 * OpenClaw's channel allowlist remains the first and authoritative sender check.
 */
export function gateToolCall(cfg: InboundConfig | null, tool: string, params: Record<string, unknown>, ctx: TurnContext | undefined): Gate {
  if (!isTelegramTurn(ctx)) return { allow: true, params, bound: false, senderSeen: false };
  if (!cfg) return { allow: false, reason: 'Telegram input is not bound to a dinner. Nothing was changed.' };
  const conv = telegramGroupSession(ctx!.sessionKey);
  if (!conv || !sameChat(conv.chat, cfg.chatId)) return { allow: false, reason: 'This Telegram conversation is not the bound group. Nothing was changed.' };
  const sender = ctx!.requesterSenderId ?? ctx!.requester?.senderId;
  if (sender !== undefined && String(sender) !== cfg.senderId) return { allow: false, reason: 'This sender is not allowed to update the dinner. Nothing was changed.' };
  if (!TOOLS_FROM_CHAT.has(tool)) return { allow: false, reason: 'A Telegram message cannot create or replace the dinner. Setup happens in WebChat with the host.' };
  if (params.dinnerId !== undefined && params.dinnerId !== cfg.dinnerId) {
    return { allow: false, reason: 'This group is bound to one dinner; leave dinnerId out. Nothing was changed.' };
  }
  const out: Record<string, unknown> = { ...params, dinnerId: cfg.dinnerId };
  if (typeof params.eventKey === 'string') out.eventKey = withoutChatId(params.eventKey, cfg.chatId);
  return { allow: true, params: out, bound: true, senderSeen: sender !== undefined };
}

/**
 * The agent may build a de-duplication key from the Telegram chat and message
 * ("telegram:-100…:17"). The chat id is replaced by "group", in both spellings,
 * so the dinner's stored facts never hold it; the message id keeps the key
 * unique and the same message still maps to the same key.
 */
export function withoutChatId(key: string, chatId: string): string {
  const bare = chatId.replace(/^-100/, '');
  return key.split(chatId).join('group').split(bare).join('group');
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Telegram's General topic in a forum group. The relay never writes there. */
const GENERAL_TOPIC = '1';
const REFUSED = 'vigilia: only relay messages reach Telegram';

/**
 * Outbound guard for `message_sending`, on Telegram only, while the binding or
 * the relay is on. In OpenClaw 2026.12.14 this hook fires on two paths:
 * - the relay: `openclaw message send` hands the text to the Gateway's Telegram
 *   plugin (`sendMessage`), whose durable delivery runs this hook with the
 *   requested `<chat>:topic:<n>` and no session key, since a CLI call has none;
 * - a reply to a turn: the Telegram reply delivery and the inbound reply hooks
 *   run it with the turn's session key.
 * A message passes only on the first path and only for a claim the relay holds:
 * same dinner, same chat as a whole integer, same topic (never General, never
 * missing) and the same text. Text alone proves nothing about the destination,
 * so a bare string in place of a claim is not enough. Everything else is
 * cancelled: replies, error notices, anything else bound for Telegram.
 */
export function outboundVerdict(
  active: { chatId: string; dinnerId?: string } | null,
  event: { to?: string; content?: string; threadId?: string | number },
  ctx: { channelId?: string; sessionKey?: string } | undefined,
  claims: () => ReadonlyArray<ClaimTarget | string>,
): { cancel: true; cancelReason: string } | undefined {
  if (!active || ctx?.channelId !== 'telegram') return undefined;
  return outboundRefusal(active, event, ctx, claims) === null ? undefined : { cancel: true, cancelReason: REFUSED };
}

/** Why outboundVerdict cancels a Telegram message, as a category with no ids; null when it passes. */
export function outboundRefusal(
  active: { chatId: string; dinnerId?: string },
  event: { to?: string; content?: string; threadId?: string | number },
  ctx: { sessionKey?: string } | undefined,
  claims: () => ReadonlyArray<ClaimTarget | string>,
): 'turn reply' | 'other or ambiguous chat' | 'General or no topic' | 'no matching claim' | null {
  if (typeof ctx?.sessionKey === 'string' && ctx.sessionKey.trim() !== '') return 'turn reply';
  const at = telegramAddress(event.to, event.threadId);
  if (!at || !sameChat(at.chat, active.chatId)) return 'other or ambiguous chat';
  if (at.topic === null || at.topic === GENERAL_TOPIC) return 'General or no topic';
  const text = norm(String(event.content ?? ''));
  const match = text !== '' && claims().some((c) => typeof c === 'object' && c !== null
    && (active.dinnerId === undefined || c.dinnerId === active.dinnerId)
    && sameChat(c.chatId, at.chat) && String(c.topic).trim() === at.topic && norm(c.text) === text);
  return match ? null : 'no matching claim';
}

/**
 * Guard for `reply_payload_sending`. OpenClaw runs this hook only for replies
 * to a turn (deliver-prepare runs it when the caller brings a reply hook, which
 * `message send` never does), so on Telegram every payload is cancelled, even
 * one that repeats a relay text word for word. The claims argument is kept for
 * compatibility and ignored: no text can open this path. Other channels pass.
 */
export function replyVerdict(
  active: { chatId: string } | null,
  event: { channel?: string; payload?: { text?: unknown } },
  ctx: { channelId?: string } | undefined,
  _claims?: () => ReadonlyArray<ClaimTarget | string>,
): { cancel: true; reason: string } | undefined {
  if (!active || (ctx?.channelId !== 'telegram' && event.channel !== 'telegram')) return undefined;
  return { cancel: true, reason: REFUSED };
}
