// Using another Mac's list ("Use Another Mac's List…"), as todosd runs it: the
// connection to that Mac (host.js), its token, and a copy of its list, fetched
// again whenever it says it changed, for the menu bar, the badge and the notices.
// The server passes the window's and the socket's requests on to it meanwhile.
//
// Until phase 3 this lived in the app. Phase 8 replaces it with the second Mac as
// a device of its own (docs/SYNC.md, section 20). Node built-ins only.

import fs from 'node:fs';
import path from 'node:path';
import { HostError, createHost, hostAddress, hostName } from './host.js';
import { copyTasks, copyable } from './host-copy.js';

const zoneHere = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const emptyCopy = () => ({ todos: [], habits: { habits: [], zone: zoneHere() }, aspirations: [], fetched: false, reached: false });

//   dir           the settings folder, where host-access-token is kept
//   settings      todosd's settings: host, hostOffered, hostReminded
//   remote        this Mac's remote access, to refuse its own token
//   ownTodos()    this Mac's own tasks, for the offer to copy them
//   onSwitch(conn)  called when the list in use changes (conn is null for this Mac's own)
//   onChange(why)   called when the copy or the connection's state changed: 'list' or 'state'
export function createHostList({ dir, settings, save, remote, ownTodos, onSwitch = () => {}, onChange = () => {} }) {
  const tokenFile = path.join(dir, 'host-access-token');
  let conn = null;
  let copy = emptyCopy();
  let unfollow = null;

  const readToken = () => {
    try {
      return fs.readFileSync(tokenFile, 'utf8').trim() || null;
    } catch {
      return null;
    }
  };
  const writeToken = (token) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    fs.chmodSync(tokenFile, 0o600); // writeFileSync's mode only applies when it creates the file
  };

  async function refresh() {
    const c = conn;
    if (!c) return;
    try {
      const [list, habits, aspirations] = await Promise.all([c.request('GET', '/api/todos'), c.request('GET', '/api/v1/habits'), c.request('GET', '/api/v1/aspirations')]);
      if (c !== conn) return; // switched lists meanwhile
      if (list.status === 200) copy.todos = list.body.todos;
      if (habits.status === 200) copy.habits = { habits: habits.body.habits, zone: habits.body.zone };
      copy.aspirations = aspirations.status === 200 ? aspirations.body.aspirations : []; // none on a Mac older than revision 9
      copy.reached = list.status === 200;
      copy.fetched ||= copy.reached;
    } catch {
      if (c === conn) copy.reached = false;
    }
    onChange('list');
  }

  // Fetches the list again whenever the other Mac says it changed.
  function follow() {
    unfollow?.();
    unfollow = null;
    if (!conn) return;
    let soon = null;
    unfollow = conn.follow(() => {
      clearTimeout(soon);
      soon = setTimeout(refresh, 150);
    });
  }

  const watch = (c) => c.onState(() => onChange('state'));

  // Uses the list behind `next` ({ url, token, conn }), or this Mac's own (null).
  async function use(next) {
    unfollow?.();
    unfollow = null;
    const before = conn;
    if (next) {
      writeToken(next.token);
      settings.host = { url: next.url.origin, name: hostName(next.url) };
      conn = next.conn;
      watch(conn);
    } else {
      fs.rmSync(tokenFile, { force: true });
      settings.host = null;
      conn = null;
    }
    save();
    before?.close(); // ends what was passed on to it, so the window and the todos command reconnect
    copy = emptyCopy();
    onSwitch(conn);
    if (conn) {
      await refresh();
      // Reminders that came due on that list before now were for wherever it lived.
      settings.hostReminded = copy.todos.filter((t) => t.remindAt && Date.parse(t.remindAt) <= Date.now()).map((t) => `${t.id}@${t.remindAt}`).slice(-200);
      save();
      follow();
    }
    onChange('state');
    if (process.env.TODOS_DEBUG) console.log(`list: ${conn ? `on ${conn.name}` : 'this Mac’s own'}`);
  }

  return {
    get conn() {
      return conn;
    },
    get copy() {
      return copy;
    },
    refresh,
    // The token for the other Mac, while its list is in use: todosd trades it for a
    // device token of this Mac's own when it becomes a device of that Mac.
    token: () => (conn ? readToken() : null),

    // Picks up where the last run left off. Without its token, back to this Mac's own list.
    start() {
      const token = settings.host ? readToken() : null;
      try {
        if (token) {
          conn = createHost({ url: hostAddress(settings.host.url), token });
          watch(conn);
        }
      } catch {
        conn = null;
      }
      if (settings.host && !conn) {
        settings.host = null;
        save();
      }
      if (conn) {
        refresh();
        follow();
      }
      return conn;
    },

    // Tries an address and a token. Resolves to { error } to show, or to null once
    // this Mac uses that list.
    async connect(address, token) {
      let url;
      try {
        url = hostAddress(address);
      } catch (e) {
        return { error: e.message };
      }
      const key = String(token || '').trim();
      if (!key) return { error: 'Paste the access token from the other Mac.' };
      if (remote.enabled && key === remote.token) return { error: 'That is this Mac’s own access token. Use the other Mac’s.' };
      const next = createHost({ url, token: key });
      try {
        await next.check();
      } catch (e) {
        next.close();
        return { error: e instanceof HostError ? e.message : `Couldn’t connect: ${e.message}` };
      }
      await use({ url, token: key, conn: next });
      return null;
    },
    disconnect: () => use(null),

    // The first time this Mac uses another Mac's list, it offers to copy its own open
    // tasks there. Returns how many there are to offer: 0 once it has been offered.
    offer() {
      if (!conn || settings.hostOffered.includes(settings.host.url)) return 0;
      settings.hostOffered = [...settings.hostOffered, settings.host.url];
      save();
      try {
        return copyable(ownTodos()).length;
      } catch {
        return 0;
      }
    },
    // Copies them. Resolves to { copied, failed, total }.
    async copyOwn() {
      if (!conn) return { copied: 0, failed: [], total: 0 };
      const mine = copyable(ownTodos());
      const done = await copyTasks(conn, mine);
      await refresh();
      return { ...done, total: mine.length };
    },

    state: () => (conn ? { name: conn.name, url: settings.host?.url, state: conn.state, todos: copy.todos.length, reached: copy.reached, fetched: copy.fetched } : null),

    stop() {
      unfollow?.();
      conn?.close();
    },
  };
}
