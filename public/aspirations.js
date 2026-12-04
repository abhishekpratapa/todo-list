// Aspirations on the dashboard: the road from a wish to a habit.
//
//   - Pre-habits get a strip under the Habits strip, marked as trials, each with
//     today's Done and Missed and a small follow-up for where, what was so, and a
//     note. Pressed in a pre-habit's panel, the follow-up opens there instead.
//   - A pre-habit opens in a panel like a habit's: its plan, the round day by
//     day, the graduation checklist, what made a difference, where and when it
//     worked, earlier rounds, and Revise, Graduate and Drop.
//   - Wishes stay out of sight. The only trace of them is the quiet
//     "Aspirations" entry at the foot of the page (and the A key), which opens
//     the list of wishes and the Tuning screen.
//   - A feedback question is a small card in the Aspirations panel, the
//     pre-habit panel, or (when it is about a pre-habit) under the strip. Esc or
//     a swipe is "Not now". Never in quick capture.
//
// Every number comes from the server as it is (src/trials.js works them out);
// nothing about rates or bars is decided here.

import { ANCHOR_LABELS, WEEKDAYS, formFromPlan, isWishLine, planFromForm, successTimes, windowSpans } from '/aspiration-forms.js';

const ICONS = {
  flask: '<svg viewBox="0 0 24 24"><path d="M9.5 3h5M10.5 3v6.2L5.3 18.4A1.8 1.8 0 006.9 21h10.2a1.8 1.8 0 001.6-2.6L13.5 9.2V3M7.6 15h8.8"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  dot: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4.5"/></svg>',
};

const percent = (value) => (value === null || value === undefined ? '–' : `${Math.round(value * 100)}%`);
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const utc = (day) => Date.parse(`${day}T00:00:00Z`);
const fmtDay = (day, options = { month: 'short', day: 'numeric' }) => new Date(utc(day)).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });
const fmtWhen = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtClock = (time) => new Date(2001, 0, 1, Number(time.slice(0, 2)), Number(time.slice(3, 5))).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const andList = (items) => (items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const COLORS = ['red', 'orange', 'yellow', 'green', 'mint', 'teal', 'blue', 'indigo', 'purple', 'pink', 'gray'];
const SOURCES = { owner: 'You', feedback: 'From your feedback', claude: 'Claude' };
const TUNE_KINDS = { feedback: 'Tuned from feedback', learned: 'Learned from corrections', hand: 'Set by hand' };
const APPLIES = { round: 'Applies to new rounds', promotion: 'Applies to the next promotion', now: 'Applies at once' };
const GROUPS = [
  ['Becoming a pre-habit', (k) => k.startsWith('promote.') || k === 'queue.max' || k.startsWith('wish.') || k.startsWith('match.')],
  ['Rounds and the bar', (k) => k.startsWith('round.') || k.startsWith('bar.') || k === 'count.unlogged'],
  ['Reminders', (k) => k.startsWith('reminder.')],
  ['Questions and changes', (k) => k.startsWith('questions.') || k.startsWith('tuning.')],
];
// What each stage is called, in a panel's heading and under its title.
const STAGE_NAMES = { wish: 'Wish', prehabit: 'Pre-habit', habit: 'Habit', dropped: 'Dropped' };
const DAY_NAMES = { d: 'done', x: 'missed', u: 'nothing logged', o: 'today, still open', _: 'to come', '.': 'not asked for' };

export function createAspirations({ api, toast, esc, closeOthers, openHabit }) {
  const $ = (sel) => document.querySelector(sel);
  const strip = $('#prehabits');
  const drawer = $('#asp-drawer');
  const body = $('#a-body');
  const label = $('#a-label');
  const entry = $('#aspirations-open');
  const scrim = $('#scrim');

  const state = {
    available: false, // until the server says it has aspirations (a Mac older than this has none)
    list: [], // pre-habits and the habits they became
    wishes: 0,
    faded: 0,
    questions: { due: [] },
    defaultPlan: null,
    // What the panel shows: null (closed), { kind: 'prehabit', id } or { kind: 'list', tab: 'wishes' | 'tuning' };
    // `form` on either is a form shown in its place: { kind: 'revise' | 'graduate' | 'promote', id }.
    view: null,
    detail: null, // the open aspiration in full (GET /api/aspirations/:id)
    wishList: [],
    dropped: [],
    showFaded: false,
    tuning: null,
    // The follow-up after Done or Missed: { id, outcome, day, at, values, where }. It
    // shows where the button was pressed: under the strip, or in the pre-habit's
    // panel, which would otherwise cover it.
    follow: null,
    followKnown: null, // { id, places, tags } for its suggestions
    pending: false, // a render put off while a field in the panel has focus
  };

  const byId = (id) => state.list.find((a) => a.id === id);
  const prehabits = () => state.list.filter((a) => a.stage === 'prehabit');

  // ---------- talking to the server ----------

  function take(data) {
    state.available = true;
    state.list = data.aspirations;
    state.wishes = data.wishes;
    state.faded = data.faded;
    state.questions = data.questions ?? { due: [] };
    if (data.defaultPlan) state.defaultPlan = data.defaultPlan;
    render();
  }

  async function refresh() {
    try {
      take(await api('GET', '/api/aspirations'));
      if (state.view) await reloadView();
    } catch (e) {
      // Not found: the server (or the Mac whose list this is) is older than aspirations.
      if (e.status === 404) {
        state.available = false;
        state.list = [];
        render();
      } else toast(e.message);
    }
  }

  // What the open panel needs beyond the list.
  async function reloadView() {
    const v = state.view;
    if (!v) return;
    try {
      if (v.kind === 'prehabit') {
        const detail = await api('GET', `/api/aspirations/${v.id}`);
        if (state.view === v) state.detail = detail;
      } else {
        const stage = (s) => api('GET', `/api/aspirations?stage=${s}${s === 'wish' && state.showFaded ? '&faded=true' : ''}`);
        const [wishes, dropped, tuning] = await Promise.all([stage('wish'), stage('dropped'), api('GET', '/api/aspirations/tuning')]);
        if (state.view !== v) return;
        state.wishList = wishes.aspirations;
        state.dropped = dropped.aspirations;
        state.tuning = tuning;
      }
      renderPanel();
    } catch (e) {
      if (e.status === 404 && v.kind === 'prehabit') return close(); // deleted elsewhere
      toast(e.message);
    }
  }

  // A change answers with the list as it now stands (and the aspiration in full).
  async function send(method, url, input, { quiet = false } = {}) {
    try {
      const data = await api(method, url, input ?? {});
      if (data.list) take(data.list);
      else if (data.aspirations) take(data);
      if (data.aspiration?.rounds && state.view?.kind === 'prehabit' && state.view.id === data.aspiration.id) state.detail = data.aspiration;
      await reloadView();
      return data;
    } catch (e) {
      if (!quiet) toast(e.message, { ms: 8000 });
      refresh();
      throw e;
    }
  }

  // Changes to the settings answer with the Tuning screen as it now stands.
  async function tune(url, input) {
    try {
      state.tuning = await api('POST', url, input);
      renderPanel();
      refresh(); // the default plan and the questions may have changed with it
    } catch (e) {
      toast(e.message, { ms: 8000 });
      reloadView();
    }
  }

  // ---------- logging ----------

  async function log(id, outcome, day, where = 'strip') {
    const a = byId(id);
    if (!a) return;
    const shown = a[day];
    if (shown.outcome === outcome) {
      // Pressed again: take it back.
      if (state.follow?.id === id) state.follow = null;
      return send('POST', `/api/aspirations/${id}/undo`, { date: day }).catch(() => {});
    }
    const input = { outcome, date: day };
    // Done fills in where it was last done; the follow-up can change it.
    if (outcome === 'done' && a.lastPlace) input.place = a.lastPlace;
    try {
      const { attempt } = await send('POST', `/api/aspirations/${id}/attempts`, input);
      // The panel may have closed, or moved on, while this was sent: then the
      // follow-up goes under the strip rather than nowhere.
      if (where === 'panel' && !panelShows(id)) where = 'strip';
      state.follow = { id, outcome, day: attempt.day, at: attempt.at, where, values: { place: attempt.place ?? '', conditions: {}, tags: '', note: '' } };
      renderFollow({ focus: where === 'panel' });
      loadKnown(id);
    } catch {
      // send() said what went wrong
    }
  }

  // The places and tags used before, as suggestions in the follow-up.
  async function loadKnown(id) {
    try {
      const detail = await api('GET', `/api/aspirations/${id}`);
      const standing = detail.attempts.filter((x) => !x.undone);
      const places = [...new Set([detail.plan?.place, ...standing.map((x) => x.place)].filter(Boolean))];
      const tags = [...new Set(standing.filter((x) => state.follow?.outcome !== 'missed' || x.outcome === 'missed').flatMap((x) => x.tags ?? []))];
      state.followKnown = { id, places, tags };
      if (state.follow?.id === id) renderFollow();
    } catch {
      // only suggestions
    }
  }

  // The follow-up's fields as they stand, so a live update doesn't lose them.
  function keepFollowValues() {
    const f = state.follow;
    const form = f && (f.where === 'panel' ? body : strip).querySelector('.trial-follow');
    if (!f || !form) return;
    f.values.place = form.querySelector('[name=place]')?.value ?? f.values.place;
    f.values.tags = form.querySelector('[name=tags]')?.value ?? f.values.tags;
    f.values.note = form.querySelector('[name=note]')?.value ?? f.values.note;
  }

  // Logs the same day again with what the follow-up adds: the latest attempt of a
  // day is the one that counts, so this replaces the quick one.
  async function saveFollow() {
    keepFollowValues();
    const f = state.follow;
    if (!f) return;
    const tags = f.values.tags.split(',').map((t) => t.trim()).filter(Boolean);
    const input = { outcome: f.outcome, date: f.day, at: f.at, place: f.values.place || null, conditions: f.values.conditions, tags, note: f.values.note || null };
    state.follow = null;
    // Saved with Enter, a field of it still has the focus, which would keep it on
    // screen (a render waits for the field to be left).
    if (document.activeElement?.closest?.('.trial-follow')) document.activeElement.blur();
    try {
      await send('POST', `/api/aspirations/${f.id}/attempts`, input);
      toast('Saved');
    } catch {
      state.follow = f;
      renderFollow();
    }
  }

  // Shows the follow-up where it belongs. Just opened in the panel, it is
  // brought into view and its first field focused, so it can be typed in at once.
  function renderFollow({ focus = false } = {}) {
    if (state.follow?.where !== 'panel') return renderStrip();
    renderPanel();
    const form = body.querySelector('.trial-follow');
    if (!focus || !form) return;
    form.scrollIntoView?.({ block: 'nearest' });
    form.querySelector('input')?.focus();
  }

  // The follow-up's own buttons: Skip, a condition's Yes or No, a tag to add.
  // Says whether the click was in it.
  function onFollowClick(e) {
    const follow = e.target.closest('.trial-follow');
    if (!follow || !state.follow) return false;
    if (e.target.closest('[data-follow-close]')) {
      const inPanel = state.follow.where === 'panel';
      state.follow = null;
      if (inPanel) renderPanel();
      else renderStrip();
      return true;
    }
    const cond = e.target.closest('[data-cond]');
    if (cond) {
      const value = cond.dataset.value === 'true';
      const c = state.follow.values.conditions;
      if (c[cond.dataset.cond] === value) delete c[cond.dataset.cond];
      else c[cond.dataset.cond] = value;
      for (const b of cond.parentElement.querySelectorAll('button')) {
        const on = c[cond.dataset.cond] === (b.dataset.value === 'true');
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      }
      return true;
    }
    const tag = e.target.closest('[data-add-tag]');
    if (tag) {
      const input = follow.querySelector('[name=tags]');
      const tags = input.value.split(',').map((t) => t.trim()).filter(Boolean);
      if (!tags.includes(tag.dataset.addTag)) input.value = [...tags, tag.dataset.addTag].join(', ');
    }
    return true;
  }

  // ---------- the questions ----------

  function questionHtml(q) {
    return `
      <div class="asp-question" data-question="${esc(q.id)}" tabindex="0" role="group" aria-label="${esc(`A question: ${q.text}`)}">
        <p class="asp-q-text">${esc(q.text)}</p>
        <div class="asp-q-choices">
          ${q.choices.map((c) => `<button type="button" class="btn small" data-choice="${esc(c.id)}">${esc(c.label)}</button>`).join('')}
          <span class="asp-q-quiet">
            <button type="button" class="link-btn" data-choice="notnow" title="Esc, or swipe it away">Not now</button>
            <button type="button" class="link-btn" data-choice="stop">Stop asking this</button>
          </span>
        </div>
      </div>`;
  }

  async function answer(id, choice) {
    try {
      take(await api('POST', '/api/aspirations/feedback', { question: id, choice }));
      if (choice === 'stop') toast('This question won’t be asked again. Turn it back on under Aspirations → Tuning.', { ms: 6000 });
      else if (choice !== 'notnow') toast('Thanks. Noted.');
      reloadView();
    } catch (e) {
      toast(e.message, { ms: 7000 });
      refresh();
    }
  }

  // Questions about a pre-habit show under the strip; one about a wish (a merge,
  // or a wish waiting its turn) only where wishes are, in the Aspirations panel.
  const stripQuestion = () => state.questions.due.find((q) => q.ask !== 'merge' && byId(q.aspiration)?.stage === 'prehabit');

  // ---------- the strip ----------

  function roundText(a) {
    const r = a.round;
    if (r.complete) return [`Round ${r.n} ended`, percent(r.rate), r.check.met ? 'ready to graduate' : 'below its bar'].join(' · ');
    return [`Round ${r.n} · day ${r.day} of ${r.plan.length}`, r.rate === null ? null : percent(r.rate)].filter(Boolean).join(' · ');
  }

  function logButtons(a, day, { labelled = false } = {}) {
    const shown = a[day];
    const which = day === 'yesterday' ? ', yesterday' : '';
    const button = (outcome, text) => {
      const on = shown.outcome === outcome;
      return `<button type="button" class="trial-btn ${outcome}${on ? ' on' : ''}" data-log="${outcome}" data-day="${day}" aria-pressed="${on}"
                title="${esc(on ? `Logged ${outcome}. Click to take it back.` : `Log ${outcome === 'done' ? 'it done' : 'it missed'}${which}`)}"
                aria-label="${esc(`${a.title}${which}: ${text}`)}">${outcome === 'done' ? ICONS.check : ''}${text}</button>`;
    };
    if (!shown.asked) return `<span class="trial-off">${labelled ? 'Not asked for' : 'Not today'}</span>`;
    return button('done', 'Done') + button('missed', 'Missed');
  }

  function cardHtml(a) {
    const open = state.view?.kind === 'prehabit' && state.view.id === a.id;
    return `
      <article class="habit prehabit${open ? ' selected' : ''}${a.round.complete ? ' ended' : ''}" data-asp="${a.id}" tabindex="0" aria-label="${esc(`${a.title}, a pre-habit on trial`)}">
        <span class="habit-icon trial-icon" aria-hidden="true">${ICONS.flask}</span>
        <div class="habit-main">
          <div class="habit-name trial-name"><span>${esc(a.title)}</span><span class="trial-tag">Trial</span></div>
          <div class="habit-line">${esc(roundText(a))}</div>
        </div>
        <div class="trial-buttons">${a.round.complete ? '<button type="button" class="trial-btn decide" data-open-asp>Decide</button>' : logButtons(a, 'today')}</div>
      </article>`;
  }

  // Yesterday asked for it and nothing is logged: offered until today ends, as for habits.
  function yesterdayHtml(a) {
    return `
      <div class="habit-risk trial-late" data-asp="${a.id}">
        <span class="habit-icon trial-icon" aria-hidden="true">${ICONS.flask}</span>
        <span class="habit-risk-text"><b>${esc(a.title)}</b> Yesterday isn’t logged yet.</span>
        <div class="trial-buttons">${logButtons(a, 'yesterday')}</div>
      </div>`;
  }

  // The follow-up, if it belongs where: 'strip' or 'panel'.
  function followHtml(where) {
    const f = state.follow;
    const a = f?.where === where && byId(f.id);
    if (!a) return '';
    const known = state.followKnown?.id === f.id ? state.followKnown : { places: [], tags: [] };
    const when = f.day === a.today.day ? 'today' : 'yesterday';
    if (f.outcome === 'missed') {
      return `
        <form class="trial-follow" data-follow="${a.id}" aria-label="${esc(`What got in the way of ${a.title}`)}">
          <div class="trial-follow-head"><b>${esc(a.title)}</b> missed ${when}. What got in the way? <span class="muted">(optional)</span></div>
          <div class="trial-follow-row">
            ${known.tags.slice(0, 6).map((t) => `<button type="button" class="pill small" data-add-tag="${esc(t)}">${esc(t)}</button>`).join('')}
            <input name="tags" value="${esc(f.values.tags)}" placeholder="tired, travel…" aria-label="What got in the way, as tags" autocomplete="off">
          </div>
          <div class="trial-follow-row"><input name="note" value="${esc(f.values.note)}" placeholder="A note" aria-label="Note" autocomplete="off"></div>
          <div class="trial-follow-actions"><button class="btn primary small" type="submit">Save</button><button class="link-btn" type="button" data-follow-close>Skip</button></div>
        </form>`;
    }
    const conditions = a.round.plan.conditions;
    const tri = (name) => {
      const v = f.values.conditions[name];
      const b = (value, text) => `<button type="button" data-cond="${esc(name)}" data-value="${value}" class="${v === value ? 'on' : ''}" aria-pressed="${v === value}">${text}</button>`;
      return `<div class="trial-cond"><span>${esc(name)}</span><div class="seg small" role="group" aria-label="${esc(name)}">${b(true, 'Yes')}${b(false, 'No')}</div></div>`;
    };
    return `
      <form class="trial-follow" data-follow="${a.id}" aria-label="${esc(`More about ${a.title}`)}">
        <div class="trial-follow-head"><b>${esc(a.title)}</b> done ${when}, ${esc(new Date(f.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))}. Anything to add? <span class="muted">(optional)</span></div>
        <div class="trial-follow-row">
          <input name="place" value="${esc(f.values.place)}" list="trial-places" placeholder="Where" aria-label="Where" autocomplete="off">
          <datalist id="trial-places">${known.places.map((p) => `<option value="${esc(p)}"></option>`).join('')}</datalist>
          <input name="tags" value="${esc(f.values.tags)}" placeholder="Tags: coffee, early…" aria-label="Tags" autocomplete="off">
        </div>
        ${conditions.length ? `<div class="trial-follow-row conds">${conditions.map(tri).join('')}</div>` : ''}
        <div class="trial-follow-row"><input name="note" value="${esc(f.values.note)}" placeholder="A note" aria-label="Note" autocomplete="off"></div>
        <div class="trial-follow-actions"><button class="btn primary small" type="submit">Save</button><button class="link-btn" type="button" data-follow-close>Skip</button></div>
      </form>`;
  }

  function renderStrip() {
    const list = prehabits();
    strip.hidden = !state.available || !list.length;
    if (strip.hidden) {
      strip.innerHTML = '';
      return;
    }
    // A field in the follow-up being typed in: leave it be until it is left.
    if (strip.querySelector('.trial-follow')?.contains(document.activeElement)) {
      state.pending = true;
      return;
    }
    keepFollowValues();
    const left = list.filter((a) => a.today.asked && !a.today.outcome && !a.round.complete).length;
    const late = list.filter((a) => a.yesterday.asked && !a.yesterday.outcome);
    const q = stripQuestion();
    strip.innerHTML = `
      <div class="habits-head">
        <span class="section-label">Pre-habits</span>
        <span class="trial-note">${left ? `Trials · ${left} to log today` : 'Trials · all logged today'}</span>
      </div>
      ${late.map(yesterdayHtml).join('')}
      <div class="habit-grid">${list.map(cardHtml).join('')}</div>
      ${followHtml('strip')}
      ${q ? questionHtml(q) : ''}`;
  }

  // ---------- the quiet entry ----------

  function renderEntry() {
    entry.hidden = !state.available;
    entry.textContent = state.wishes ? `Aspirations · ${plural(state.wishes, 'wish', 'wishes')}` : 'Aspirations';
    entry.setAttribute('aria-label', `Aspirations: ${plural(state.wishes, 'wish', 'wishes')} kept out of sight. Press A.`);
  }

  // ---------- the panel ----------

  function renderPanel() {
    const v = state.view;
    if (!v) {
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'true');
      if (!document.querySelector('.drawer.open')) scrim.hidden = true;
      return;
    }
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    scrim.hidden = false;
    // Typing in a field here (a title, a note, a setting): don't pull it away.
    if (drawer.contains(document.activeElement) && document.activeElement.matches('input, textarea, select')) {
      state.pending = true;
      return;
    }
    // A form keeps what is typed into it until it is sent or left.
    if (v.form && body.querySelector('form.asp-form')) return;
    state.pending = false;
    if (v.form) {
      label.textContent = { revise: 'Revise the plan', graduate: 'Graduate', promote: 'Make it a pre-habit' }[v.form.kind];
      body.innerHTML = v.form.kind === 'graduate' ? graduateForm() : planForm();
      body.querySelector('input, select, button')?.focus();
      return;
    }
    if (v.kind === 'prehabit') {
      label.textContent = STAGE_NAMES[stageOf(v.id)] ?? 'Aspiration';
      keepFollowValues();
      body.innerHTML = state.detail?.id === v.id ? aspirationHtml(state.detail) : '<p class="asp-empty">Loading…</p>';
      return;
    }
    label.textContent = 'Aspirations';
    body.innerHTML = `
      <div class="seg small asp-tabs" role="tablist" aria-label="Aspirations">
        <button type="button" role="tab" data-tab="wishes" class="${v.tab === 'wishes' ? 'on' : ''}" aria-selected="${v.tab === 'wishes'}">Wishes</button>
        <button type="button" role="tab" data-tab="tuning" class="${v.tab === 'tuning' ? 'on' : ''}" aria-selected="${v.tab === 'tuning'}">Tuning</button>
      </div>
      ${v.tab === 'tuning' ? tuningHtml() : wishesHtml()}`;
  }

  // Whether the panel is this pre-habit's (a form over it goes back to it).
  function panelShows(id) {
    return state.view?.kind === 'prehabit' && state.view.id === id;
  }

  // An aspiration's stage, from whichever list has it while its detail loads.
  function stageOf(id) {
    if (state.detail?.id === id) return state.detail.stage;
    return [...state.list, ...state.wishList, ...state.dropped].find((a) => a.id === id)?.stage;
  }

  // ----- one aspiration -----

  function tiles(r) {
    const list = [
      [percent(r.rate), 'rate so far', r.rate !== null && r.rate >= r.plan.bar.minRate ? 'ok' : ''],
      [`${r.done}/${r.asked}`, 'done of counted', ''],
      [r.complete ? 'Ended' : `${r.day}/${r.plan.length}`, r.complete ? fmtDay(r.end) : 'day', ''],
      [r.complete ? '0' : String(r.left), 'days left', ''],
    ];
    return `<div class="habit-tiles trial-tiles">${list.map(([num, lbl, cls]) => `<div class="habit-tile ${cls}"><span class="num">${esc(num)}</span><span class="lbl">${esc(lbl)}</span></div>`).join('')}</div>`;
  }

  function planDetails(plan) {
    return [
      plan.time ? `at ${fmtClock(plan.time)}` : null,
      plan.place ? `at ${plan.place}` : null,
      plan.cue ? `after “${plan.cue}”` : null,
    ].filter(Boolean).join(', ');
  }

  function barText(bar) {
    const anchor = bar.anchor === 'none' ? '' : `, anchored by ${ANCHOR_LABELS[bar.anchor].toLowerCase()} (${percent(bar.anchorShare)} of successes)`;
    return `To graduate: ${percent(bar.minRate)} of the days counted${bar.minAttempts ? `, at least ${bar.minAttempts} of them` : ''}${anchor}.`;
  }

  // The round as a row of days.
  function daysRow(r) {
    return `<div class="trial-days" role="img" aria-label="${esc(`Round ${r.n}: ${r.done} done, ${r.missed} missed`)}">${r.days.map((d) => {
      const code = { done: 'd', missed: 'x', unlogged: 'u', open: 'o', future: '_', off: '.', none: '.' }[d.state];
      return `<i class="t-${code === '.' ? 'off' : code === '_' ? 'future' : code}" title="${esc(`${fmtDay(d.day, { weekday: 'short', month: 'short', day: 'numeric' })}: ${DAY_NAMES[code]}`)}"></i>`;
    }).join('')}</div>`;
  }

  function checklistHtml(check) {
    return `<ul class="asp-check">${check.requirements.map((r) => `
      <li class="${r.met ? 'met' : ''}"><span class="mark" aria-hidden="true">${r.met ? ICONS.check : ''}</span><span>${esc(r.text)}</span><span class="sr">${r.met ? 'met' : 'not met'}</span></li>`).join('')}</ul>`;
  }

  // A 24-hour strip: each success a dot, the time windows shaded.
  function clockStrip(r, times) {
    const windows = r.times.windows.slice(0, r.plan.bar.maxWindows);
    const spans = windows.flatMap((w) => windowSpans(w.from, w.until).map((s) => `<span class="win" style="left:${s.left}%;width:${s.width}%" title="${esc(`${w.count} between ${w.from} and ${w.until}`)}"></span>`));
    const dots = times.map((t) => `<i style="left:${(Number(t.time.slice(0, 2)) * 60 + Number(t.time.slice(3, 5))) / 14.4}%" title="${esc(`${fmtDay(t.day)}, ${t.time}${t.place ? ` at ${t.place}` : ''}`)}"></i>`);
    return `
      <div class="clock-strip" role="img" aria-label="${esc(`Times of the successes: ${times.map((t) => t.time).join(', ') || 'none yet'}`)}">
        <div class="clock-track">${spans.join('')}${dots.join('')}</div>
        <div class="clock-ticks"><span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>
      </div>`;
  }

  function consistencyHtml(a, r) {
    const times = successTimes(a.attempts, r.n);
    const places = r.places.places.slice(0, 4).map((p) => `${p.name}: ${p.count} of ${r.places.total}`);
    const windows = r.times.windows.map((w) => `${w.count} of ${r.times.total} between ${w.from} and ${w.until}`);
    const spread = r.times.spread === null ? '' : ` Spread: ±${r.times.spread} minutes.`;
    if (!r.places.total) return '<p class="asp-empty">Where and when show up once something is done.</p>';
    return `
      <p class="asp-line">${places.length ? `Where: ${esc(places.join(' · '))}.` : 'No place logged yet.'}</p>
      <p class="asp-line">${windows.length ? `When: ${esc(windows.join('; '))}.${esc(spread)}` : 'No times yet.'}</p>
      ${clockStrip(r, times)}`;
  }

  function pastRoundsHtml(rounds) {
    if (!rounds.length) return '';
    return `
      <div class="section-row"><span class="section-label">Earlier rounds</span></div>
      <ul class="asp-rounds">${rounds.slice().reverse().map((r) => `
        <li><b>Round ${r.n}</b> · ${esc(fmtDay(r.start))} – ${esc(fmtDay(r.stopped ?? r.end))} · ${r.done} of ${r.asked}${r.rate !== null ? ` (${percent(r.rate)})` : ''} · ${esc(r.outcome ?? 'ended')}${r.why ? `<span class="muted">: ${esc(r.why)}</span>` : ''}
          <div class="muted small">${esc(r.plan ? planLine(r.plan) : '')}</div></li>`).join('')}</ul>`;
  }

  // How a plan reads, as the server writes it ("every day for 14 days").
  const planLine = (plan) => {
    const s = plan.schedule;
    const how = s.kind === 'daily' ? 'every day' : s.kind === 'days' ? `on ${andList(s.days.map((d) => d.charAt(0).toUpperCase() + d.slice(1)))}` : `${s.target === 1 ? 'once' : s.target === 2 ? 'twice' : `${s.target} times`} a week`;
    return `${how} for ${s.kind === 'weekly' ? plural(plan.length / 7, 'week') : plural(plan.length, 'day')}`;
  };

  function aspirationHtml(a) {
    const head = `
      <div class="habit-title"><span class="habit-icon trial-icon" aria-hidden="true">${ICONS.flask}</span>
        <textarea class="d-title" id="a-title" rows="1" aria-label="Title">${esc(a.title)}</textarea></div>`;
    const note = `<textarea class="asp-note" id="a-note" rows="2" placeholder="A note" aria-label="Note">${esc(a.note ?? '')}</textarea>`;
    const questions = state.questions.due.filter((q) => q.aspiration === a.id).map(questionHtml).join('');
    const said = a.phrasings.length > 1 ? `<p class="asp-line muted">Said as ${esc(andList(a.phrasings.map((p) => `“${p}”`)))}.</p>` : '';
    const past = a.rounds.filter((r) => a.stage !== 'prehabit' || r.n !== a.round?.n);
    const remove = `<button class="btn danger" type="button" data-delete>Delete…</button>`;

    if (a.stage !== 'prehabit') {
      const what = {
        habit: 'Graduated: it is a habit now.',
        dropped: 'Dropped. Its history is kept; saying it again brings it back as a wish.',
        wish: `A wish, said on ${plural(a.said.days, 'day')} of the ${a.said.needed} it takes.`,
      }[a.stage];
      return `${head}
        <div class="habit-schedule">${esc(STAGE_NAMES[a.stage])}</div>
        <p class="habit-note">${esc(what)}</p>
        ${questions}${said}${note}
        ${pastRoundsHtml(past)}
        <div class="habit-actions">
          ${a.stage === 'habit' && a.habitId ? '<button class="btn primary" type="button" data-open-habit>Open the habit</button>' : ''}
          ${a.stage === 'dropped' ? '<button class="btn" type="button" data-revive>Bring it back as a wish</button>' : ''}
          ${a.stage === 'wish' ? '<button class="btn" type="button" data-promote>Make it a pre-habit now</button>' : ''}
          <span class="grow"></span>${remove}
        </div>`;
    }

    const r = a.rounds.find((x) => x.n === a.round.n);
    const plan = r.plan;
    const details = planDetails(plan);
    const conditions = r.conditions.slice(0, 6);
    const yesterdayOpen = a.yesterday.asked && !a.yesterday.outcome;
    return `${head}
      <div class="habit-schedule"><span class="trial-tag">Trial</span> Round ${r.n}: ${esc(planLine(plan))}${details ? `, ${esc(details)}` : ''}</div>
      ${plan.minimum ? `<p class="asp-line">At least: <b>${esc(plan.minimum)}</b></p>` : ''}
      ${tiles(r)}
      ${r.complete ? `<p class="habit-note${r.check.met ? '' : ' risk'}">${r.check.met ? 'The round met its bar. Graduate it into a habit, or revise to keep testing.' : 'The round ended below its bar. Revise it and start another round, or drop it.'}</p>` : ''}
      ${!r.complete && !r.canMeet ? '<p class="habit-note risk">This round can no longer meet its bar. Revising now starts a new one today.</p>' : ''}
      ${questions}
      <div class="section-row"><span class="section-label">Today</span><span class="section-count">${esc(fmtDay(a.today.day, { weekday: 'short', month: 'short', day: 'numeric' }))}</span></div>
      <div class="trial-buttons panel">${logButtons(a, 'today', { labelled: true })}</div>
      ${a.yesterday.asked ? `
        <div class="section-row"><span class="section-label">Yesterday</span><span class="section-count">${yesterdayOpen ? 'can be logged until today ends' : ''}</span></div>
        <div class="trial-buttons panel">${logButtons(a, 'yesterday', { labelled: true })}</div>` : ''}
      ${state.follow?.id === a.id ? followHtml('panel') : ''}
      <div class="section-row"><span class="section-label">Round ${r.n}</span><span class="section-count">${esc(fmtDay(r.start))} – ${esc(fmtDay(r.end))}</span></div>
      ${daysRow(r)}
      <div class="section-row"><span class="section-label">To graduate</span><span class="section-count">${r.check.met ? 'all met' : `${r.check.requirements.filter((x) => x.met).length} of ${r.check.requirements.length} met`}</span></div>
      ${checklistHtml(r.check)}
      <p class="asp-line muted small">${esc(barText(plan.bar))}</p>
      ${r.suggestion ? `<div class="asp-suggestion"><p>${esc(r.suggestion.text)}</p><button class="btn small" type="button" data-revise="suggested">Revise with this</button></div>` : ''}
      <div class="section-row"><span class="section-label">What made a difference</span></div>
      ${conditions.length ? `<ul class="asp-conditions">${conditions.map((c) => `<li class="${c.diff >= 0 ? 'up' : 'down'}">${esc(c.text)}</li>`).join('')}</ul>` : '<p class="asp-empty">Shown once something has been so, and not so, on at least 3 days each.</p>'}
      <div class="section-row"><span class="section-label">Where and when</span></div>
      ${consistencyHtml(a, r)}
      ${said}
      <div class="section-row"><span class="section-label">Note</span></div>
      ${note}
      ${pastRoundsHtml(past)}
      <div class="habit-actions">
        <button class="btn" type="button" data-revise>Revise…</button>
        <button class="btn${r.check.met ? ' primary' : ''}" type="button" data-graduate title="${esc(r.check.met ? 'Make it a habit' : 'Its bar isn’t met yet: you can still graduate it, after a confirmation')}">Graduate…</button>
        <button class="btn" type="button" data-drop>Drop</button>
        <span class="grow"></span>${remove}
      </div>`;
  }

  // ----- the forms -----

  function planForm() {
    const { kind, id } = state.view.form;
    const a = kind === 'promote' ? state.wishList.find((w) => w.id === id) ?? state.detail : state.detail;
    const current = kind === 'revise' ? a.rounds.find((r) => r.n === a.round.n) : null;
    const suggested = kind === 'revise' && state.view.form.suggested ? current?.suggestion : null;
    const plan = suggested?.plan ?? (kind === 'revise' ? a.plan : a?.plan ?? state.defaultPlan);
    const v = formFromPlan(plan);
    const opt = (value, text, chosen) => `<option value="${esc(value)}"${chosen === value ? ' selected' : ''}>${esc(text)}</option>`;
    const next = kind === 'revise' ? `Start round ${a.round.n + 1}` : 'Start the trial';
    return `
      <form class="asp-form" id="plan-form" data-kind="${kind}" data-id="${a.id}">
        <h2 class="asp-form-title">${esc(a.title)}</h2>
        ${suggested ? `<p class="asp-hint">${esc(suggested.text)}</p>` : ''}
        ${kind === 'promote' ? '<p class="asp-hint">A trial: try it a fixed number of times in a fixed period, and log each day as done or missed.</p>' : ''}
        <div class="fields">
          <label class="field-label" for="pf-minimum">At least</label>
          <input id="pf-minimum" name="minimum" value="${esc(v.minimum)}" placeholder="e.g. 2 minutes of typing" autocomplete="off">
          <span class="field-note">The smallest version that still counts. Start small.</span>

          <label class="field-label" for="pf-how">How often</label>
          <select id="pf-how" name="how">${opt('daily', 'Every day', v.how)}${opt('days', 'On chosen days', v.how)}${opt('weekly', 'A number of times a week', v.how)}</select>

          <span class="field-label pf-days"${v.how === 'days' ? '' : ' hidden'}>Days</span>
          <div class="seg small pf-days weekday-seg" role="group" aria-label="Days"${v.how === 'days' ? '' : ' hidden'}>
            ${WEEKDAYS.map((d) => `<button type="button" data-day="${d}" class="${v.days.includes(d) ? 'on' : ''}" aria-pressed="${v.days.includes(d)}">${d.charAt(0).toUpperCase() + d.slice(1, 2)}</button>`).join('')}
          </div>

          <label class="field-label pf-weekly" for="pf-target"${v.how === 'weekly' ? '' : ' hidden'}>Times a week</label>
          <input class="pf-weekly" id="pf-target" name="target" type="number" min="1" max="7" value="${v.target}"${v.how === 'weekly' ? '' : ' hidden'}>

          <label class="field-label" for="pf-length">For</label>
          <div class="due-row"><input id="pf-length" name="length" type="number" min="1" max="120" value="${v.length}"><span class="pf-unit">${v.how === 'weekly' ? 'weeks' : 'days'}</span></div>

          <label class="field-label" for="pf-time">At</label>
          <input id="pf-time" name="time" type="time" value="${esc(v.time)}">

          <label class="field-label" for="pf-place">Where</label>
          <input id="pf-place" name="place" value="${esc(v.place)}" placeholder="Anywhere" autocomplete="off">

          <label class="field-label" for="pf-cue">After</label>
          <input id="pf-cue" name="cue" value="${esc(v.cue)}" placeholder="Something that already happens: coffee" autocomplete="off">

          <label class="field-label" for="pf-conditions">Note each time</label>
          <input id="pf-conditions" name="conditions" value="${esc(v.conditions)}" placeholder="slept well, at home" autocomplete="off">
        </div>

        <div class="section-row"><span class="section-label">To graduate</span></div>
        <div class="fields">
          <label class="field-label" for="pf-rate">Done on</label>
          <div class="due-row"><input id="pf-rate" name="rate" type="number" min="0" max="100" step="5" value="${v.rate}"><span>% of the days counted</span></div>
          <label class="field-label" for="pf-attempts">At least</label>
          <div class="due-row"><input id="pf-attempts" name="attempts" type="number" min="0" max="120" value="${v.attempts}"><span>days counted</span></div>
          <label class="field-label" for="pf-anchor">Anchor</label>
          <select id="pf-anchor" name="anchor">${Object.entries(ANCHOR_LABELS).map(([k, t]) => opt(k, t, v.anchor)).join('')}</select>
        </div>
        <details class="asp-more">
          <summary>Anchor details</summary>
          <div class="fields">
            <label class="field-label" for="pf-share">Share</label>
            <div class="due-row"><input id="pf-share" name="share" type="number" min="0" max="100" step="5" value="${v.share}"><span>% of successes</span></div>
            <label class="field-label" for="pf-window">Window</label>
            <div class="due-row"><input id="pf-window" name="window" type="number" min="5" max="180" step="5" value="${v.window}"><span>minutes either side</span></div>
            <label class="field-label" for="pf-windows">At most</label>
            <div class="due-row"><input id="pf-windows" name="windows" type="number" min="1" max="6" value="${v.windows}"><span>times of day</span></div>
          </div>
        </details>
        ${kind === 'revise' ? `
          <label class="section-label" for="pf-why">Why</label>
          <input class="asp-input" id="pf-why" name="why" value="${esc(suggested ? suggested.text : '')}" placeholder="What you are changing, and why (optional)" autocomplete="off">` : ''}
        <div class="habit-actions">
          <button class="btn primary" type="submit">${esc(next)}</button>
          <button class="btn" type="button" data-back>Cancel</button>
        </div>
      </form>`;
  }

  function graduateForm() {
    const a = state.detail;
    const r = a.rounds.find((x) => x.n === a.round.n);
    const h = r.suggestedHabit;
    const unmet = r.check.requirements.filter((x) => !x.met);
    const s = h.schedule;
    const slots = s.slots ?? [];
    const schedule = s.kind === 'weekly'
      ? `<p class="asp-line">${s.target === 7 ? 'Every day' : `${s.target} times a week`}, counted by the week: no time anchor to make slots from.</p>`
      : `<p class="asp-line">${s.kind === 'days' ? `On ${esc(andList(s.days.map((d) => d.charAt(0).toUpperCase() + d.slice(1))))}` : 'Every day'}, from the times that worked:</p>
         <div class="fields gf-slots">${slots.map((slot, i) => `
           <input name="slot-name-${i}" value="${esc(slot.name)}" aria-label="Name of the time of day ${i + 1}" autocomplete="off">
           <div class="due-row"><span class="muted">remind at</span><input name="slot-remind-${i}" type="time" value="${esc(slot.remind ?? '')}" aria-label="Reminder for ${esc(slot.name)}"><span class="muted small">${esc(`${slot.from}–${slot.until}`)}</span></div>`).join('')}
         </div>`;
    return `
      <form class="asp-form" id="graduate-form" data-id="${a.id}">
        <h2 class="asp-form-title">${esc(a.title)} as a habit</h2>
        ${checklistHtml(r.check)}
        ${unmet.length ? `<p class="habit-note risk">Not met yet: ${esc(unmet.map((x) => x.text).join(' '))}</p>` : ''}
        <div class="fields">
          <label class="field-label" for="gf-name">Name</label>
          <input id="gf-name" name="name" value="${esc(h.name)}" required autocomplete="off">
          <label class="field-label" for="gf-icon">Icon</label>
          <input id="gf-icon" name="icon" maxlength="8" placeholder="An emoji (optional)" autocomplete="off">
          <label class="field-label" for="gf-color">Color</label>
          <select id="gf-color" name="color">${COLORS.map((c) => `<option value="${c}"${c === 'indigo' ? ' selected' : ''}>${c.charAt(0).toUpperCase() + c.slice(1)}</option>`).join('')}</select>
        </div>
        <div class="section-row"><span class="section-label">When</span></div>
        ${schedule}
        ${h.note ? `<p class="asp-line muted">Kept with the round: ${esc(h.note)}</p>` : ''}
        <p class="asp-line muted small">A ${r.plan.length}-day round shows it can be done, not that it is automatic yet; that commonly takes two months or more. The habit’s own streak and rates take it from here.</p>
        <div class="habit-actions">
          ${unmet.length ? '<button class="btn danger" type="submit">Graduate anyway…</button>' : '<button class="btn primary" type="submit">Make it a habit</button>'}
          <button class="btn" type="button" data-back>Cancel</button>
        </div>
      </form>`;
  }

  // ----- the list of wishes -----

  function wishRow(w) {
    const dates = w.said.dates.slice(-6).map((d) => fmtDay(d));
    const meta = w.queued
      ? `Waiting its turn to be tested since ${fmtDay(w.queued)}`
      : `Said ${w.said.times === 1 ? 'once' : `${w.said.times} times`}, on ${andList(dates)}${w.said.dates.length > 6 ? ' and earlier' : ''} · ${w.said.days} of ${w.said.needed} days`;
    return `
      <li class="wish${w.faded ? ' faded' : ''}" data-wish="${w.id}">
        <div class="wish-main">
          <div class="wish-title">${esc(w.title)}${w.faded ? ' <span class="muted small">(faded)</span>' : ''}</div>
          <div class="wish-meta">${esc(meta)}</div>
          ${w.phrasings.length > 1 ? `<div class="wish-meta">Also said as ${esc(andList(w.phrasings.filter((p) => p.toLowerCase() !== w.title.toLowerCase()).slice(0, 3).map((p) => `“${p}”`)))}</div>` : ''}
        </div>
        <div class="wish-actions">
          <button class="btn small" type="button" data-promote>Make it a pre-habit now</button>
          <button class="link-btn" type="button" data-drop>Drop</button>
          <button class="link-btn danger-link" type="button" data-delete>Delete</button>
        </div>
      </li>`;
  }

  function proposalHtml(p) {
    return `
      <div class="asp-proposal" data-proposal="${esc(p.id)}">
        <p>${esc(p.evidence)}</p>
        <div class="asp-q-choices"><button type="button" class="btn small primary" data-decision="accept">${esc(p.apply)}</button><button type="button" class="btn small" data-decision="decline">${esc(p.keep)}</button></div>
      </div>`;
  }

  function wishesHtml() {
    const questions = state.questions.due.map(questionHtml).join('');
    const proposals = (state.tuning?.proposals ?? []).map(proposalHtml).join('');
    const pre = prehabits();
    const graduated = state.list.filter((a) => a.stage === 'habit');
    const needed = state.tuning?.settings.find((s) => s.key === 'promote.days')?.value;
    const link = (a, text) => `<li><button type="button" class="rel-link" data-open-asp="${a.id}">${esc(a.title)}</button><span class="muted small">${esc(text)}</span></li>`;
    return `
      ${questions}${proposals}
      <form class="asp-add" id="a-wish-form">
        <input id="a-wish" placeholder="I’d like to…" aria-label="A wish" autocomplete="off">
        <button class="btn" type="submit">Add</button>
      </form>
      <p class="asp-hint" id="a-wish-hint">Wishes stay here, out of sight. One said on ${needed ? `${needed} different days` : 'enough different days'} becomes a pre-habit: a trial.</p>
      <div class="section-row"><span class="section-label">Wishes</span><span class="section-count">${state.wishList.length}</span>
        ${state.faded || state.showFaded ? `<button class="link-btn" type="button" data-faded>${state.showFaded ? 'Hide faded' : `Show ${state.faded} faded`}</button>` : ''}</div>
      ${state.wishList.length ? `<ul class="wishes">${state.wishList.map(wishRow).join('')}</ul>` : '<p class="asp-empty">No wishes yet. Start a line with ~ in the add bar, or say it to Claude: “I’d like to…”.</p>'}
      ${pre.length ? `<div class="section-row"><span class="section-label">Pre-habits</span><span class="section-count">${pre.length}</span></div>
        <ul class="asp-links">${pre.map((a) => link(a, roundText(a))).join('')}</ul>` : ''}
      ${graduated.length ? `<div class="section-row"><span class="section-label">Became habits</span><span class="section-count">${graduated.length}</span></div>
        <ul class="asp-links">${graduated.map((a) => link(a, '')).join('')}</ul>` : ''}
      ${state.dropped.length ? `<details class="asp-more"><summary>Dropped (${state.dropped.length})</summary>
        <ul class="asp-links">${state.dropped.map((a) => link(a, '')).join('')}</ul></details>` : ''}`;
  }

  // ----- the Tuning screen -----

  function control(s) {
    const id = `t-${s.key.replace(/\W/g, '-')}`;
    if (s.kind === 'bool') return `<label class="switch"><input type="checkbox" id="${id}" data-setting="${esc(s.key)}"${s.value ? ' checked' : ''}><span>${s.value ? 'On' : 'Off'}</span></label>`;
    if (s.kind === 'choice') {
      const label = (c) => (s.key === 'count.unlogged' ? { missed: 'Counted as missed', skipped: 'Left out of the rate' }[c] : ANCHOR_LABELS[c] ?? c);
      return `<select id="${id}" data-setting="${esc(s.key)}">${s.choices.map((c) => `<option value="${esc(c)}"${c === s.value ? ' selected' : ''}>${esc(label(c))}</option>`).join('')}</select>`;
    }
    const share = s.unit === 'share' || s.unit === 'share of words';
    const scale = share ? 100 : 1;
    const unit = share ? '%' : s.unit;
    return `<div class="due-row"><input type="number" id="${id}" data-setting="${esc(s.key)}" data-scale="${scale}" min="${s.min * scale}" max="${s.max * scale}" step="${Math.round(s.step * scale * 100) / 100}" value="${Math.round(s.value * scale * 100) / 100}"><span class="muted">${esc(unit ?? '')}</span></div>`;
  }

  function historyHtml(s) {
    if (!s.history.length) return '';
    const undone = new Set((state.tuning?.history ?? []).map((h) => h.undoes).filter(Boolean));
    const last = s.history.at(-1);
    return `
      <details class="tune-history"><summary>${plural(s.history.length, 'change')}</summary>
        <ol>${s.history.slice().reverse().map((h) => `
          <li><span>${esc(fmtWhen(h.at))} · ${esc(String(h.from))} → ${esc(String(h.to))} · ${esc(SOURCES[h.source] ?? h.source)}${h.auto ? ' (automatically)' : ''}${h.undoes ? ' · undid a change' : ''}</span>
            ${h.reason ? `<span class="muted">${esc(h.reason)}</span>` : ''}
            ${h === last && !h.undoes && !undone.has(h.id) ? `<button type="button" class="link-btn" data-undo-change="${h.id}">Undo</button>` : ''}</li>`).join('')}</ol>
      </details>`;
  }

  function settingHtml(s) {
    const id = `t-${s.key.replace(/\W/g, '-')}`;
    return `
      <div class="tune-row" data-key="${esc(s.key)}">
        <div class="tune-head"><label for="${id}">${esc(s.label)}</label>${control(s)}</div>
        <p class="tune-what">${esc(s.what)}</p>
        <div class="tune-meta"><span>Default: ${esc(s.shownDefault)}</span><span>${esc(TUNE_KINDS[s.tune] ?? '')}</span><span>${esc(APPLIES[s.applies] ?? '')}</span>
          ${s.isDefault ? '' : `<button type="button" class="link-btn" data-reset="${esc(s.key)}">Reset</button>`}</div>
        ${s.proposal ? proposalHtml(s.proposal) : ''}
        ${historyHtml(s)}
      </div>`;
  }

  function tuningHtml() {
    const t = state.tuning;
    if (!t) return '<p class="asp-empty">Loading…</p>';
    const notices = t.notices.map((h) => `
      <div class="asp-proposal notice"><p>Changed automatically: ${esc(h.reason ?? `${h.key} ${h.from} → ${h.to}`)}</p>
        <div class="asp-q-choices"><button type="button" class="btn small" data-undo-change="${h.id}">Undo</button></div></div>`).join('');
    const groups = GROUPS.map(([title, has]) => {
      const list = t.settings.filter((s) => has(s.key));
      return list.length ? `<div class="section-row"><span class="section-label">${esc(title)}</span></div>${list.map(settingHtml).join('')}` : '';
    }).join('');
    const kinds = t.questions.kinds.map((k) => `
      <label class="tune-ask"><input type="checkbox" data-ask="${esc(k.ask)}"${k.stopped ? '' : ' checked'}><span>${esc(k.what)}</span></label>`).join('');
    return `
      <p class="asp-hint">Every number the road from a wish to a habit decides with. Your answers to the questions, and what actually happens, turn into proposed changes here, one step at a time.</p>
      ${notices}
      ${groups}
      <div class="section-row"><span class="section-label">Which questions to ask</span></div>
      <div class="tune-asks">${kinds}</div>
      <div class="habit-actions"><span class="grow"></span><button class="btn danger" type="button" data-reset-all>Reset All to Defaults…</button></div>`;
  }

  function render() {
    renderEntry();
    renderStrip();
    renderPanel();
  }

  // ---------- opening and closing ----------

  function open(id) {
    closeOthers();
    if (state.follow?.where === 'panel') state.follow = null; // it was the panel's
    state.view = { kind: 'prehabit', id };
    state.detail = null;
    render();
    reloadView();
  }

  function openList(tab = 'wishes') {
    closeOthers();
    if (state.follow?.where === 'panel') state.follow = null; // it was the pre-habit's
    state.view = { kind: 'list', tab };
    render();
    reloadView();
  }

  function close() {
    if (!state.view) return;
    if (state.follow?.where === 'panel') state.follow = null; // it closes with the panel
    state.view = null;
    state.detail = null;
    if (drawer.contains(document.activeElement)) document.activeElement.blur();
    render();
  }

  // Leaves a form for what it was opened from.
  function back() {
    if (!state.view?.form) return close();
    delete state.view.form;
    body.innerHTML = '';
    renderPanel();
  }

  function showForm(form) {
    state.view.form = form;
    body.innerHTML = '';
    renderPanel();
  }

  // Esc: what is on top first: a form, then the follow-up in the panel, then the
  // panel, then the follow-up under the strip (unless another panel covers it).
  // Says whether it did anything.
  function escape() {
    if (state.view?.form) {
      back();
      return true;
    }
    if (state.follow?.where === 'panel' && panelShows(state.follow.id)) {
      state.follow = null;
      renderPanel();
      return true;
    }
    if (state.view) {
      close();
      return true;
    }
    if (state.follow && !document.querySelector('.drawer.open')) {
      state.follow = null;
      renderStrip();
      return true;
    }
    return false;
  }

  // ---------- events ----------

  // A question card: its buttons, Esc ("Not now"), and a swipe on a touch screen.
  function onQuestionClick(e) {
    const card = e.target.closest('[data-question]');
    const choice = e.target.closest('[data-choice]');
    if (!card || !choice) return false;
    card.classList.add('leaving');
    answer(card.dataset.question, choice.dataset.choice);
    return true;
  }
  for (const el of [strip, drawer]) {
    el.addEventListener('keydown', (e) => {
      const card = e.target.closest?.('[data-question]');
      if (card && e.key === 'Escape') {
        e.stopPropagation();
        card.classList.add('leaving');
        answer(card.dataset.question, 'notnow');
      }
    });
    let swipe = null;
    el.addEventListener('pointerdown', (e) => {
      const card = e.target.closest('[data-question]');
      if (card && e.pointerType !== 'mouse') swipe = { card, x: e.clientX, y: e.clientY };
    });
    el.addEventListener('pointermove', (e) => {
      if (!swipe) return;
      const dx = e.clientX - swipe.x;
      if (Math.abs(e.clientY - swipe.y) > Math.abs(dx)) return;
      swipe.card.style.transform = `translateX(${dx}px)`;
      swipe.card.style.opacity = String(Math.max(0.2, 1 - Math.abs(dx) / 240));
    });
    const end = (e) => {
      if (!swipe) return;
      const { card, x } = swipe;
      swipe = null;
      if (Math.abs(e.clientX - x) > 90) {
        card.classList.add('leaving');
        answer(card.dataset.question, 'notnow');
      } else {
        card.style.transform = '';
        card.style.opacity = '';
      }
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    // A render put off while a field had focus happens once it is left.
    el.addEventListener('focusout', () => setTimeout(() => {
      if (state.pending && !el.contains(document.activeElement)) render();
    }, 0));
  }

  strip.addEventListener('click', (e) => {
    if (onQuestionClick(e) || onFollowClick(e)) return;
    const row = e.target.closest('[data-asp]');
    if (!row) return;
    const id = Number(row.dataset.asp);
    const button = e.target.closest('[data-log]');
    if (button) return log(id, button.dataset.log, button.dataset.day);
    open(id);
  });
  strip.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.closest('.trial-follow')) saveFollow();
  });
  strip.addEventListener('keydown', (e) => {
    const card = e.target.closest('.prehabit');
    if (card && e.target === card && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      open(Number(card.dataset.asp));
    }
  });

  entry.addEventListener('click', () => openList());

  async function confirmDelete(a) {
    if (!a || !confirm(`Delete “${a.title}” and its whole history: every time it was said, its rounds and attempts? This can’t be undone.${a.stage === 'habit' ? ' The habit it became stays.' : ''}`)) return;
    try {
      take(await api('DELETE', `/api/aspirations/${a.id}?rev=${a.rev}`));
      if (state.view?.kind === 'prehabit' && state.view.id === a.id) close();
      else reloadView();
      toast(`Deleted “${a.title}”`);
    } catch (err) {
      toast(err.message, { ms: 7000 });
      refresh();
    }
  }

  async function drop(a) {
    if (!a) return;
    if (a.stage === 'prehabit' && !confirm(`Drop the pre-habit “${a.title}”? Its rounds are kept, and saying it again brings it back as a wish.`)) return;
    try {
      await send('POST', `/api/aspirations/${a.id}/drop`, {});
      toast(`Dropped “${a.title}”. Saying it again brings it back.`, { ms: 6000 });
    } catch {
      // said already
    }
  }

  drawer.addEventListener('click', async (e) => {
    if (e.target.closest('#a-close')) return close();
    if (onQuestionClick(e) || onFollowClick(e)) return;
    const v = state.view;
    if (!v) return;
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      v.tab = tab.dataset.tab;
      delete v.form;
      return renderPanel();
    }
    if (e.target.closest('[data-back]')) return back();
    const day = e.target.closest('.weekday-seg [data-day]');
    if (day) {
      const on = !day.classList.contains('on');
      day.classList.toggle('on', on);
      day.setAttribute('aria-pressed', String(on));
      return;
    }
    const openAsp = e.target.closest('[data-open-asp]');
    if (openAsp) return open(Number(openAsp.dataset.openAsp));
    const proposal = e.target.closest('[data-proposal]');
    if (proposal && e.target.closest('[data-decision]')) {
      const decision = e.target.closest('[data-decision]').dataset.decision;
      return tune('/api/aspirations/tuning/proposals', { proposal: proposal.dataset.proposal, decision });
    }
    const undoChange = e.target.closest('[data-undo-change]');
    if (undoChange) return tune('/api/aspirations/tuning/undo', { change: Number(undoChange.dataset.undoChange) });
    const reset = e.target.closest('[data-reset]');
    if (reset) return tune('/api/aspirations/tuning/reset', { key: reset.dataset.reset });
    if (e.target.closest('[data-reset-all]')) {
      if (confirm('Put every setting back to its default? The history of changes is kept, and each reset can be undone.')) tune('/api/aspirations/tuning/reset', {});
      return;
    }
    if (e.target.closest('[data-faded]')) {
      state.showFaded = !state.showFaded;
      return reloadView();
    }

    // A wish in the list.
    const wishRowEl = e.target.closest('[data-wish]');
    if (wishRowEl) {
      const w = state.wishList.find((x) => x.id === Number(wishRowEl.dataset.wish));
      if (e.target.closest('[data-promote]')) return showForm({ kind: 'promote', id: w.id });
      if (e.target.closest('[data-drop]')) return drop(w);
      if (e.target.closest('[data-delete]')) return confirmDelete(w);
      return;
    }

    // The open aspiration.
    const a = state.detail;
    if (v.kind !== 'prehabit' || !a) return;
    const button = e.target.closest('[data-log]');
    if (button) return log(a.id, button.dataset.log, button.dataset.day, 'panel');
    const revise = e.target.closest('[data-revise]');
    if (revise) return showForm({ kind: 'revise', id: a.id, suggested: revise.dataset.revise === 'suggested' || !!a.rounds.find((r) => r.n === a.round?.n)?.suggestion });
    if (e.target.closest('[data-graduate]')) return showForm({ kind: 'graduate', id: a.id });
    if (e.target.closest('[data-promote]')) return showForm({ kind: 'promote', id: a.id });
    if (e.target.closest('[data-drop]')) return drop(a);
    if (e.target.closest('[data-delete]')) return confirmDelete(a);
    if (e.target.closest('[data-open-habit]')) return openHabit(a.habitId);
    if (e.target.closest('[data-revive]')) {
      try {
        await send('POST', '/api/aspirations', { id: a.id, text: a.title });
        toast(`“${a.title}” is a wish again.`);
      } catch {
        // said already
      }
    }
  });

  // The plan form's parts that depend on how often it asks.
  drawer.addEventListener('change', (e) => {
    const how = e.target.closest('#pf-how');
    if (how) {
      const form = how.form;
      for (const el of form.querySelectorAll('.pf-days')) el.hidden = how.value !== 'days';
      for (const el of form.querySelectorAll('.pf-weekly')) el.hidden = how.value !== 'weekly';
      const length = form.querySelector('#pf-length');
      const weekly = how.value === 'weekly';
      const unit = form.querySelector('.pf-unit');
      if (weekly && unit.textContent === 'days') length.value = Math.max(1, Math.round(Number(length.value) / 7));
      if (!weekly && unit.textContent === 'weeks') length.value = Number(length.value) * 7;
      unit.textContent = weekly ? 'weeks' : 'days';
      return;
    }
    const setting = e.target.closest('[data-setting]');
    if (setting) {
      const s = state.tuning.settings.find((x) => x.key === setting.dataset.setting);
      const value = s.kind === 'bool' ? setting.checked : s.kind === 'choice' ? setting.value : Number(setting.value) / Number(setting.dataset.scale);
      setting.blur();
      return tune('/api/aspirations/tuning/settings', { key: s.key, value: s.kind === 'number' ? Math.round(value * 1e4) / 1e4 : value });
    }
    const ask = e.target.closest('[data-ask]');
    if (ask) return tune('/api/aspirations/feedback/asks', { ask: ask.dataset.ask, asking: ask.checked });
  });

  // The title and note save when left.
  drawer.addEventListener('focusout', (e) => {
    const a = state.detail;
    if (!a || state.view?.kind !== 'prehabit') return;
    const field = e.target.id === 'a-title' ? 'title' : e.target.id === 'a-note' ? 'note' : null;
    if (!field) return;
    const value = e.target.value.trim();
    if (field === 'title' && !value) return renderPanel();
    if (value === (a[field] ?? '')) return;
    api('PATCH', `/api/aspirations/${a.id}`, { [field]: value || null, rev: a.rev })
      .then(() => refresh())
      .catch((err) => {
        toast(err.status === 409 ? 'This was changed somewhere else. Showing the latest version.' : err.message, { ms: 7000 });
        refresh();
      });
  });
  drawer.addEventListener('keydown', (e) => {
    if (e.target.id === 'a-title' && e.key === 'Enter') {
      e.preventDefault();
      e.target.blur();
    }
  });

  drawer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.closest('.trial-follow')) return saveFollow();
    if (form.id === 'a-wish-form') {
      const input = form.querySelector('#a-wish');
      const text = input.value.trim();
      if (!text) return;
      try {
        const done = await send('POST', '/api/aspirations', { text });
        input.value = '';
        toast(done.message, { ms: 8000 });
      } catch {
        // said already
      }
      return;
    }
    if (form.id === 'plan-form') {
      const values = Object.fromEntries(new FormData(form));
      values.days = [...form.querySelectorAll('.weekday-seg [data-day].on')].map((b) => b.dataset.day);
      const plan = planFromForm(values);
      const id = Number(form.dataset.id);
      const kind = form.dataset.kind;
      try {
        if (kind === 'promote') {
          await send('POST', `/api/aspirations/${id}/promote`, { plan }, { quiet: true });
          toast('A pre-habit now: round 1 starts today.');
          state.view = { kind: 'prehabit', id };
          body.innerHTML = '';
          state.detail = null;
          render();
          reloadView();
        } else {
          await send('POST', `/api/aspirations/${id}/revise`, { plan, why: values.why || undefined }, { quiet: true });
          toast('Revised: a new round starts today.');
          back();
        }
      } catch (err) {
        toast(err.message, { ms: 9000 }); // the form stays as it was, to fix
      }
      return;
    }
    if (form.id === 'graduate-form') {
      const a = state.detail;
      const r = a.rounds.find((x) => x.n === a.round.n);
      const unmet = r.check.requirements.filter((x) => !x.met);
      if (unmet.length && !confirm(`“${a.title}” hasn’t met its bar:\n\n${unmet.map((x) => `• ${x.text}`).join('\n')}\n\nMake it a habit anyway?`)) return;
      const values = Object.fromEntries(new FormData(form));
      const suggested = r.suggestedHabit.schedule;
      const schedule = suggested.slots
        ? { ...suggested, slots: suggested.slots.map((slot, i) => ({ ...slot, name: (values[`slot-name-${i}`] ?? slot.name).trim() || slot.name, remind: values[`slot-remind-${i}`] || null })) }
        : suggested;
      const habit = { name: values.name.trim(), color: values.color, schedule, ...(values.icon.trim() ? { icon: values.icon.trim() } : {}) };
      try {
        const done = await send('POST', `/api/aspirations/${a.id}/graduate`, { habit, force: unmet.length > 0 }, { quiet: true });
        toast(`“${done.habit.name}” is a habit now.`, { ms: 6000, onClick: () => openHabit(done.habit.id) });
        delete state.view.form;
        body.innerHTML = '';
        renderPanel();
      } catch (err) {
        toast(err.message, { ms: 9000 });
      }
    }
  });

  // What saying a wish would do, as it is typed in the Aspirations panel.
  let previewSeq = 0;
  drawer.addEventListener('input', async (e) => {
    if (e.target.id !== 'a-wish') return;
    const mine = ++previewSeq;
    const hint = drawer.querySelector('#a-wish-hint');
    const text = e.target.value.trim();
    if (!text) return;
    try {
      const p = await api('POST', '/api/aspirations/preview', { text });
      if (mine === previewSeq && hint) hint.textContent = p.line ?? 'Say what you’d like to do.';
    } catch {
      // best-effort
    }
  });

  // ---------- the add bar ----------

  // What a ~ line in the add bar would do, said under it as it is typed.
  async function previewLine(line) {
    try {
      const p = await api('POST', '/api/aspirations/preview', { quick: line });
      return p.line ?? 'A wish. Say what you’d like to do.';
    } catch (e) {
      return e.status === 404 ? 'Wishes need a newer Todos app on the Mac whose list this is.' : null;
    }
  }

  // Says a ~ line from the add bar. Returns the sentence to show.
  async function sayLine(line) {
    const done = await send('POST', '/api/aspirations', { quick: line }, { quiet: true }).catch((e) => {
      throw e.status === 404 ? new Error('Wishes need a newer Todos app on the Mac whose list this is.') : e;
    });
    return done.message;
  }

  return {
    refresh, open, openList, close, escape, isOpen: () => !!state.view, isWishLine, previewLine, sayLine,
  };
}
