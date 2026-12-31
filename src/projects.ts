import { lstatSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, sep } from 'node:path';

import { fromHome, visible, windows } from './entries.ts';
import type { Agent } from './runTask.ts';
import { sessionFile } from './sessionFile.ts';

const real = realpathSync.native; // unlike the plain one, also corrects capitals

/** Tells folders apart by what they are, not by how the path is written. A link is itself, not its target. */
function identity(path: string) {
  const { dev, ino } = lstatSync(path, { bigint: true });
  return `${dev}:${ino}`;
}

/** Whether `main` is the home folder or holds it, also when reached by another path such as /System/Volumes/Data. */
function holdsHome(main: string) {
  const home = real(homedir());
  const parts = home.slice(parse(home).root.length).split(sep);
  return [...parts, ''].some((_, i) => {
    try {
      return identity(join(main, ...parts.slice(i))) === identity(home);
    } catch {
      return false; // nothing there
    }
  });
}

/** Where the main folder really is. Throws in plain words when it cannot be used. */
export function mainFolder(path: string) {
  const refuse = (why: string) => new Error(`Your main folder ${why}.`);
  const refuseNetwork = (at: string) => {
    if (windows && /^[\\/]{2}/.test(at)) throw refuse('cannot be a network folder. Use a folder on this computer');
  };
  if (!isAbsolute(path)) throw refuse(`must be a full path, for example ${windows ? 'C:\\Users\\you\\projects' : '/Users/you/projects'}`);
  refuseNetwork(path);
  let main: string;
  try {
    main = real(path);
    if (!statSync(main).isDirectory()) throw new Error();
  } catch {
    throw refuse('is not a folder on this computer');
  }
  refuseNetwork(main); // a drive letter can stand for one
  if (parse(main).root === main || holdsHome(main)) {
    throw refuse('cannot be your home folder or a folder around it. Use a folder that holds only your projects');
  }
  return main;
}

const listable = (name: string) =>
  !!name && [...name].length <= 100 && !name.startsWith('.') && visible(name) === name && !/[\n\t]/.test(name);

/** The names of the real folders directly inside the main folder. */
export function listProjects(main: string) {
  return readdirSync(main, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && listable(entry.name)) // a link is not a directory here
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

/** `mainFolder`, for a folder about to be used: macOS may also keep its contents closed. */
export function usableFolder(path: string) {
  const main = mainFolder(path);
  try {
    listProjects(main);
  } catch {
    throw new Error('Your computer did not let Runvia open that folder. Choose another one.');
  }
  return main;
}

/** A path as typed in the window. Dragging a folder there may add a trailing space, quotes, or backslashes, which on Windows belong to the path. */
export function typedPath(typed: string) {
  const path = typed.trim().replace(/^(["'])(.*)\1$/s, '$2');
  return fromHome(windows ? path : path.replace(/\\(.)/g, '$1'));
}

/** The real path of a listed project, or null. The name comes from the app, so it is never used as a path before it matches. */
export function findProject(main: string, name: string) {
  if (!listProjects(main).includes(name)) return null;
  const path = join(main, name);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return null;
  const project = real(path);
  return dirname(project) === main ? project : null;
}

const hiddenFolders = ['Library', 'AppData', 'snap'];

/** The names the app may offer as a main folder: the real folders directly in the home folder. */
export const homeFolders = () => listProjects(real(homedir())).filter((name) => !hiddenFolders.includes(name));

/** The real path of a folder in `homeFolders`, or null. */
export function findHomeFolder(name: string) {
  try {
    return homeFolders().includes(name) ? findProject(real(homedir()), name) : null;
  } catch {
    return null; // cannot be read now
  }
}

/** Names Windows keeps for itself, also with an ending. Refused on every system, so a project can move between them. */
const reserved = /^(con|prn|aux|nul|(com|lpt)\d) *(\.|$)/i;

/** Makes one empty folder. Null when done, else why not. */
export function createProject(main: string, name: string) {
  if (!listable(name) || /[/\\:<>"|?*]/.test(name) || name !== name.trim() || name.endsWith('.') || reserved.test(name)) return 'bad_name';
  try {
    mkdirSync(join(main, name));
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'failed';
  }
}

export type Trust = { get: (key: string) => boolean | undefined; set: (key: string, trusted: boolean) => unknown };

/** One per agent and folder. A folder that was replaced gets another key, so the owner is asked again. */
export function trustKey(tool: Agent, folder: string) {
  const path = real(folder);
  return `${tool}:${identity(path)}:${path}`;
}

/** The owner's trust answers, kept between runs. Anything unreadable counts as not answered, never as yes. */
export function trustStore(path: string, say: (line: string) => void): Trust {
  const file = sessionFile(path);
  return {
    get: (key) => {
      try {
        const saved = file.getItem(key);
        return saved === 'yes' ? true : saved === 'no' ? false : undefined;
      } catch {
        return undefined;
      }
    },
    set: (key, trusted) => {
      try {
        file.setItem(key, trusted ? 'yes' : 'no');
      } catch {
        say(`Could not save your answer about trusting this folder, so you will be asked again. If this keeps happening, delete ${path}.`);
      }
    },
  };
}
