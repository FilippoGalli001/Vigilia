// "How late can Sam be before dinner has to change?" The demo's delay
// experiment, checked here on the same functions the browser build ships:
// origin 19:00, now 19:16, tart ready at 19:20 plus the delay, sauce agreed 19:46.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { delayOutcome, EVENING, solve } from '../src/scenario.ts';

const at = (m: number) => `${String(19 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

test('the evening inputs are the brief\'s: now 16, tart ready 20 plus the delay, previous sauce 46', () => {
  assert.deepEqual(EVENING, { now: 16, tartReady: 20, previousSauce: 46 });
  const o = delayOutcome(0);
  assert.equal(o.now, 16);
  assert.deepEqual([o.before.placements.tart, o.before.placements.rolls, o.before.placements.sauce], [[25, 45], [45, 60], [46, 56]]);
  assert.deepEqual(o.before.courses, { main: 60, dessert: 60 });
});

test('up to 5 minutes late nothing changes; at 6 the oven order flips, dinner stays at 20:00', () => {
  for (let d = 0; d <= 5; d++) {
    const o = delayOutcome(d);
    assert.equal(o.effect, 'none', `delay ${d}`);
    assert.equal(o.options.length, 0);
  }
  for (let d = 6; d <= 20; d++) {
    const o = delayOutcome(d);
    assert.equal(o.effect, 'standing-order', `delay ${d}`);
    const p = o.options[0]!;
    assert.deepEqual(p.courses, { main: 60, dessert: 60 }, `delay ${d}: dinner together at 20:00`);
    assert.ok(p.placements.rolls![0] < p.placements.tart![0], `delay ${d}: rolls before the tart`);
    assert.ok(p.placements.tart![0] >= 20 + d, `delay ${d}: the tart goes in after it arrives`);
  }
  // At 20 minutes: the recorded run's reorder.
  const real = delayOutcome(20).options[0]!;
  assert.deepEqual([at(real.placements.rolls![0]), at(real.placements.tart![0]), at(real.placements.tart![1])], ['19:25', '19:40', '20:00']);
});

test('from 21 minutes, 20:00 together no longer works: the host chooses between two compromises', () => {
  for (let d = 21; d <= 30; d++) {
    const o = delayOutcome(d);
    assert.equal(o.effect, 'host-choice', `delay ${d}`);
    assert.deepEqual(o.options.map((x) => x.id), ['A', 'B'], `delay ${d}`);
    const a = o.options[0]!;
    const b = o.options[1]!;
    assert.equal(a.courses.main, a.courses.dessert, `delay ${d}: A serves everything together`);
    assert.ok(a.courses.main! > 60, `delay ${d}: A moves dinner`);
    assert.equal(b.courses.main, 60, `delay ${d}: B keeps dinner at 20:00`);
    assert.ok(b.courses.dessert! > 60, `delay ${d}: B serves the tart later`);
    assert.equal(solve({ ...EVENING, tartReady: 20 + d }), null, `delay ${d}: the scenario contract agrees 20:00 is gone`);
    // Every proposed tart time is feasible in the scenario contract with that tart service time.
    const check = solve({ ...EVENING, tartReady: 20 + d, tartService: b.courses.dessert });
    assert.ok(check, `delay ${d}: B validated with tartService ${b.courses.dessert}`);
    assert.equal(check!.tartService, b.courses.dessert);
  }
  // The tart at 20:10 appears at 30 minutes; validated with tartService 70, as asked.
  const b30 = delayOutcome(30).options[1]!;
  assert.equal(b30.courses.dessert, 70);
  assert.equal(b30.summary, 'Dinner at 20:00, then Tart at 20:10');
  const v = solve({ ...EVENING, tartReady: 50, tartService: 70 })!;
  assert.deepEqual([v.tart, v.rolls, v.sauce, v.dinner, v.tartService], [b30.placements.tart, b30.placements.rolls, b30.placements.sauce, 60, 70]);
});

test('every delay from 0 to 30 has an answer, and the answers are stable', () => {
  const effects = Array.from({ length: 31 }, (_, d) => delayOutcome(d).effect);
  assert.deepEqual(effects, [...Array(6).fill('none'), ...Array(15).fill('standing-order'), ...Array(10).fill('host-choice')]);
  assert.deepEqual(delayOutcome(13), delayOutcome(13));
});
