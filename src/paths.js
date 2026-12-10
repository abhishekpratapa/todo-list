// Where the list is kept. One canonical location shared by the app, the dev
// server, and every MCP process, regardless of where the code itself lives. Matches
// the Electron app's userData dir. TODO_DATA_FILE moves it, as every test does.

import os from 'node:os';
import path from 'node:path';

const appFolder = () => (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Todos')
  : path.join(os.homedir(), '.todos'));

const defaultDataFile = () => path.join(appFolder(), 'data', 'todos.json');

export const DATA_FILE = process.env.TODO_DATA_FILE || defaultDataFile();

// The settings folder the app and todosd share: the Electron app's userData. The
// app keeps its window settings there, todosd its own (service.json), the access
// tokens and the Start with Claude launchers. TODOS_USER_DATA moves it, for a
// copy run from source or by the tests.
export const USER_DATA = process.env.TODOS_USER_DATA ? path.resolve(process.env.TODOS_USER_DATA) : appFolder();
export const DATA_DIR = path.dirname(DATA_FILE);
export const HABITS_FILE = path.join(DATA_DIR, 'habits.json');
export const ASPIRATIONS_FILE = path.join(DATA_DIR, 'aspirations.json');

// The history (docs/SYNC.md, section 8).
export const SYNC_DIR = path.join(DATA_DIR, 'sync');
export const LOGS_DIR = path.join(SYNC_DIR, 'logs');
export const FOLD_DIR = path.join(SYNC_DIR, 'fold');
export const UNREAD_DIR = path.join(SYNC_DIR, 'unread');
export const DEVICE_FILE = path.join(SYNC_DIR, 'device.json');
export const PROJECTION_FILE = path.join(SYNC_DIR, 'projection.json');
export const SYNC_LOCK = path.join(SYNC_DIR, 'lock');
export const BEFORE_SYNC_DIR = path.join(DATA_DIR, 'before-sync');
// Copies made before a device's first sync, and before a repair (section 14). Never deleted.
export const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
