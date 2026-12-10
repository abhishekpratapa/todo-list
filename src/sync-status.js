// The sync status line, in the same words on every device (docs/SYNC.md,
// section 15). The Go service and the iPhone say exactly this: the cases in
// test/fixtures/sync-status-lines.json are what each checks its wording against.

// "now", "3m", "2h", "4d": how long ago, as short as it can be said.
export function ago(when, now = Date.now()) {
  const ms = now - Date.parse(when);
  if (!(ms >= 60_000)) return 'just now';
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const hours = Math.floor(m / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// How far off a clock is, in words: "5m", "2 days".
export function skew(ms) {
  const a = Math.abs(ms);
  if (a >= 2 * 86_400_000) return `${Math.round(a / 86_400_000)} days`;
  if (a >= 3_600_000) return plural(Math.round(a / 3_600_000), 'hour');
  return `${Math.max(1, Math.round(a / 60_000))}m`;
}

// Things the owner should see, after the state: "1 task with a conflict copy".
function extras(s, here) {
  const out = [];
  if (s.conflicts) out.push(`${plural(s.conflicts, 'task')} with a conflict copy`);
  if (s.deletedWhileEdited) out.push(`${plural(s.deletedWhileEdited, 'task')} deleted while edited here`);
  const off = s.clock?.skewMs;
  if (off && Math.abs(off) > 2 * 60_000 && Math.abs(off) <= 86_400_000) out.push(`${here}'s clock is ${skew(off)} ${off > 0 ? 'fast' : 'slow'}`);
  return out;
}

// The line for a status as GET /api/v1/sync/status gives it. `here` is what
// this device is called in a sentence ("this laptop", "this iPhone", "this Mac").
export function statusLine(s, { now = Date.now(), here = 'this device' } = {}) {
  if (s.role === 'hub') {
    const seen = (s.devices ?? []).filter((d) => d.device).map((d) => `${d.name || d.device} ${d.lastSync ? ago(d.lastSync, now) : 'never'}`);
    return ['⇅ hub', ...seen, ...extras(s, here)].join(' · ');
  }
  const send = s.toSend ? `${s.toSend} to send` : 'nothing to send';
  let line;
  switch (s.state) {
    case 'off': return '⇅ sync off';
    case 'syncing': line = '⇅ syncing…'; break;
    case 'offline': line = `⇅ Mac unreachable · ${send}`; break;
    case 'stopped': return `⇅ stopped: ${s.problem?.message ?? 'sync failed'}${s.problem?.action ? `: ${s.problem.action}` : ''}`;
    default: line = s.lastSync ? `⇅ synced ${ago(s.lastSync, now)}` : '⇅ not synced yet';
  }
  return [line, ...extras(s, here)].join(' · ');
}
