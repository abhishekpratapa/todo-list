// Remote access as todosd runs it: the setting, Tailscale's state as last read,
// and the Tailscale Serve mapping. Until phase 3 this lived in the app
// (electron/main.js). The app's Remote Access menu now shows what state() says
// and asks before it calls setUpServe() or removeServe(); the confirmations stay
// in the app, where there is someone to ask. Node built-ins only.

import * as tailscale from './tailscale.js';

const NO_INFO = { tailscale: null, mapped: false, funnel: false, url: null, reachable: null };

export const remoteAddress = (dnsName, httpsPort) => `https://${dnsName}${httpsPort === 443 ? '' : `:${httpsPort}`}`;

// `remote` is the state the server enforces (remote.js); `port` the port the
// server asked for, and `onDefaultPort()` whether it got it: `tailscale serve`
// points at that port, so other devices can't reach a server that fell back to
// another one. `onChange` is called whenever what state() says has changed.
export function createAccess({ remote, settings, save, port, onDefaultPort = () => true, onChange = () => {} }) {
  let info = NO_INFO;
  let recheck = null;
  let generation = 0; // goes up when the token or the setting changes, so a pairing code can be closed

  function statusLine() {
    if (!settings.remoteAccess) return 'Off';
    if (!onDefaultPort()) return `Port ${port} is in use, so other devices can’t connect`;
    const { tailscale: ts, mapped, funnel, url, reachable } = info;
    if (!ts) return 'Checking Tailscale…';
    if (!ts.installed) return 'Tailscale isn’t installed on this Mac';
    if (!ts.running) return 'Tailscale isn’t running';
    if (!mapped) return ts.httpsEnabled ? 'Not set up yet: choose Set Up Tailscale Serve' : 'HTTPS isn’t enabled for your tailnet yet';
    if (funnel) return 'Warning: Tailscale Funnel is on for this address';
    if (reachable === false) return 'Set up. Waiting for the address to answer…';
    return `On at ${url.replace('https://', '')}`;
  }

  // Reads Tailscale's state: which names and account the server should accept, and
  // whether the serve mapping is in place and actually answering.
  async function refresh() {
    let next = NO_INFO;
    if (settings.remoteAccess) {
      const ts = await tailscale.status();
      remote.hosts.clear();
      if (ts.dnsName) remote.hosts.add(ts.dnsName);
      remote.ownerLogin = ts.ownerLogin || null;
      const serve = ts.running ? await tailscale.serveStatus(port) : { mapped: false, funnel: false };
      const url = serve.mapped && ts.dnsName ? remoteAddress(ts.dnsName, serve.httpsPort) : null;
      // Ask our own public address for the health check, the way another device would.
      const reachable = url && onDefaultPort()
        ? await fetch(`${url}/api/v1/health`, { signal: AbortSignal.timeout(6000) }).then((r) => r.ok, () => false)
        : null;
      next = { tailscale: ts, mapped: serve.mapped, funnel: serve.funnel, url, reachable };
    }
    const changed = JSON.stringify(next) !== JSON.stringify(info);
    info = next;
    if (changed) {
      if (process.env.TODOS_DEBUG) console.log(`remote access: ${statusLine()}`);
      onChange();
    }
    // A new address can take up to a minute to answer the first time, while Tailscale
    // gets its certificate. Look again soon instead of waiting for the regular check.
    clearTimeout(recheck);
    if (next.mapped && next.reachable === false) recheck = setTimeout(refresh, 10_000);
    return next;
  }

  const access = {
    refresh,
    state: () => ({
      enabled: settings.remoteAccess,
      ownerOnly: settings.remoteOwnerOnly,
      ownerLogin: info.tailscale?.ownerLogin || null,
      running: !!info.tailscale?.running,
      mapped: info.mapped,
      funnel: info.funnel,
      url: info.url,
      reachable: info.reachable,
      onDefaultPort: onDefaultPort(),
      status: statusLine(),
      generation,
    }),

    // "Allow Access from My Other Devices". Resolves once Tailscale has been read again.
    async setEnabled(on, { allowed = true } = {}) {
      settings.remoteAccess = !!on;
      save();
      remote.setEnabled(settings.remoteAccess && allowed);
      generation += 1;
      onChange();
      await refresh();
      return access.state();
    },
    setOwnerOnly(on) {
      settings.remoteOwnerOnly = !!on;
      remote.requireOwner = settings.remoteOwnerOnly;
      save();
      onChange();
      return access.state();
    },
    rotate() {
      const token = remote.rotate();
      generation += 1;
      onChange();
      return token;
    },

    // What "Set Up Tailscale Serve" would do, for the app to ask about first.
    async servePlan() {
      const ts = await tailscale.status();
      if (!ts.installed) return { problem: 'not_installed' };
      if (!ts.running || !ts.dnsName) return { problem: 'not_running' };
      const plan = await tailscale.planServe(port);
      if (plan.already) {
        await refresh();
        return { already: true, address: remoteAddress(ts.dnsName, plan.httpsPort) };
      }
      if (!plan.httpsPort) return { problem: 'no_port' };
      return { httpsPort: plan.httpsPort, command: tailscale.serveCommand(port, plan.httpsPort), address: remoteAddress(ts.dnsName, plan.httpsPort) };
    },
    async setUpServe() {
      const result = await tailscale.serveOn(port);
      await refresh();
      return { ok: result.ok, error: result.ok ? null : result.error || 'The tailscale command failed.', reachable: info.reachable };
    },
    async removeServe() {
      const result = await tailscale.serveOff(port);
      await refresh();
      return { ok: result.ok, error: result.ok ? null : result.error || 'The tailscale command failed.' };
    },
    stop() {
      clearTimeout(recheck);
    },
  };
  return access;
}
