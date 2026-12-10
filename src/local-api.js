// The routes by which the Todos app drives todosd, under /api/v1/local/ on the
// local socket and nowhere else (docs/SYNC.md, section 19). They are not part of
// API v1's promise to other clients, and may change with the app.
//
//   GET    /api/v1/local/app                 the server's address, the app's cookie, the switches, remote access, another Mac's list
//   GET    /api/v1/local/events              live: state, change, notice and ask
//   GET    /api/v1/local/glance              what the menu bar item and the badge show
//   GET    /api/v1/local/notices             notices not yet shown
//   POST   /api/v1/local/notices/{id}/shown  the app showed one (or chose not to)
//   POST   /api/v1/local/asks/{id}           the app's answer to a question todosd asked it
//   PATCH  /api/v1/local/settings            the notification switches
//   PATCH  /api/v1/local/remote              { enabled } or { ownerOnly }
//   GET    /api/v1/local/remote/token        the access token, for Copy, Show and Pair iPhone
//   POST   /api/v1/local/remote/token        a new one
//   GET    /api/v1/local/remote/serve        what Set Up Tailscale Serve would do, to ask about first
//   POST   /api/v1/local/remote/serve        do it
//   DELETE /api/v1/local/remote/serve        remove the mapping
//   POST   /api/v1/local/host                { address, token }: sync with another Mac, as a device of
//                                            its own (device-sync.js); with a Mac whose Todos can't
//                                            sync yet, use its list as before (host-list.js)
//   DELETE /api/v1/local/host                stop: syncing (the list stays), or using the other Mac's list
//   POST   /api/v1/local/host/offer          how many of this Mac's tasks to offer to copy there (once)
//   POST   /api/v1/local/host/copy           copy them
//   GET    /api/v1/local/devices             the devices that sync with this Mac, and the hub's status line
//   POST   /api/v1/local/devices             a token for a new device, shown once ("Add a Device…")
//   DELETE /api/v1/local/devices/{key}       revoke one, at once
//
// Whoever can open the socket is the owner, who can read the token file anyway, so
// these need no more than the socket does.

import crypto from 'node:crypto';
import { RequestError, json, readJson } from './http.js';
import { SWITCHES } from './service-settings.js';

const ASK_MS = 10 * 60_000; // a folder picker left open longer than this counts as cancelled

export function createLocalApi(service) {
  const streams = new Set();
  const asks = new Map(); // id -> resolve

  function send(event, data) {
    for (const res of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  const heartbeat = setInterval(() => {
    for (const res of streams) res.write(': ping\n\n');
  }, 25_000);
  heartbeat.unref();

  // Asks the app something only it can answer (a folder, from a dialog). Resolves
  // to its answer, or to null if it doesn't answer in time. Rejects when no app is
  // listening, since there is nobody to ask.
  function ask(kind, data) {
    if (!streams.size) return Promise.reject(new RequestError(503, 'no_app', 'Open the Todos app to choose a folder.'));
    const id = crypto.randomBytes(6).toString('hex');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        asks.delete(id);
        resolve(null);
      }, ASK_MS);
      asks.set(id, (answer) => {
        clearTimeout(timer);
        asks.delete(id);
        resolve(answer);
      });
      send('ask', { id, kind, ...data });
    });
  }

  const body = async (req, ctx) => (Number(req.headers['content-length']) > 0 ? readJson(req, ctx.bodyLimit) : {});
  const notFound = (res) => json(res, 404, { error: { code: 'not_found', message: 'No such endpoint.' } });

  async function route(req, res, ctx, url) {
    const p = url.pathname.slice('/api/v1/local'.length);
    const m = req.method;

    if (p === '/app' && m === 'GET') return json(res, 200, service.appState());

    if (p === '/events' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ pid: process.pid })}\n\n`);
      streams.add(res);
      // What is waiting to be shown, from before the app was there to show it.
      for (const n of service.notices.pending()) res.write(`event: notice\ndata: ${JSON.stringify(n)}\n\n`);
      req.on('close', () => {
        streams.delete(res);
        service.appGone?.(streams.size);
      });
      service.appHere?.();
      return;
    }

    if (p === '/glance' && m === 'GET') return json(res, 200, service.glance());

    if (p === '/notices' && m === 'GET') return json(res, 200, { notices: service.notices.pending() });
    const shown = p.match(/^\/notices\/([\w-]+)\/shown$/);
    if (shown && m === 'POST') return json(res, 200, { shown: service.notices.shown(shown[1]) });

    const answered = p.match(/^\/asks\/([\w-]+)$/);
    if (answered && m === 'POST') {
      const resolve = asks.get(answered[1]);
      if (!resolve) return notFound(res);
      resolve((await body(req, ctx)).answer ?? null);
      return json(res, 200, { ok: true });
    }

    if (p === '/settings' && m === 'PATCH') {
      const input = await body(req, ctx);
      const turnedOn = [];
      for (const key of SWITCHES) {
        if (!(key in input)) continue;
        if (input[key] && !service.settings[key]) turnedOn.push(key);
        service.settings[key] = !!input[key];
      }
      service.save();
      service.changed();
      // What is due right now, without waiting for the next look.
      if (turnedOn.length) service.check();
      return json(res, 200, service.appState());
    }

    if (p === '/remote' && m === 'PATCH') {
      const input = await body(req, ctx);
      if ('enabled' in input) await service.access.setEnabled(!!input.enabled, { allowed: !service.hostList.conn });
      if ('ownerOnly' in input) service.access.setOwnerOnly(!!input.ownerOnly);
      return json(res, 200, service.appState());
    }
    if (p === '/remote/token') {
      if (m === 'GET') return json(res, 200, { token: service.remote.token });
      if (m === 'POST') return json(res, 200, { token: service.access.rotate() });
    }
    if (p === '/remote/serve') {
      if (m === 'GET') return json(res, 200, await service.access.servePlan());
      if (m === 'POST') return json(res, 200, await service.access.setUpServe());
      if (m === 'DELETE') return json(res, 200, await service.access.removeServe());
    }

    if (p === '/host') {
      if (m === 'POST') {
        const { address, token } = await body(req, ctx);
        if (service.deviceSync) {
          try {
            await service.deviceSync.setup(String(address ?? ''), String(token ?? ''));
            service.changed();
            return json(res, 200, service.appState());
          } catch (e) {
            // A Mac whose Todos is too old to sync: its list is used as before.
            if (e.code !== 'hub_too_old') return json(res, 400, { error: { code: e.code || 'not_connected', message: e.message } });
          }
        }
        const refused = await service.hostList.connect(address, token);
        return json(res, refused ? 400 : 200, refused ? { error: { code: 'not_connected', message: refused.error } } : service.appState());
      }
      if (m === 'DELETE') {
        if (service.deviceSync?.isDevice()) service.deviceSync.off();
        else await service.hostList.disconnect();
        service.changed();
        return json(res, 200, service.appState());
      }
    }
    if (p === '/devices') {
      if (m === 'GET') return json(res, 200, { devices: service.remote.devices.list(), sync: service.syncStatus?.() ?? null });
      if (m === 'POST') {
        const { name } = await body(req, ctx);
        const { token, entry } = service.remote.devices.add(typeof name === 'string' ? name : null);
        service.changed?.();
        return json(res, 201, { token, key: entry.key });
      }
    }
    const revoke = p.match(/^\/devices\/([\w-]+)$/);
    if (revoke && m === 'DELETE') {
      const revoked = service.remote.devices.revoke(revoke[1]);
      // Live updates open with it are dropped too; the others reconnect and are checked again.
      if (revoked) service.remote.changed();
      service.changed?.();
      return json(res, revoked ? 200 : 404, revoked ? { revoked: true } : { error: { code: 'not_found', message: 'No such device.' } });
    }

    const device = service.deviceSync?.isDevice();
    if (p === '/host/offer' && m === 'POST') return json(res, 200, device ? { count: service.deviceSync.offerOnce(), name: 'the other Mac' } : { count: service.hostList.offer(), name: service.hostList.conn?.name ?? null });
    if (p === '/host/copy' && m === 'POST') return json(res, 200, device ? service.deviceSync.copyOwn() : await service.hostList.copyOwn());

    return notFound(res);
  }

  return {
    route,
    ask,
    send,
    get apps() {
      return streams.size;
    },
    close() {
      clearInterval(heartbeat);
      for (const res of streams) res.end();
      streams.clear();
      for (const resolve of asks.values()) resolve(null);
    },
  };
}
