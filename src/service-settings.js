// todosd's settings, in service.json in the settings folder it shares with the
// app. Until phase 3 these lived in the app's settings.json, beside the window's.
// Two processes writing one file would undo each other's changes, so each now has
// its own: the first time todosd starts, it takes its part of settings.json once,
// and settings.json is left as it was. Node built-ins only.

import fs from 'node:fs';
import path from 'node:path';

// What todosd keeps, with what a first start has.
export const DEFAULTS = {
  // the switches in the app's menu, which decide what todosd offers the app to show
  reminderNotifications: true, // off for someone who gets their reminders on the iPhone instead
  habitNotifications: false, // habit reminders come from the iPhone; on for someone who wants them here too
  prehabitNotifications: true, // a wish becoming a pre-habit, a round ending, and pre-habit reminders
  dailySummary: true,
  claudeNotifications: true,
  // what was already offered, so nothing is shown twice
  lastSummaryDate: null,
  habitReminded: [],
  aspirationNoticed: [],
  hostReminded: [], // reminders on another Mac's list, as "id@time"
  // remote access
  remoteAccess: false, // "Allow Access from My Other Devices"
  remoteOwnerOnly: true, // relayed requests must come from this Mac's own Tailscale account
  // another Mac's list; its token is in host-access-token
  host: null,
  hostOffered: [],
  // Start with Claude
  handoffTarget: 'desktop',
  projectFolders: {},
  lastFolder: null,
};

const copy = (value) => JSON.parse(JSON.stringify(value));

// Reads service.json in `dir`, or makes it from settings.json the first time.
// Returns { settings, save() }: settings is a plain object, changed in place.
export function loadServiceSettings(dir) {
  const file = path.join(dir, 'service.json');
  const settings = copy(DEFAULTS);
  const read = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      return null;
    }
  };
  const mine = read('service.json');
  const from = mine || read('settings.json') || {};
  for (const key of Object.keys(DEFAULTS)) if (key in from) settings[key] = from[key];

  const save = () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(settings, null, 2));
      fs.renameSync(temp, file); // whole, or not at all: the tests and the app read it while it is written
    } catch (e) {
      console.error(`Could not save ${file}: ${e.message}`);
    }
  };
  if (!mine) save();
  return { settings, save, file };
}

// Changes the switches the app's menu offers. Anything else is refused, so the
// app can't overwrite what todosd keeps for itself.
export const SWITCHES = ['reminderNotifications', 'habitNotifications', 'prehabitNotifications', 'dailySummary', 'claudeNotifications'];
