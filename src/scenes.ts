// Local simulation of an evening, one scene at a time. Each step goes through
// the same tools the OpenClaw plugin exposes: messages become facts through
// preview_change, a reorder inside the standing orders is committed the way
// the skill tells the agent to, and a "wake" lists due actions and delivers
// each one. Nothing here talks to OpenClaw or a model. Host choices are never
// scripted: a scene marked waitForHost blocks until the host acts.
import { clockLabel } from './clock.ts';
import type { FactInput } from './engine.ts';
import { exampleSpec } from './scenario.ts';
import type { DinnerStore } from './store.ts';
import type { ToolEnv } from './tools.ts';
import { commitChange, deliverCue, draftDinner, listDue, previewChange, toMinute } from './tools.ts';

export interface SceneStep {
  draft?: boolean;
  message?: string;
  facts?: Array<Omit<FactInput, 'at'> & { at?: string | number }>;
  wake?: boolean;
}

export interface Scene {
  at: string;
  title: string;
  steps: SceneStep[];
  waitForHost?: boolean;
}

export interface SceneScript {
  dinnerId: string;
  note: string;
  scenes: Scene[];
}

export interface SceneStatus {
  index: number;
  count: number;
  last: { title: string; at: string; log: string[] } | null;
  next: { title: string; at: string } | null;
  blocked: string | null;
}

export class SceneRunner {
  private readonly env: ToolEnv;
  private done = 0;
  private lastLog: string[] = [];
  private busy = false;
  readonly script: SceneScript;

  constructor(store: DinnerStore, script: SceneScript) {
    this.script = script;
    this.env = { store, defaultClock: () => ({ mode: 'manual', now: this.minute(script.scenes[0]?.at ?? '19:00') }) };
  }

  private minute(at: string): number {
    return toMinute('19:00', at) as number;
  }

  get dinnerId(): string {
    return this.script.dinnerId;
  }

  blocked(): string | null {
    if (this.done >= this.script.scenes.length) return 'The simulated evening is over. Restart to run it again.';
    const prev = this.script.scenes[this.done - 1];
    const state = this.env.store.read(this.dinnerId);
    const open = state?.proposals.find((p) => p.status === 'open' && p.kind !== 'standing-order');
    if (prev?.waitForHost && open) return open.kind === 'setup' ? 'Waiting for the host to confirm the plan.' : 'Waiting for the host to choose an option.';
    return null;
  }

  status(): SceneStatus {
    const last = this.script.scenes[this.done - 1];
    const next = this.script.scenes[this.done];
    return {
      index: this.done, count: this.script.scenes.length,
      last: last ? { title: last.title, at: last.at, log: this.lastLog } : null,
      next: next ? { title: next.title, at: next.at } : null,
      blocked: this.blocked(),
    };
  }

  /** Runs the next scene. Refuses while a previous scene waits for the host. */
  async next(): Promise<SceneStatus> {
    const why = this.blocked();
    if (why) throw new Error(why);
    if (this.busy) throw new Error('A scene is already running.');
    this.busy = true;
    try {
      const scene = this.script.scenes[this.done]!;
      const index = this.done;
      this.lastLog = await this.play(scene, index);
      this.done += 1;
      return this.status();
    } finally {
      this.busy = false;
    }
  }

  private async play(scene: Scene, index: number): Promise<string[]> {
    const log: string[] = [];
    const id = this.dinnerId;
    const store = this.env.store;
    const at = this.minute(scene.at);
    const t = (m: number) => clockLabel('19:00', m);
    if (store.read(id)) {
      await store.update(id, (s) => {
        if (s.clock.mode === 'manual' && s.clock.now === at) return;
        s.clock = { mode: 'manual', now: at };
        s.version += 1;
        s.timeline.push({ version: s.version, at, kind: 'clock', text: `Simulated clock moved to ${t(at)} by the local scene runner.` });
      });
    }
    for (const [j, step] of scene.steps.entries()) {
      if (step.draft) {
        const r = await draftDinner(this.env, { dinnerId: id, draft: exampleSpec() as never });
        log.push(`draft_dinner → ${r.ok ? 'plan drafted; the host confirms it' : r.text}`);
      }
      if (step.facts) {
        const r = await previewChange(this.env, { dinnerId: id, facts: step.facts.map((f) => ({ ...f, quote: step.message })) as never, eventKey: `scene-${index}-${j}` });
        const data = r.data as { effect?: string; proposal?: { id: string; kind: string } | null };
        log.push(`${step.message ?? 'fact'} → preview_change: ${data.effect ?? r.text}`);
        if (data.effect === 'standing-order' && data.proposal) {
          const c = await commitChange(this.env, { dinnerId: id, proposalId: data.proposal.id, optionId: 'auto', factsRevision: store.read(id)!.factsRevision });
          log.push(`commit_change (standing orders) → ${c.ok ? 'committed' : c.text}`);
        }
      }
      if (step.wake) {
        const due = await listDue(this.env, { dinnerId: id });
        const actions = (due.data as { actions?: Array<{ actionId: string; planRevision: number; recipient: string; lines: string[] }> }).actions ?? [];
        if (!actions.length) log.push('wake → due_actions: nothing due');
        for (const a of actions) {
          const d = await deliverCue(this.env, { dinnerId: id, actionId: a.actionId, planRevision: a.planRevision });
          log.push(`wake → deliver_cue ${a.recipient}: ${d.ok ? a.lines.join(' ') : d.text}`);
        }
      }
    }
    return log;
  }
}
