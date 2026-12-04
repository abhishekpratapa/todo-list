// The Aspirations part of the page (public/aspirations.js) with a stand-in for
// the browser: just enough of `document` for it to run, and an api() that
// answers as the server does. For what the page does with keys, which the
// route tests can't see.

import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

// The page imports '/aspiration-forms.js' as the browser sees it.
register(`data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    if (specifier === '/aspiration-forms.js') return next(${JSON.stringify(new URL('../public/aspiration-forms.js', import.meta.url).href)}, context);
    return next(specifier, context);
  }`)}`);

class El {
  constructor(id) {
    this.id = id;
    this.hidden = false;
    this.innerHTML = '';
    this.textContent = '';
    this.classes = new Set();
    this.listeners = {};
    this.classList = {
      add: (c) => this.classes.add(c),
      remove: (c) => this.classes.delete(c),
      toggle: (c, on) => (on ?? !this.classes.has(c) ? this.classes.add(c) : this.classes.delete(c)),
      contains: (c) => this.classes.has(c),
    };
  }
  setAttribute() {}
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  contains() {
    return false;
  }
}

const els = Object.fromEntries(['prehabits', 'asp-drawer', 'a-body', 'a-label', 'aspirations-open', 'scrim'].map((id) => [`#${id}`, new El(id)]));
globalThis.document = {
  activeElement: null,
  querySelector: (sel) => els[sel] ?? (sel === '.drawer.open' ? Object.values(els).find((e) => e.classes.has('open')) ?? null : null),
};

const { createAspirations } = await import('../public/aspirations.js');

const day = (d) => ({ day: d, asked: true, outcome: null });
const plan = { schedule: { kind: 'daily' }, length: 14, conditions: [], bar: { minRate: 0.8, anchor: 'none' } };
const prehabit = {
  id: 1, title: 'Stretch', stage: 'prehabit', phrasings: ['stretch'], plan, rev: 1,
  round: { n: 1, day: 1, rate: null, complete: false, plan, check: { met: false, requirements: [] } },
  today: day('2026-06-01'), yesterday: { ...day('2026-05-31'), asked: false },
};
const round = {
  ...prehabit.round, start: '2026-06-01', end: '2026-06-14', left: 14, canMeet: true, done: 0, missed: 0, asked: 0, days: [],
  conditions: [], places: { places: [], total: 0 }, times: { windows: [], total: 0, spread: null }, suggestion: null,
};
const list = { aspirations: [prehabit], wishes: 0, faded: 0, questions: { due: [] } };

async function api(method, url) {
  if (url === '/api/aspirations') return list;
  if (url.endsWith('/attempts')) return { attempt: { day: '2026-06-01', at: '2026-06-01T15:00:00Z' }, list };
  if (url === '/api/aspirations/1') return { ...prehabit, attempts: [], rounds: [round] };
  throw new Error(`${method} ${url}`);
}

test('Esc closes the pre-habit panel first, not the follow-up hidden behind it', async () => {
  const page = createAspirations({ api, toast: () => {}, esc: (s) => String(s ?? ''), closeOthers: () => {}, openHabit: () => {} });
  await page.refresh();
  page.open(1);
  await new Promise((r) => setTimeout(r, 10)); // the panel loads the pre-habit in full
  // "Missed" pressed in the panel: logged, with its follow-up under the strip.
  const target = { closest: (sel) => ({ '[data-log]': { dataset: { log: 'missed', day: 'today' } } })[sel] ?? null };
  await els['#asp-drawer'].listeners.click[0]({ target });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(page.isOpen(), true);
  assert.match(els['#prehabits'].innerHTML, /trial-follow/, 'the follow-up is there, under the strip');

  assert.equal(page.escape(), true);
  assert.equal(page.isOpen(), false, 'the panel, which is on top, goes first');
  assert.equal(page.escape(), true, 'then the follow-up');
  assert.equal(page.escape(), false, 'and then there is nothing left to close');
});
