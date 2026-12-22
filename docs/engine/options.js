// Built from src/options.ts by scripts/build-demo.ts: types stripped, nothing else changed.
// Options for a dinner whose plan no longer holds, and the engine's decision
// between them. Pure and free of Node imports, so the same code runs in the
// plugin and, built for the browser, in the static demo's delay simulation.
import { clockLabel } from './clock.js';
                                                                     
                                             
import { planIssues, solve } from './solver.js';

                          
               
                        
                  
 

                         
             
                  
                                       
                                  
                                           
                                                                                    
                           
                     
                                          
                
 

/** How far the alternatives search moves courses, in minutes. */
export const SEARCH_HORIZON = 180;

const label = (spec            , m        )         => clockLabel(spec.origin, m);
const assigneesOf = (spec            )                                =>
  Object.fromEntries(spec.tasks.map((t) => [t.id, t.assignee]));

export function summarize(spec            , courses                        )         {
  const groups = new Map                  ();
  for (const c of spec.courses) groups.set(courses[c.id] , [...(groups.get(courses[c.id] ) ?? []), c.label]);
  return [...groups].sort((a, b) => a[0] - b[0]).map(([m, names]) => `${names.join(' and ')} at ${label(spec, m)}`).join(', then ');
}

export function optionFrom(spec            , id        , plan                                                                           , now        )         {
  const { expiresAt, binding } = expiryOf(spec, plan.courses, now);
  return {
    id, summary: summarize(spec, plan.courses), placements: plan.placements, courses: plan.courses,
    assignees: assigneesOf(spec), expiresAt, binding, status: 'open',
  };
}

/** Last minute an option stays feasible, and the starts that bind at that minute. */
export function expiryOf(spec            , courses                        , now        )                                                   {
  const horizon = Math.max(...Object.values(courses));
  let last                = null;
  let lastPlan = null;
  for (let t = now; t <= horizon; t++) {
    const p = solve({ spec, now: t, courseTimes: courses });
    if (!p) break;
    last = t;
    lastPlan = p;
  }
  if (last === null || !lastPlan) return { expiresAt: null, binding: [] };
  const binding            = spec.tasks
    .filter((t) => t.status === 'planned' && lastPlan.placements[t.id] [0] === last)
    .map((t) => ({ task: t.id, person: t.assignee, startBy: last }));
  return { expiresAt: last, binding };
}

/** Alternatives when the plan cannot keep its course times: shift later courses only, or all together. */
export function alternatives(spec            , base                        , now        )           {
  const order = [...spec.courses].sort((a, b) => base[a.id]  - base[b.id]  || (a.notBefore ? 1 : 0) - (b.notBefore ? 1 : 0));
  const horizon = SEARCH_HORIZON;
  const found           = [];
  const seen = new Set        ();
  for (let keep = 0; keep < order.length; keep++) {
    for (let d = 1; d <= horizon; d++) {
      const times = { ...base };
      order.forEach((c, i) => { if (i >= keep) times[c.id] = base[c.id]  + d; });
      const plan = solve({ spec, now, courseTimes: times });
      if (!plan) continue;
      const key = JSON.stringify(times);
      if (!seen.has(key)) {
        seen.add(key);
        found.push(optionFrom(spec, String.fromCharCode(65 + found.length), plan, now));
      }
      break;
    }
  }
  return found;
}

                    
                                           
                                                                     
                                                                     
                                                  

/**
 * What the engine does when facts change under a confirmed plan: nothing if
 * the plan still works; a reorder under the standing orders if the same course
 * times still work; otherwise alternatives for the host, or none at all.
 */
export function decideChange(spec            , plan                                      , now        )         {
  const issues = planIssues(spec, plan, now);
  if (issues.length === 0) return { effect: 'none', issues };
  const same = solve({ spec, now, courseTimes: plan.courses });
  if (same) return { effect: 'standing-order', issues, option: optionFrom(spec, 'auto', same, now) };
  const options = alternatives(spec, plan.courses, now);
  return options.length ? { effect: 'host-choice', issues, options } : { effect: 'infeasible', issues };
}
