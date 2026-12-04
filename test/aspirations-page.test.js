// The Aspirations part of the page (public/aspirations.js) with a stand-in for
// the browser: just enough of `document` for it to run, and an api() that
// answers as the server does. For what the page does with keys, which the
// route tests can't see. And quick capture (public/capture.js), for when its
// window closes.

import assert from 'node:assert/strict';
import { register } from 'node:module';
import test, { mock } from 'node:test';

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

const els = Object.fromEntries(['prehabits', 'asp-drawer', 'a-body', 'a-label', 'aspirations-open', 'scrim', 'text', 'preview', 'status', 'capture'].map((id) => [`#${id}`, new El(id)]));
const docListeners = {};
globalThis.document = {
  activeElement: null,
  querySelector: (sel) => els[sel] ?? (sel === '.drawer.open' ? Object.values(els).find((e) => e.classes.has('open')) ?? null : null),
  addEventListener: (type, fn) => (docListeners[type] ??= []).push(fn),
};

// The follow-up as the panel shows it: the stand-in finds it in the panel's
// HTML, and notes when its first field is focused.
let focused = 0;
els['#a-body'].querySelector = (sel) => (sel === '.trial-follow' && /trial-follow/.test(els['#a-body'].innerHTML)
  ? { scrollIntoView() {}, querySelector: () => ({ focus: () => focused++ }) }
  : null);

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
// A pre-habit, the habit one became, a wish and a dropped one.
const graduated = { ...prehabit, id: 2, title: 'Floss', stage: 'habit', habitId: 7, round: null };
const wish = { id: 3, title: 'Learn the guitar', stage: 'wish', phrasings: ['learn the guitar'], said: { days: 1, needed: 3, times: 1, dates: ['2026-06-01'] }, rev: 1 };
const dropped = { ...wish, id: 4, title: 'Run', stage: 'dropped' };
const list = { aspirations: [prehabit, graduated], wishes: 1, faded: 0, questions: { due: [] } };
const full = (a) => ({ ...a, note: null, attempts: [], rounds: a.stage === 'prehabit' ? [round] : [] });

// An attempt's answer can be held back, to move the panel while it is sent.
let held = null;
async function api(method, url) {
  if (url === '/api/aspirations') return list;
  if (url.endsWith('/attempts') && held) await held;
  if (url.endsWith('/attempts')) return { attempt: { day: '2026-06-01', at: '2026-06-01T15:00:00Z' }, list };
  if (url.startsWith('/api/aspirations?stage=wish')) return { aspirations: [wish] };
  if (url === '/api/aspirations?stage=dropped') return { aspirations: [dropped] };
  if (url === '/api/aspirations/tuning') return { settings: [], proposals: [], notices: [], history: [], questions: { kinds: [] } };
  const one = [prehabit, graduated, wish, dropped].find((a) => url === `/api/aspirations/${a.id}`);
  if (one) return full(one);
  throw new Error(`${method} ${url}`);
}

const settle = () => new Promise((r) => setTimeout(r, 10));
const page = () => createAspirations({ api, toast: () => {}, esc: (s) => String(s ?? ''), closeOthers: () => {}, openHabit: () => {} });
const logButton = (log) => ({ closest: (sel) => ({ '[data-log]': { dataset: { log, day: 'today' } } })[sel] ?? null });
const strip = (a, log) => ({ closest: (sel) => ({ '[data-log]': { dataset: { log, day: 'today' } }, '[data-asp]': { dataset: { asp: String(a) } } })[sel] ?? null });

test('pressed in the panel, the follow-up opens in the panel, focused; Esc closes it, then the panel', async () => {
  const p = page();
  await p.refresh();
  p.open(1);
  await settle(); // the panel loads the pre-habit in full
  focused = 0;
  await els['#asp-drawer'].listeners.click.at(-1)({ target: logButton('missed') });
  await settle();
  assert.equal(p.isOpen(), true);
  assert.match(els['#a-body'].innerHTML, /class="trial-follow"[^>]*data-follow="1"/, 'the follow-up is in the panel');
  assert.match(els['#a-body'].innerHTML, /What got in the way\?/);
  assert.doesNotMatch(els['#prehabits'].innerHTML, /trial-follow/, 'and not under the strip, behind the panel');
  assert.ok(focused >= 1, 'its first field has the focus');
  // It comes after the buttons it follows.
  const html = els['#a-body'].innerHTML;
  assert.ok(html.indexOf('class="trial-follow"') > html.lastIndexOf('data-log='), 'under the buttons it follows');
  assert.ok(html.indexOf('class="trial-follow"') < html.indexOf('To graduate'), 'and before the rest of the panel');

  assert.equal(p.escape(), true);
  assert.equal(p.isOpen(), true, 'the follow-up, which is on top, goes first');
  assert.doesNotMatch(els['#a-body'].innerHTML, /trial-follow/);
  assert.equal(p.escape(), true);
  assert.equal(p.isOpen(), false, 'then the panel');
  assert.doesNotMatch(els['#prehabits'].innerHTML, /trial-follow/, 'leaving nothing behind under the strip');
  assert.equal(p.escape(), false, 'and then there is nothing left to close');
});

test('a follow-up left open in the panel goes with it, and does not turn up under the strip', async () => {
  const p = page();
  await p.refresh();
  p.open(1);
  await settle();
  await els['#asp-drawer'].listeners.click.at(-1)({ target: logButton('done') });
  await settle();
  assert.match(els['#a-body'].innerHTML, /Anything to add\?/);
  p.close();
  assert.doesNotMatch(els['#prehabits'].innerHTML, /trial-follow/);
  assert.equal(p.escape(), false);
});

test('pressed on the strip with no panel open, the follow-up stays under the strip', async () => {
  const p = page();
  await p.refresh();
  focused = 0;
  await els['#prehabits'].listeners.click.at(-1)({ target: strip(1, 'done') });
  await settle();
  assert.equal(p.isOpen(), false);
  assert.match(els['#prehabits'].innerHTML, /class="trial-follow"[^>]*data-follow="1"/);
  assert.equal(focused, 0, 'the panel was not involved');
  assert.equal(p.escape(), true, 'Esc closes it');
  assert.doesNotMatch(els['#prehabits'].innerHTML, /trial-follow/);
  assert.equal(p.escape(), false);
});

test('a panel closed or moved on while its attempt is sent: the follow-up goes under the strip', async () => {
  for (const move of [(p) => p.close(), (p) => p.openList(), (p) => p.open(3)]) {
    const p = page();
    await p.refresh();
    p.open(1);
    await settle();
    let release;
    held = new Promise((r) => (release = r));
    const logged = els['#asp-drawer'].listeners.click.at(-1)({ target: logButton('missed') });
    move(p);
    release();
    held = null;
    await logged;
    await settle();
    assert.doesNotMatch(els['#a-body'].innerHTML, /trial-follow/);
    assert.match(els['#prehabits'].innerHTML, /class="trial-follow"[^>]*data-follow="1"/, `shown under the strip, not lost: ${move}`);
    if (p.isOpen()) assert.equal(p.escape(), true, 'Esc closes the panel on top');
    assert.equal(p.isOpen(), false);
    assert.equal(p.escape(), true, 'then the follow-up');
    assert.doesNotMatch(els['#prehabits'].innerHTML, /trial-follow/);
    assert.equal(p.escape(), false);
  }
});

test("the Wishes list opened over a pre-habit's follow-up takes it away; Esc closes the list", async () => {
  const p = page();
  await p.refresh();
  p.open(1);
  await settle();
  await els['#asp-drawer'].listeners.click.at(-1)({ target: logButton('done') });
  await settle();
  assert.match(els['#a-body'].innerHTML, /trial-follow/);
  p.openList();
  await settle();
  assert.equal(p.escape(), true);
  assert.equal(p.isOpen(), false, 'the first Esc closes what is seen, not a follow-up out of sight');
  assert.equal(p.escape(), false);
});

test('saved with Enter in one of its fields, the follow-up in the panel goes', async () => {
  const p = page();
  await p.refresh();
  p.open(1);
  await settle();
  await els['#asp-drawer'].listeners.click.at(-1)({ target: logButton('done') });
  await settle();
  let blurred = 0;
  const field = { closest: (sel) => (sel === '.trial-follow' ? {} : null), matches: () => true, blur: () => { blurred++; document.activeElement = null; } };
  document.activeElement = field;
  const drawer = els['#asp-drawer'];
  drawer.contains = (el) => el === field;
  try {
    await drawer.listeners.submit.at(-1)({ preventDefault() {}, target: { closest: (sel) => (sel === '.trial-follow' ? {} : null) } });
    await settle();
  } finally {
    drawer.contains = () => false;
    document.activeElement = null;
  }
  assert.equal(blurred, 1, 'the field is left');
  assert.doesNotMatch(els['#a-body'].innerHTML, /trial-follow/, 'so the panel shows it saved');
});

test("a panel is headed by its aspiration's stage", async () => {
  const p = page();
  await p.refresh();
  p.openList(); // so the wishes and the dropped ones are known
  await settle();
  for (const [id, heading] of [[1, 'Pre-habit'], [2, 'Habit'], [3, 'Wish'], [4, 'Dropped']]) {
    p.open(id);
    assert.equal(els['#a-label'].textContent, heading, `#${id} while it loads`);
    await settle();
    assert.equal(els['#a-label'].textContent, heading, `#${id}`);
    p.close();
  }
});

// Quick capture closes a moment after a wish is said (2.5 s) or a task added
// (450 ms), unless the owner starts typing again or comes back to the field.
test('quick capture stays open while the owner types again', async (t) => {
  let hidden = 0;
  globalThis.window = { captureWindow: { hide: () => hidden++ } };
  globalThis.fetch = async (url, { body }) => {
    const text = JSON.parse(body).quick ?? JSON.parse(body).text;
    const data = url === '/api/aspirations' ? { message: 'A new wish.' }
      : url === '/api/todos' ? { title: text }
        : url === '/api/parse' ? { title: text, fields: {} }
          : { line: 'A wish.' };
    return { ok: true, json: async () => data };
  };
  const input = els['#text'];
  input.focus = () => {};
  await import('../public/capture.js');
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const enter = async (text) => {
    input.value = text;
    for (const fn of docListeners.keydown) fn({ key: 'Enter', isComposing: false, preventDefault() {} });
    await flush();
  };
  const fire = (type) => {
    for (const fn of input.listeners[type] ?? []) fn({});
  };

  for (const [line, ms, said] of [['~ type faster', 2500, 'Wish noted'], ['Call the dentist', 450, 'Added “Call the dentist”']]) {
    // Left alone, it closes.
    hidden = 0;
    window.resetCapture();
    await enter(line);
    assert.equal(els['#status'].textContent, said);
    mock.timers.tick(ms - 1);
    assert.equal(hidden, 0, `${line}: not before ${ms} ms`);
    mock.timers.tick(1);
    assert.equal(hidden, 1, `${line}: closed after ${ms} ms`);

    // Typing again keeps it open.
    hidden = 0;
    window.resetCapture();
    await enter(line);
    mock.timers.tick(ms / 2);
    input.value = 'l';
    fire('input');
    mock.timers.tick(10000);
    assert.equal(hidden, 0, `${line}: typing again cancels the close`);

    // So does coming back to the field.
    window.resetCapture();
    await enter(line);
    mock.timers.tick(ms / 2);
    fire('focus');
    mock.timers.tick(10000);
    assert.equal(hidden, 0, `${line}: focusing the field cancels the close`);
  }
});
