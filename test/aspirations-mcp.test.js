// Aspirations through Claude: the MCP tools, what Claude is told about them, and
// that what a Claude session does (its own MCP process, writing the files
// directly) is what the phone and the `todos` command see.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import test, { after, before } from 'node:test';
import { boot, tmp } from './support/helpers.js';

const aspirations = await import('../src/aspirations.js');
const habits = await import('../src/habits.js');
const REPO = path.resolve(import.meta.dirname, '..');
const ZONE = 'America/Chicago';
const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

// A Claude session's MCP server: its own process, on the same data folder.
function claude() {
  const cwd = path.join(tmp, 'my-repo');
  fs.mkdirSync(cwd, { recursive: true });
  const child = spawn(process.execPath, [path.join(REPO, 'src', 'mcp.js')], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    request,
    async call(name, args = {}) {
      const { result } = await request('tools/call', { name, arguments: args });
      assert.ok(!result.isError, `${name} failed: ${result.content[0].text}`);
      return result.content[0].text;
    },
    async refused(name, args = {}) {
      const { result } = await request('tools/call', { name, arguments: args });
      assert.equal(result.isError, true, `${name} should have refused, but said: ${result.content[0].text}`);
      return result.content[0].text;
    },
    close: () => child.kill(),
  };
}

let s;
let mcp;
let hello;
const phone = (method, p, { headers = {}, ...rest } = {}) => s.tailnet(method, `/api/v1${p}`, { ...rest, headers: { ...s.bearer(), 'x-todos-client': 'iPhone', ...headers } });
const fresh = () => {
  fs.rmSync(aspirations.ASPIRATIONS_FILE, { force: true });
  fs.rmSync(habits.HABITS_FILE, { force: true });
  habits.setZone(ZONE);
};
// A pre-habit, said on three days from the phone.
async function prehabit(text = 'type faster') {
  await phone('POST', '/aspirations', { body: { text, at: ago(2) } });
  await phone('POST', '/aspirations', { body: { text, at: ago(1) } });
  return (await phone('POST', '/aspirations', { body: { text } })).body.aspiration;
}

before(async () => {
  s = await boot({ socket: true });
  mcp = claude();
  hello = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0.0' } });
});
after(() => {
  mcp.close();
  s.close();
});

test('Claude is told when to note a wish, and to leave the rest to the user', async () => {
  const { instructions } = hello.result;
  assert.match(instructions, /Whenever the user says they'd like to, wish they did, or mean to start doing something regularly, call aspiration_express/);
  assert.match(instructions, /Wishes are kept out of sight on purpose: don't bring them up unless the user asks\./);
  assert.match(instructions, /Don't revise, graduate or drop an aspiration, or change its settings, unless the user asks you to\.$/);
  const { tools } = (await mcp.request('tools/list')).result;
  const tool = (name) => tools.find((t) => t.name === name);
  assert.deepEqual(tools.map((t) => t.name).filter((n) => n.startsWith('aspiration_')),
    ['aspiration_express', 'aspiration_list', 'aspiration_log', 'aspiration_revise', 'aspiration_graduate', 'aspiration_drop', 'aspiration_tuning', 'aspiration_tune']);
  assert.match(tool('aspiration_express').description, /whenever the user says they would like to, wish they did, or mean to start doing something regularly/);
  assert.match(tool('aspiration_express').description, /Pass id only when it is clearly one already on the list/);
  assert.match(tool('aspiration_express').description, /one sentence you can repeat/);
  for (const name of ['aspiration_revise', 'aspiration_graduate', 'aspiration_drop', 'aspiration_tune']) assert.match(tool(name).description, /Only use this when the user asks/, name);
  assert.equal(tool('aspiration_list').annotations.readOnlyHint, true);
  assert.equal(tool('aspiration_tuning').annotations.readOnlyHint, true);
  assert.deepEqual(tool('aspiration_log').inputSchema.required, ['id', 'outcome']);
});

test('a wish said to Claude is counted, and its promotion said in one sentence', async () => {
  fresh();
  const first = await mcp.call('aspiration_express', { text: 'I\'d like to type faster' });
  assert.match(first, /^A new wish: “Type faster”\. Said once; 2 more days and it becomes a pre-habit\.\n\(aspiration #1, now a wish\)$/);
  const asp = aspirations.getAspiration(1);
  assert.deepEqual([asp.stage, aspirations.loadAspirations().events[0].by], ['wish', 'Claude Code · my-repo']);

  // Said on two earlier days from the phone; now Claude hears it a third time,
  // in other words, and knows which wish it is.
  fresh();
  await phone('POST', '/aspirations', { body: { text: 'meditate', at: ago(2) } });
  await phone('POST', '/aspirations', { body: { text: 'meditate', at: ago(1) } });
  const promoted = await mcp.call('aspiration_express', { text: 'I really should meditate', id: 1 });
  assert.match(promoted, /^“Meditate” has now been said on 3 different days, so it is a pre-habit: every day for 14 days, starting today\.\n\(aspiration #1, now a pre-habit\)$/);
});

test('the list keeps wishes out of sight unless asked for', async () => {
  fresh();
  const asp = await prehabit();
  await mcp.call('aspiration_express', { text: 'learn the cello' });
  const list = await mcp.call('aspiration_list');
  assert.match(list, new RegExp(`^#${asp.id} Type faster — pre-habit · Round 1 · day 1 of 14 · every day for 14 days · today: not logged yet\n\n1 wish kept out of sight`));
  assert.doesNotMatch(list, /cello/);
  assert.match(await mcp.call('aspiration_list', { stage: 'wish' }), /^#2 Learn the cello — wish · said on 1 of the 3 days it takes \(last \d{4}-\d{2}-\d{2}\)$/);
  assert.match(await mcp.call('aspiration_list', { id: asp.id }), /To graduate:\n\[ \] The round is complete: day 1 of 14\./);
});

test('Claude logs an attempt with the place, time and conditions the user mentioned', async () => {
  fresh();
  const asp = await prehabit();
  // 03:00 is when today began, so it has always already happened.
  const said = await mcp.call('aspiration_log', { id: asp.id, outcome: 'done', time: '03:00', place: 'Stanford', conditions: { 'slept well': true }, tags: ['coffee'] });
  assert.match(said, /^Logged Type faster: done at Stanford\.\n#\d+ Type faster — pre-habit · Round 1 · day 1 of 14 · 100% · every day for 14 days · 1 of 1 done · today: done/);
  const [attempt] = (await phone('GET', `/aspirations/${asp.id}`)).body.aspiration.attempts;
  assert.deepEqual([attempt.place, attempt.conditions, attempt.tags, attempt.by, attempt.zone], ['Stanford', { 'slept well': true }, ['coffee'], 'Claude Code · my-repo', ZONE]);
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(attempt.at));
  assert.equal(local, '03:00', 'at the time the user said, in their zone');

  assert.match(await mcp.refused('aspiration_log', { id: asp.id, outcome: 'done', time: 'noonish' }), /"time" must be a time of day/);
  assert.match(await mcp.refused('aspiration_log', { id: asp.id, outcome: 'done', day: 'yesterday' }), /outside it/);
  assert.match(await mcp.refused('aspiration_log', { id: 99, outcome: 'done' }), /No aspiration with id #99/);
});

test('revising, graduating and dropping, when asked', async () => {
  fresh();
  const asp = await prehabit();
  const revised = await mcp.call('aspiration_revise', { id: asp.id, plan: { schedule: { kind: 'weekly', target: 4 }, weeks: 3, time: '08:45' }, why: 'every day was too much' });
  assert.match(revised, /^Revised Type faster: round 2 starts today, 4 times a week for 3 weeks\./);

  const refused = await mcp.refused('aspiration_graduate', { id: asp.id });
  assert.match(refused, /hasn’t met its bar yet: The round is complete: day 1 of 21\./);
  assert.equal((await phone('GET', '/habits')).body.habits.length, 0, 'nothing made');
  const made = await mcp.call('aspiration_graduate', { id: asp.id, name: 'Typing', force: true });
  assert.match(made, /^Type faster is now habit #1 Typing: /);
  const habit = (await phone('GET', '/habits/1')).body.habit;
  assert.equal(habit.name, 'Typing');
  assert.equal((await phone('GET', `/aspirations/${asp.id}`)).body.aspiration.habitId, 1);

  const wish = (await phone('POST', '/aspirations', { body: { text: 'learn the cello' } })).body.aspiration;
  assert.match(await mcp.call('aspiration_drop', { id: wish.id, why: 'no time' }), /^Dropped Learn the cello\. Its history is kept/);
  assert.equal((await phone('GET', `/aspirations/${wish.id}`)).body.aspiration.stage, 'dropped');
});

test('going over the settings with Claude, and changing one when asked', async () => {
  fresh();
  const read = await mcp.call('aspiration_tuning');
  assert.match(read, /^Settings \(value; default\):\n- promote\.days: /);
  assert.match(read, /- round\.length: 14 days — /);
  assert.match(read, /No proposals waiting\./);
  const changed = await mcp.call('aspiration_tune', { action: 'set', key: 'round.length', value: 21, reason: 'the user found two weeks too short' });
  assert.match(changed, /^round\.length: 14 → 21 \(change #\d+\)$/);
  const view = (await phone('GET', '/aspirations/tuning')).body;
  const change = view.history.at(-1);
  assert.deepEqual([change.source, change.by, change.reason], ['claude', 'Claude Code · my-repo', 'the user found two weeks too short']);
  assert.match(await mcp.call('aspiration_tune', { action: 'set', key: 'round.length', value: 21 }), /^Nothing changed/);
  assert.match(await mcp.call('aspiration_tune', { action: 'undo', change: change.id }), /^round\.length: 21 → 14/);
  assert.match(await mcp.refused('aspiration_tune', { action: 'set', key: 'round.length', value: 1000 }), /round\.length|between|must/i);
  assert.match(await mcp.refused('aspiration_tune', { action: 'accept', proposal: 'round.length:up' }), /No proposal/);
});

test('what Claude does reaches the phone as it happens', async () => {
  fresh();
  await phone('POST', '/aspirations', { body: { text: 'type faster' } });
  await new Promise((r) => setTimeout(r, 200)); // let the announcement of the setup above pass
  const live = await s.stream(s.tailnet, '/api/v1/events', s.bearer());
  assert.ok(await live.sawEvent('hello'));
  await mcp.call('aspiration_express', { text: 'learn the cello' });
  assert.ok(await live.sawEvent('aspirations', 3000), 'a wish noted by another process is announced');
  live.close();
});
