// External verification contract for the example menu. A thin adapter: it maps
// the contract's named inputs onto the example dinner data and calls the same
// solver the plugin uses. No credentials, network, services or Gateway imports.
import example from '../data/christmas-eve.json' with { type: 'json' };
import type { DinnerSpec, Interval, Minute } from './model.ts';
import type { Option } from './options.ts';
import { decideChange } from './options.ts';
import { solve as solvePlan } from './solver.ts';

export interface ScenarioInput {
  now: number;
  tartReady: number;
  dinner?: number;
  tartService?: number;
  transition?: number;
  lockedRolls?: [number, number];
  previousSauce?: number;
}

export interface ScenarioOutput {
  rolls: Interval;
  tart: Interval;
  sauce: Interval;
  dinner: number;
  tartService: number;
}

export function exampleSpec(): DinnerSpec {
  return structuredClone(example) as unknown as DinnerSpec;
}

/** Applies the contract's inputs to a copy of the example dinner. */
export function scenarioSpec(input: ScenarioInput): DinnerSpec {
  const spec = exampleSpec();
  const dinner = input.dinner ?? spec.courses.find((c) => c.id === 'main')!.time;
  const tartService = input.tartService ?? dinner;
  // The roast holds the oven until it ends; the temperature change is the
  // oven's changeover between jobs with different settings.
  const oven = spec.resources.find((r) => r.id === 'oven')!;
  if (input.transition != null) oven.changeover = input.transition;
  spec.courses.find((c) => c.id === 'main')!.time = dinner;
  spec.courses.find((c) => c.id === 'dessert')!.time = tartService;
  const tart = spec.items.find((i) => i.id === 'tart')!;
  tart.holder = null;
  tart.availableAt = input.tartReady;
  if (input.lockedRolls) {
    const rolls = spec.tasks.find((t) => t.id === 'rolls')!;
    rolls.status = 'started';
    rolls.locked = [input.lockedRolls[0], input.lockedRolls[1]];
    rolls.duration = input.lockedRolls[1] - input.lockedRolls[0];
  }
  const sauce = spec.tasks.find((t) => t.id === 'sauce')!;
  if (input.previousSauce != null) sauce.agreedStart = input.previousSauce;
  else delete sauce.agreedStart;
  return spec;
}

export function solve(input: ScenarioInput): ScenarioOutput | null {
  const plan = solvePlan({ spec: scenarioSpec(input), now: input.now });
  if (!plan) return null;
  const p = plan.placements;
  return {
    rolls: [p.rolls![0], p.rolls![1]],
    tart: [p.tart![0], p.tart![1]],
    sauce: [p.sauce![0], p.sauce![1]],
    dinner: plan.courses.main!,
    tartService: plan.courses.dessert!,
  };
}

/** The evening at 19:16, before anyone is late: the plan the host confirmed. */
export const EVENING: ScenarioInput = { now: 16, tartReady: 20, previousSauce: 46 };

export interface DelayOutcome {
  /** Minutes Sam is late with the tart. */
  delay: number;
  /** What the engine does: keep the plan, reorder within the standing orders, ask the host, or hold. */
  effect: 'none' | 'standing-order' | 'host-choice' | 'infeasible';
  now: Minute;
  before: { placements: Record<string, Interval>; courses: Record<string, Minute> };
  /** The plan after the delay: the same plan, the reorder, or the host's alternatives. */
  options: Option[];
  problems: string[];
}

/**
 * "How late can Sam be before dinner has to change?" The example dinner's
 * confirmed plan, then Sam's tart arriving `delay` minutes late, decided by
 * the plugin's own decideChange: no copy of the engine's rules.
 */
export function delayOutcome(delay: number, base: ScenarioInput = EVENING): DelayOutcome {
  const plan = solvePlan({ spec: scenarioSpec(base), now: base.now });
  if (!plan) throw new Error('The example dinner has no plan.');
  const before = { placements: plan.placements, courses: plan.courses };
  const spec = scenarioSpec({ ...base, tartReady: base.tartReady + delay });
  const change = decideChange(spec, before, base.now);
  const options = change.effect === 'standing-order' ? [change.option] : change.effect === 'host-choice' ? change.options : [];
  return { delay, effect: change.effect, now: base.now, before, options, problems: change.issues.map((i) => i.text) };
}
