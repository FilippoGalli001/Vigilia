// Built from src/solver.ts by scripts/build-demo.ts: types stripped, nothing else changed.
// Deterministic scheduler over a DinnerSpec. Exhaustive search over integer
// start minutes with pruning; dinners have a handful of tasks, so the search is
// small and its result is reproducible. Lexicographic preferences come from
// spec.objectives, in order.
                                                                                       

export const overlaps = (a          , b          )          => a[0] < b[1] && b[0] < a[1];

export function handIntervals(task      , start        )             {
  const end = start + task.duration;
  return task.hands.map((h) => {
    const base = (h.anchor === 'start' ? start : end) + h.offset;
    return [base, base + h.length]            ;
  });
}

function taskInterval(task      , start        )           {
  return task.locked ? [task.locked[0], task.locked[1]] : [start, start + task.duration];
}

/** Minute an item is in the kitchen, or null if nobody knows when it arrives. */
export function itemReadyAt(spec            , itemId        )                {
  const item = spec.items.find((i) => i.id === itemId);
  if (!item) return null;
  if (item.holder === null) return item.availableAt ?? Number.NEGATIVE_INFINITY;
  const holder = spec.people.find((p) => p.id === item.holder);
  return holder ? holder.availableFrom : null;
}

                     
             
                   
 

function courseTime(spec            , times                        , id        )         {
  const t = times[id];
  if (t === undefined) throw new Error(`Unknown course ${id}`);
  return t;
}

/** Feasible start minutes for one task, ignoring interactions with other tasks. */
function startDomain(spec            , task      , now        , times                        )                  {
  const service = courseTime(spec, times, task.course);
  const latestEnd = service - task.minHold;
  const earliestEnd = task.maxHold === null ? Number.NEGATIVE_INFINITY : service - task.maxHold;
  const assignee = task.assignee ? spec.people.find((p) => p.id === task.assignee) : undefined;
  if (task.assignee && !assignee) return null;

  const fits = (start        )          => {
    const [s, e] = taskInterval(task, start);
    if (e > latestEnd || e < earliestEnd) return false;
    for (const r of task.resources) {
      const res = spec.resources.find((x) => x.id === r);
      if (!res) return false;
      // availableFrom gates new work; a started task already holds the resource.
      if (task.status === 'planned' && s < res.availableFrom) return false;
    }
    if (task.status === 'planned') {
      if (s < now) return false;
      for (const need of task.needs) {
        const ready = itemReadyAt(spec, need);
        if (ready === null || s < ready) return false;
      }
      if (assignee) {
        for (const h of handIntervals(task, s)) if (h[0] < assignee.availableFrom) return false;
      }
    }
    return true;
  };

  if (task.locked || task.status !== 'planned') {
    if (!task.locked) return null;
    return fits(task.locked[0]) ? [task.locked[0]] : [];
  }
  const lo = Math.max(now, Math.ceil(earliestEnd) - task.duration);
  const hi = latestEnd - task.duration;
  const out           = [];
  for (let s = Number.isFinite(lo) ? lo : hi; s <= hi; s++) if (fits(s)) out.push(s);
  return out;
}

/**
 * Minutes a shared resource needs between `a` and `b`: its changeover when the
 * two jobs need different settings on it, otherwise zero.
 */
export function changeoverBetween(spec            , a      , b      , resource        )         {
  const res = spec.resources.find((x) => x.id === resource);
  const gap = res?.changeover ?? 0;
  if (gap <= 0) return 0;
  return (a.settings?.[resource] ?? null) === (b.settings?.[resource] ?? null) ? 0 : gap;
}

function conflicts(spec            , a      , sa        , b      , sb        )          {
  const ia = taskInterval(a, sa);
  const ib = taskInterval(b, sb);
  for (const r of a.resources) {
    if (!b.resources.includes(r)) continue;
    const gap = changeoverBetween(spec, a, b, r);
    if (ia[0] < ib[1] + gap && ib[0] < ia[1] + gap) return true;
  }
  if (a.assignee && a.assignee === b.assignee) {
    const ha = handIntervals({ ...a, duration: ia[1] - ia[0] }, ia[0]);
    const hb = handIntervals({ ...b, duration: ib[1] - ib[0] }, ib[0]);
    for (const x of ha) for (const y of hb) if (overlaps(x, y)) return true;
  }
  return false;
}

function rankOf(spec            , placements                          , times                        )           {
  return spec.objectives.map((o) => {
    const task = spec.tasks.find((t) => t.id === o.task);
    const at = placements[o.task];
    if (!task || !at) return 0;
    const service = courseTime(spec, times, task.course);
    switch (o.kind) {
      case 'keepAgreedStart':
        return task.agreedStart !== undefined && task.agreedStart !== at[0] ? 1 : 0;
      case 'freshness':
        return service - at[1];
      case 'slackTarget':
        return Math.abs(service - at[1] - o.target);
    }
  });
}

export function compareRank(a          , b          )         {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Checks course ordering rules. Returns false when the course times are invalid. */
function coursesValid(spec            , times                        )          {
  for (const c of spec.courses) {
    if (c.notBefore !== undefined && courseTime(spec, times, c.id) < courseTime(spec, times, c.notBefore)) return false;
  }
  return true;
}

export function solve(query            )              {
  const { spec, now } = query;
  const times                         = {};
  for (const c of spec.courses) times[c.id] = query.courseTimes?.[c.id] ?? c.time;
  if (!coursesValid(spec, times)) return null;

  const candidates              = [];
  for (const task of spec.tasks) {
    const starts = startDomain(spec, task, now, times);
    if (!starts || starts.length === 0) return null;
    candidates.push({ task, starts });
  }
  // Most constrained first keeps the search narrow; results do not depend on it.
  const order = [...candidates].sort((a, b) => a.starts.length - b.starts.length);

  let best              = null;
  const chosen           = [];
  const visit = (i        )       => {
    if (i === order.length) {
      const placements                           = {};
      order.forEach((c, k) => { placements[c.task.id] = taskInterval(c.task, chosen[k] ); });
      const rank = rankOf(spec, placements, times);
      if (!best || compareRank(rank, best.rank) < 0) best = { placements, courses: { ...times }, rank };
      return;
    }
    const c = order[i] ;
    for (const s of c.starts) {
      let ok = true;
      for (let k = 0; k < i && ok; k++) if (conflicts(spec, order[k] .task, chosen[k] , c.task, s)) ok = false;
      if (!ok) continue;
      chosen[i] = s;
      visit(i + 1);
    }
  };
  visit(0);
  return best;
}

/** One reason a concrete plan does not hold, with the tasks it concerns. */
                            
                  
               
 

/** Checks one concrete placement against every constraint, at minute `now`. */
export function planIssues(spec            , plan                                      , now        )              {
  const issues              = [];
  if (!coursesValid(spec, plan.courses)) issues.push({ tasks: [], text: 'Course order violated' });
  const placed                        = [];
  for (const task of spec.tasks) {
    const at = plan.placements[task.id];
    if (!at) { issues.push({ tasks: [task.id], text: `${task.label} has no time` }); continue; }
    const domain = startDomain(spec, task, task.locked ? Number.NEGATIVE_INFINITY : now, plan.courses);
    const start = at[0];
    const expected = taskInterval(task, start);
    if (expected[0] !== at[0] || expected[1] !== at[1]) issues.push({ tasks: [task.id], text: `${task.label} interval changed` });
    if (!domain || !domain.includes(task.locked ? task.locked[0] : start)) issues.push({ tasks: [task.id], text: `${task.label} no longer fits` });
    placed.push([task, start]);
  }
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const [a, sa] = placed[i] ;
      const [b, sb] = placed[j] ;
      if (conflicts(spec, a, sa, b, sb)) issues.push({ tasks: [a.id, b.id], text: `${a.label} conflicts with ${b.label}` });
    }
  }
  return issues;
}

export function validatePlan(spec            , plan                                      , now        )           {
  return planIssues(spec, plan, now).map((i) => i.text);
}
