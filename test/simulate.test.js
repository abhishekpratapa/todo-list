// The simulator in scripts/simulate-aspirations.js, used as a test helper: its
// in-memory model must decide as the real store does (the same people, run
// through both, end the same way), it must be repeatable, and its outcomes must
// move the way the audit in docs/ASPIRATIONS-TUNING.md says they do.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { store } from './support/helpers.js';

const asp = await import('../src/aspirations.js');
const tuning = await import('../src/tuning.js');
const habits = await import('../src/habits.js');
const { zonedInstant } = await import('../src/streaks.js');
const sim = await import('../scripts/simulate-aspirations.js');
const { DEFAULTS } = tuning;

const on = (day, clock, fn) => store.withClock(zonedInstant(day, clock, 'UTC'), fn);

// The real store, behind the simulator's interface.
class RealStore {
  running() {
    return on(this.day ?? '2026-01-01', '05:00', () => asp.listAspirations({ stage: 'prehabit' }).aspirations.map((a) => asp.getAspiration(a.id)));
  }

  get(id) {
    return on(this.day ?? '2026-01-01', '05:00', () => asp.getAspiration(id));
  }

  express(text, day) {
    this.day = day;
    const r = on(day, '08:00', () => asp.express(text, 'me'));
    return { id: r.aspiration.id, created: r.created, promoted: r.promoted, queued: r.queued };
  }

  log(id, { outcome, day, minute, place, slept }) {
    on(day, sim.clockOf(minute), () => asp.log(id, { outcome, place, conditions: { 'slept well': slept } }, 'me'));
  }

  analyze(id, day) {
    this.day = day;
    return on(day, '05:00', () => asp.getAspiration(id)).rounds.at(-1);
  }

  revise(id, plan, day) {
    on(day, '05:01', () => asp.revise(id, plan, 'simulated', 'me'));
  }

  graduate(id, day) {
    on(day, '05:02', () => asp.graduate(id, {}, 'me'));
  }

  drop(id, day) {
    on(day, '05:03', () => asp.drop(id, 'simulated', 'me'));
  }
}

const summary = (year) => year.track.map((t) => [t.topic.key, t.first, t.promoted, t.rounds, t.outcome?.kind ?? null, t.outcome?.day ?? null]);

test('the model decides as the real store does', () => {
  const settings = { ...DEFAULTS, 'promote.days': 2, 'round.length': 7, 'bar.minAttempts': 5, 'bar.minRate': 0.7 };
  for (const seed of [11, 12]) {
    fs.rmSync(asp.ASPIRATIONS_FILE, { force: true });
    fs.rmSync(habits.HABITS_FILE, { force: true });
    on('2025-12-31', '12:00', () => habits.setZone('UTC'));
    for (const [key, value] of Object.entries(settings)) if (value !== DEFAULTS[key]) on('2025-12-31', '12:00', () => tuning.setParam(key, value));
    const person = sim.makePerson(seed);
    const model = sim.live(person, new sim.ModelStore(settings), { days: 100 });
    const real = sim.live(person, new RealStore(), { days: 100 });
    assert.deepEqual(summary(real), summary(model), `person ${seed}`);
    assert.ok(model.track.some((t) => t.promoted), `person ${seed} got as far as a pre-habit`);
    assert.deepEqual(real.misattributed, model.misattributed);
  }
});

test('a run is repeatable, and the outcomes move the way the audit says', () => {
  const people = 40;
  const base = sim.simulate(DEFAULTS, { people });
  assert.deepEqual(sim.simulate(DEFAULTS, { people }), base, 'the same seed, the same year');
  for (const key of ['promoted', 'graduated', 'falseGrad', 'missedGrad', 'success', 'timeRecall']) assert.ok(base[key] !== null, key);
  assert.ok(base.running <= DEFAULTS['queue.max'] + 1e-9 && base.maxRunning <= DEFAULTS['queue.max'], 'never more pre-habits than the queue allows');

  const eager = sim.simulate({ ...DEFAULTS, 'promote.days': 1 }, { people });
  const slow = sim.simulate({ ...DEFAULTS, 'promote.days': 6 }, { people });
  assert.ok(eager.wait < slow.wait, 'a lower threshold promotes sooner');

  const low = sim.simulate({ ...DEFAULTS, 'bar.minRate': 0.6 }, { people });
  const high = sim.simulate({ ...DEFAULTS, 'bar.minRate': 0.9 }, { people });
  assert.ok(low.graduated > high.graduated, 'a lower bar graduates more');

  const skipped = sim.simulate({ ...DEFAULTS, 'count.unlogged': 'skipped' }, { people });
  assert.ok(skipped.graduated > base.graduated, 'leaving forgotten days out graduates more');
  assert.ok(skipped.missedGrad < base.missedGrad, 'and misses fewer that were really able');

  const strict = sim.simulate({ ...DEFAULTS, 'match.similarity': 0.8 }, { people });
  const loose = sim.simulate({ ...DEFAULTS, 'match.similarity': 0.3 }, { people });
  assert.ok(loose.misattributed > base.misattributed, 'loose matching merges wishes that are different');
  assert.ok(strict.promoted !== base.promoted || strict.wait !== base.wait, 'strict matching splits wishes that are the same');
});
