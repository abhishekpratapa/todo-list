// The second Mac as a device of its own (docs/SYNC.md, section 20): its todosd
// keeps its own log, works offline, and syncs with the hub through the Node sync
// client. This is what todosd and API v1's /sync routes drive on such a Mac:
//
//   - setup(address, token): the first time, this Mac's own list is set aside
//     (copied to backups/<time>-own-list/) and its history starts again as a
//     device; the hub's list arrives with the first sync. Its own open tasks are
//     offered, once, to be added to the hub's list as new tasks, as "Use Another
//     Mac's List" offered before. Its old numbers aren't kept: it was a different list.
//   - fromHost(address, token): the same, for a Mac that was using another Mac's
//     list ("Use Another Mac's List"), which already made that offer.
//   - status, sync, repair, off: as on the Go service.
//
// A Mac that keeps a list other devices sync with (a hub) is never turned into a
// device. Node built-ins only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTodo, load, updateTodo } from './store.js';
import { DATA_DIR } from './paths.js';
import { becomeDevice, current, device, holding, standing, summary } from './history.js';
import { SyncClientError, createSyncClient, deviceToken } from './sync-client.js';
import { copyable, fieldsOf, keyFor } from './host-copy.js';
import { RequestError } from './http.js';

const macName = () => os.hostname().split('.')[0].replace(/-/g, ' ') || 'Mac';

// A sync client's refusal as the API answers it, as the Go service does: the hub
// unreachable is 502, a token it refuses 403 (not 401, which the command would
// take for its own token being refused).
function asRequestError(e) {
  if (!(e instanceof SyncClientError)) return e;
  const status = e.code === 'unreachable' ? 502 : e.code === 'token_refused' ? 403 : 400;
  return new RequestError(status, e.code, e.message);
}

//   userData  the settings folder, where the offer to copy is kept until answered
//   onSync    (status) => after each sync
//   request, headers  for the tests: how the hub is reached, and what `tailscale serve` adds
export function createDeviceSync({ userData, onSync = () => {}, request, headers } = {}) {
  const offerFile = path.join(userData, 'sync-offer.json');
  let client = null;
  let running = false;

  const isDevice = () => {
    try {
      return device().role === 'device';
    } catch {
      return false; // the history can't be read right now; todosd says why elsewhere
    }
  };
  const make = () => createSyncClient({
    dataDir: DATA_DIR,
    here: 'this Mac',
    standing: () => {
      const { conflicts, deletedWhileEdited } = standing();
      return { conflicts, deletedWhileEdited };
    },
    hold: holding,
    onSync,
    ...(request ? { request } : {}),
    ...(headers ? { headers } : {}),
  });
  if (isDevice()) client = make();

  const readOffer = () => {
    try {
      return JSON.parse(fs.readFileSync(offerFile, 'utf8'));
    } catch {
      return null;
    }
  };

  // Becomes a device of the hub at `address`. `offer` keeps this Mac's own open
  // tasks to offer to copy.
  async function join(address, token, { offer }) {
    if (!isDevice()) {
      const me = device();
      const others = Object.keys(summary().logs).filter((id) => id !== me.id && id !== `${me.id}-files`);
      if (others.length) {
        throw new RequestError(409, 'is_hub', `This Mac keeps the list that ${others.length === 1 ? 'another device syncs' : `${others.length} other devices sync`} with, so it can't sync with another Mac itself.`);
      }
    }
    let got;
    try {
      got = await deviceToken({ address, token, name: macName(), ...(request ? { request } : {}), ...(headers ? { headers } : {}) });
    } catch (e) {
      throw asRequestError(e);
    }
    // A device follows one hub. Its history is that hub's list, so it can't take
    // up another's without mixing two lists: that needs a fresh folder.
    const following = isDevice() ? current().meta.hub : null;
    if (following && got.hub && following !== got.hub) {
      throw new RequestError(409, 'other_hub', 'This Mac already syncs with another Mac\'s list. To sync with this one instead, start Todos here with a fresh data folder.');
    }
    let offered = 0;
    if (!isDevice()) {
      const own = offer ? copyable(load().todos) : [];
      if (own.length) {
        fs.mkdirSync(userData, { recursive: true });
        fs.writeFileSync(offerFile, `${JSON.stringify({ hub: address, tasks: own })}\n`, { mode: 0o600 });
      }
      offered = own.length;
      becomeDevice({ name: macName() });
    }
    client ??= make();
    client.setup(address, got.token);
    const status = await client.sync();
    if (running) client.start();
    return { ...status, offer: offered };
  }

  return {
    get on() {
      return !!client?.on;
    },
    isDevice,
    status: () => (client ?? make()).status(),

    async sync() {
      if (!client) throw new RequestError(400, 'not_set_up', 'Sync isn\'t set up: todos sync setup <address>.');
      return client.sync();
    },

    // After a task is added here: a moment for the hub to number it, unless the
    // hub is already known to be out of reach.
    async numberSoon(ms) {
      if (!client?.on) return;
      const { state } = client.status();
      if (state !== 'ok' && state !== 'syncing') return;
      let timer;
      await Promise.race([client.sync(), new Promise((r) => { timer = setTimeout(r, ms); })]);
      clearTimeout(timer);
    },

    setup: (address, token) => join(address, token, { offer: true }),
    fromHost: (address, token) => join(address, token, { offer: false }),

    async repair(options) {
      if (!client) throw new RequestError(400, 'not_set_up', 'Sync isn\'t set up: todos sync setup <address>.');
      try {
        return await client.repair(options);
      } catch (e) {
        throw asRequestError(e);
      }
    },
    off() {
      if (!client) throw new RequestError(400, 'not_set_up', 'Sync isn\'t set up.');
      return client.off();
    },

    // This Mac's own list changed: sync soon if there is something to send.
    changed() {
      if (client?.on && client.status().toSend > 0) client.poke();
    },

    // The offer to copy this Mac's own open tasks to the hub's list: how many.
    offer: () => readOffer()?.tasks.length ?? 0,
    // The same, once: the app asks after setting up, and asks no more after that.
    // The tasks are kept until they are copied, or sync is set up again.
    offerOnce() {
      const offer = readOffer();
      if (!offer || offer.made) return 0;
      fs.writeFileSync(offerFile, `${JSON.stringify({ ...offer, made: true })}\n`, { mode: 0o600 });
      return offer.tasks.length;
    },
    // Copies them, as new tasks on this device, numbered by the hub at the next
    // sync. Each with a key of its own, so copying again adds nothing twice.
    copyOwn() {
      const offer = readOffer();
      const result = { copied: 0, failed: [], total: offer?.tasks.length ?? 0 };
      for (const todo of offer?.tasks ?? []) {
        try {
          const made = createTodo(fieldsOf(todo, Date.now()), 'me', { key: keyFor(todo), via: 'this Mac’s own list' });
          const ticked = todo.subtasks.map((s, i) => (s.done ? made.subtasks[i]?.id : null)).filter((id) => id !== null && id !== undefined);
          if (ticked.length) updateTodo(made.id, { check_subtasks: ticked }, 'me', {});
          result.copied += 1;
        } catch (e) {
          result.failed.push({ title: todo.title, reason: e.message });
        }
      }
      fs.rmSync(offerFile, { force: true });
      client?.poke();
      return result;
    },
    decline: () => fs.rmSync(offerFile, { force: true }),

    start() {
      running = true;
      client?.start();
    },
    stop() {
      running = false;
      client?.stop();
    },
  };
}
