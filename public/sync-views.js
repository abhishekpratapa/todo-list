// What sync brings to the dashboard (docs/SYNC.md §6), as the CLI and the iPhone
// show it too:
// - a task's conflict copies: when two devices changed its title or notes from the
//   same earlier value, the later one won and the other was kept. They are shown in
//   the task's panel, "Kept from another device", to use, drop, or keep the current
//   value and drop them all;
// - Recently deleted: deleted tasks, newest first, each to restore with its number
//   and whatever was done to it elsewhere after it was deleted.

const FIELD = { title: 'Title', notes: 'Notes' };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function createSyncViews({ api, toast, esc, ago, changed }) {
  let shown = null; // which task's copies are on screen, and as of which revision

  // The mark on a card.
  const chip = (t) => (t.copies ? `<span class="chip copies" title="Kept from another device: open the task to choose">⚠ ${plural(t.copies, 'copy', 'copies')}</span>` : '');

  function copiesHtml(t, conflicts) {
    const fields = [...new Set(conflicts.map((c) => c.field))];
    return `<div class="section-label">Kept from another device</div>` + fields.map((f) => `
      <div class="copies-field">
        <div class="copies-head">${FIELD[f] ?? esc(f)}: two devices changed it at once. The later change is in use; ${conflicts.filter((c) => c.field === f).length === 1 ? 'the other is' : 'the others are'} kept here.
          <button class="link-btn" type="button" data-copy-current="${esc(f)}">Keep current</button></div>
        <ul class="copies-list">${conflicts.filter((c) => c.field === f).map((c) => `
          <li>
            <div class="copy-value">${esc(c.value ?? '') || '<i>empty</i>'}</div>
            <div class="copy-meta">${esc(c.from || 'another device')}${c.at ? ` · ${ago(c.at)}` : ''}
              <button class="btn" type="button" data-copy-use="${c.id}">Use this</button>
              <button class="link-btn" type="button" data-copy-drop="${c.id}">Drop</button></div>
          </li>`).join('')}</ul>
      </div>`).join('');
  }

  // Fills `el` with the open task's copies, asking for them only when the task changed.
  async function renderCopies(t, el) {
    if (!t?.copies) {
      shown = null;
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const key = `${t.id}:${t.rev}:${t.copies}`;
    if (shown === key) return;
    shown = key;
    try {
      const { conflicts } = await api('GET', `/api/todos/${t.id}/conflicts`);
      if (shown !== key) return; // another task or revision since
      el.innerHTML = copiesHtml(t, conflicts);
      el.hidden = !conflicts.length;
    } catch (e) {
      shown = null;
      toast(e.message);
    }
  }

  // A click in the copies box of task `id`.
  async function copiesClicked(id, target) {
    const d = target?.dataset ?? {};
    const body = d.copyUse ? { copy: Number(d.copyUse), keep: true }
      : d.copyDrop ? { copy: Number(d.copyDrop), drop: true }
        : d.copyCurrent ? { field: d.copyCurrent, keep: 'current' } : null;
    if (!body) return;
    try {
      await api('POST', `/api/todos/${id}/conflicts`, body);
      shown = null;
      await changed();
    } catch (e) {
      toast(e.message);
    }
  }

  // Recently deleted, in `el`.
  async function renderDeleted(el) {
    try {
      const { deleted } = await api('GET', '/api/todos/deleted');
      el.innerHTML = `<div class="section-row"><div class="section-label">Recently deleted</div><button class="link-btn" type="button" data-deleted-close>Close</button></div>` + (deleted.length
        ? `<ul class="deleted-list">${deleted.map((d) => `
            <li><span class="deleted-id">#${d.id < 0 ? `~${-d.id}` : d.id}</span> <span class="deleted-title">${esc(d.title)}</span>
              <span class="deleted-meta">deleted ${ago(d.deletedAt)}${d.via ? ` · ${esc(d.via)}` : ''}${d.edits ? ` · ${plural(d.edits, 'change', 'changes')} made elsewhere after` : ''}</span>
              <button class="btn" type="button" data-restore="${d.id}">Restore</button></li>`).join('')}</ul>`
        : '<p class="placeholder">Nothing has been deleted.</p>');
      el.hidden = false;
    } catch (e) {
      toast(e.message);
    }
  }

  async function deletedClicked(el, target) {
    const d = target?.dataset ?? {};
    if ('deletedClose' in d) {
      el.hidden = true;
      return;
    }
    if (!d.restore) return;
    try {
      const todo = await api('POST', `/api/todos/${d.restore}/restore`);
      toast(`Restored #${todo.id} ${todo.title}`);
      await changed();
      await renderDeleted(el);
    } catch (e) {
      toast(e.message);
    }
  }

  return { chip, renderCopies, copiesClicked, renderDeleted, deletedClicked };
}
