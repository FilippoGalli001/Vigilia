// OpenClaw plugin entry for Vigilia. Registers six tools over one file-backed
// store and a before_tool_call guard that blocks stale or duplicate deliveries
// early. The tools recheck everything themselves when they apply a change.
// Optional, from the private config: a Telegram relay to the cooks' topics and
// a binding of one Telegram group to one dinner, with a guard that lets only
// relay messages reach Telegram.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { definePluginEntry } from 'openclaw/plugin-sdk/plugin-entry';
import type { Clock } from './src/clock.ts';
import type { TurnContext } from './src/inbound.ts';
import { gateToolCall, isTelegramTurn, outboundRefusal, outboundVerdict, readInboundConfig, replyVerdict } from './src/inbound.ts';
import { cliTransport, readRelayConfig, Relay } from './src/relay.ts';
import { DinnerStore } from './src/store.ts';
import type { ToolEnv, ToolOutcome } from './src/tools.ts';
import { commitChange, DEFAULT_DINNER, deliverCue, draftDinner, listDue, previewChange, readDinner, staleReason } from './src/tools.ts';

const dinnerOf = (params: unknown): string => {
  const id = (params as { dinnerId?: unknown } | null)?.dinnerId;
  return typeof id === 'string' ? id : DEFAULT_DINNER;
};

const dinnerId = { type: 'string', description: 'Dinner id. Defaults to "christmas-eve".' } as const;
const time = { type: ['integer', 'string'], description: 'Clock time "HH:MM" or minutes from the dinner origin.' } as const;

const factSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['expected_at', 'delay', 'arrived', 'custody', 'started', 'not_started', 'done', 'extended'] },
    person: { type: 'string', description: 'Person id for expected_at, delay, arrived.' },
    task: { type: 'string', description: 'Task id for started, not_started, done, extended.' },
    item: { type: 'string', description: 'Item id for custody.' },
    holder: { type: ['string', 'null'], description: 'Custody: person id now holding the item, or null once it is in the kitchen.' },
    minutes: { type: 'integer', description: 'Delay or extra minutes.' },
    at: time,
    quote: { type: 'string', description: 'Verbatim message text this fact comes from.' },
    reportedBy: { type: 'string', description: 'Name the message claims as author. Not verified.' },
    corrects: { type: 'string', description: 'Only for started: id of the earlier start fact this corrects, from the tool\'s agent note. Use only after the person confirmed the new time.' },
  },
} as const;

const draftSchema = {
  type: 'object',
  additionalProperties: true,
  description: 'Structured dinner extracted from the pasted conversation. See the vigilia skill for fields.',
  properties: {
    title: { type: 'string' },
    origin: { type: 'string', description: 'Clock time of minute 0, e.g. "19:00".' },
    people: { type: 'array', items: { type: 'object', additionalProperties: true } },
    items: { type: 'array', items: { type: 'object', additionalProperties: true } },
    resources: { type: 'array', items: { type: 'object', additionalProperties: true } },
    tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
    courses: { type: 'array', items: { type: 'object', additionalProperties: true } },
    objectives: { type: 'array', items: { type: 'object', additionalProperties: true } },
  },
} as const;

interface ToolSpec {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  call: (env: ToolEnv, params: never) => Promise<ToolOutcome>;
}

const TOOLS: ToolSpec[] = [
  {
    name: 'draft_dinner', label: 'Draft dinner',
    description: 'Save the dinner extracted from a pasted conversation. Returns missing data as questions, or a plan the host must confirm on the local host console.',
    parameters: { type: 'object', additionalProperties: false, required: ['draft'], properties: { dinnerId, draft: draftSchema } },
    call: draftDinner as ToolSpec['call'],
  },
  {
    name: 'read_dinner', label: 'Read dinner',
    description: 'Read the current dinner: version, clock, plan, open decision with deadlines, dependencies and recent timeline.',
    parameters: { type: 'object', additionalProperties: false, properties: { dinnerId } },
    call: readDinner as ToolSpec['call'],
  },
  {
    name: 'preview_change', label: 'Record facts',
    description: 'Record physical facts from a message (delays, arrivals, custody, task started/not started/done/extended) and get the effect: none, a standing-order reorder, a host choice, infeasible (tasks on hold), questions, or a duplicate receipt.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['facts'],
      properties: { dinnerId, facts: { type: 'array', minItems: 1, items: factSchema }, eventKey: { type: 'string', description: 'Stable id of the source message, for de-duplication.' } },
    },
    call: previewChange as ToolSpec['call'],
  },
  {
    name: 'commit_change', label: 'Commit reorder',
    description: 'Commit a standing-order proposal (same course times, same cooks). Host choices cannot be committed here.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['proposalId', 'optionId', 'factsRevision'],
      properties: { dinnerId, proposalId: { type: 'string' }, optionId: { type: 'string' }, factsRevision: { type: 'integer' } },
    },
    call: commitChange as ToolSpec['call'],
  },
  {
    name: 'due_actions', label: 'Due actions',
    description: 'List what must be delivered now under the current plan: card updates, cues and status questions. Also withdraws options whose deadline has provably passed.',
    parameters: { type: 'object', additionalProperties: false, properties: { dinnerId } },
    call: listDue as ToolSpec['call'],
  },
  {
    name: 'deliver_cue', label: 'Deliver to card',
    description: 'Deliver one due action to the recipient\'s local task card. Rechecks plan revision, recipient and uniqueness.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['actionId', 'planRevision'],
      properties: { dinnerId, actionId: { type: 'string' }, planRevision: { type: 'integer' }, recipient: { type: 'string' } },
    },
    call: deliverCue as ToolSpec['call'],
  },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);

export default definePluginEntry({
  id: 'vigilia',
  name: 'Vigilia',
  description: 'Keeps a shared dinner on schedule and updates only the cooks whose plans change.',
  register(api) {
    const cfg = (api.pluginConfig ?? {}) as { dataDir?: string; relay?: unknown; inbound?: unknown };
    const root = cfg.dataDir ?? join(process.env.OPENCLAW_STATE_DIR ?? join(homedir(), '.openclaw'), 'vigilia');
    const store = new DinnerStore(root);
    const env: ToolEnv = { store, defaultClock: (): Clock => ({ mode: 'manual', now: 0 }) };
    const evidence = (entry: Record<string, unknown>) => {
      mkdirSync(root, { recursive: true });
      appendFileSync(join(root, 'runtime-evidence.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    };

    // Optional Telegram relay of reorder updates. Off unless the private config
    // enables it for one dinner; any problem keeps it off.
    const relayCfg = readRelayConfig(cfg.relay);
    let relay: Relay | null = null;
    for (const p of relayCfg.problems) api.logger.warn?.(`vigilia: relay off, ${p}`);
    if (relayCfg.problems.length) evidence({ kind: 'relay', status: 'off', reason: relayCfg.problems.join('; ') });
    if (relayCfg.config) {
      const entry = relayCfg.config.cliEntry ?? process.argv[1] ?? '';
      if (!/openclaw\.mjs$/.test(entry) || !existsSync(entry)) {
        api.logger.warn?.('vigilia: relay off, OpenClaw CLI entry not found');
        evidence({ kind: 'relay', status: 'off', reason: 'OpenClaw CLI entry not found' });
      } else {
        const transport = cliTransport({ node: process.execPath, entry, timeoutMs: relayCfg.config.timeoutMs });
        relay = new Relay(store, relayCfg.config, transport, (e) => evidence({ kind: 'relay', ...e }));
        api.logger.info?.(`vigilia: relay on for one dinner${relayCfg.config.dryRun ? ' (dry run)' : ''}`);
      }
    }

    // Optional Telegram input bound to one dinner. Off unless the private
    // config enables it; with the relay on, both must name the same dinner and group.
    const inboundCfg = readInboundConfig(cfg.inbound);
    let inbound = inboundCfg.config;
    for (const p of inboundCfg.problems) api.logger.warn?.(`vigilia: Telegram input off, ${p}`);
    if (inbound && relayCfg.config && (inbound.dinnerId !== relayCfg.config.dinnerId || inbound.chatId !== relayCfg.config.chatId)) {
      api.logger.warn?.('vigilia: Telegram input off, relay and input name different dinners or groups');
      inbound = null;
    }
    if (inboundCfg.problems.length || (inboundCfg.config && !inbound)) evidence({ kind: 'inbound', status: 'off' });
    if (inbound) api.logger.info?.('vigilia: Telegram input bound to one dinner');

    // While either is on, only relay messages may reach Telegram.
    const guarded = inbound ?? relayCfg.config;
    if (guarded) {
      // Claims with their dinner, chat and topic: a text alone never opens the guard.
      const claimed = () => (relay ? relay.claims() : []);
      api.on('message_sending', (event: { to?: string; content?: string; threadId?: string | number }, ctx: { channelId?: string; sessionKey?: string }) => {
        const v = outboundVerdict(guarded, event, ctx, claimed);
        if (v) evidence({ kind: 'outbound', hook: 'message_sending', cancelled: true, reason: outboundRefusal(guarded, event, ctx, claimed) ?? undefined });
        return v;
      }, { priority: 100 } as never);
      api.on('reply_payload_sending', (event: { channel?: string; payload?: { text?: unknown } }, ctx: { channelId?: string }) => {
        const v = replyVerdict(guarded, event, ctx, claimed);
        if (v) evidence({ kind: 'outbound', hook: 'reply_payload_sending', cancelled: true });
        return v;
      }, { priority: 100 } as never);
    }

    for (const spec of TOOLS) {
      api.registerTool((ctx: TurnContext) => ({
        name: spec.name,
        label: spec.label,
        description: spec.description,
        parameters: spec.parameters as never,
        async execute(toolCallId: string, raw: unknown) {
          const gate = gateToolCall(inbound, spec.name, (raw ?? {}) as Record<string, unknown>, ctx);
          if (isTelegramTurn(ctx)) evidence({ kind: 'inbound', tool: spec.name, toolCallId, allowed: gate.allow, senderSeen: gate.allow ? gate.senderSeen : undefined, reason: gate.allow ? undefined : gate.reason });
          if (!gate.allow) {
            return { content: [{ type: 'text' as const, text: `Refused: ${gate.reason}` }], details: { ok: false, result: { code: 'not_bound', message: gate.reason } } };
          }
          const params = gate.params;
          const out = await spec.call(env, params as never);
          evidence({ kind: 'tool', tool: spec.name, dinnerId: dinnerOf(params), toolCallId, ok: out.ok, summary: out.text.slice(0, 240) });
          let text = out.text;
          if (relay && spec.name === 'deliver_cue' && out.ok) {
            // Only after the local card was updated; the send itself runs without the store lock.
            const { claim, done } = await relay.afterDelivery(dinnerOf(params), String(params.actionId));
            done.catch(() => undefined);
            if (claim.status === 'claimed') {
              text = `${text.replace(/ Not sent on any messaging channel\.$/, '')} The change was also handed to OpenClaw for ${claim.recipient}'s Telegram topic; the outcome is logged and never resent automatically.`;
            }
          }
          return { content: [{ type: 'text' as const, text: `${text}\n${JSON.stringify(out.data, null, 1)}` }], details: { ok: out.ok, result: out.data } };
        },
      }) as never, { name: spec.name });
    }

    api.on('before_tool_call', (event: { toolName: string; params: Record<string, unknown> }, ctx: TurnContext & { runId?: string; trigger?: string }) => {
      // The binding first, so the stale check reads the bound dinner.
      const gate = gateToolCall(inbound, event.toolName, event.params ?? {}, ctx);
      if (!gate.allow) {
        evidence({ kind: 'hook', hook: 'before_tool_call', tool: event.toolName, blocked: true, reason: gate.reason, trigger: ctx?.trigger ?? null });
        return { block: true, blockReason: gate.reason };
      }
      if (event.toolName !== 'deliver_cue' && event.toolName !== 'commit_change') return gate.bound ? { params: gate.params } : undefined;
      const reason = staleReason(store, event.toolName, gate.params);
      evidence({ kind: 'hook', hook: 'before_tool_call', tool: event.toolName, dinnerId: dinnerOf(gate.params), blocked: reason !== null, reason, trigger: ctx?.trigger ?? null });
      if (reason) return { block: true, blockReason: reason };
      return gate.bound ? { params: gate.params } : undefined;
    }, { matcher: TOOLS.map((t) => t.name), priority: 50 } as never);

    api.logger.info?.(`vigilia: store at ${root}`);
  },
});
