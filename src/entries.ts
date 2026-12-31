import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const windows = sep === '\\';

export type Entry = { kind: 'said' | 'did'; body: string };

/** Most characters of a tool, service or model name that is shown. */
const nameMax = 40;

/** A name as the owner reads it: letters and numbers only, one word apart, short enough for one line. */
export function cleanName(name: string) {
  // Invisible fillers are letters to Unicode, so they are taken out with the rest.
  return Array.from(name.replace(/(?:\p{Default_Ignorable_Code_Point}|[^\p{L}\p{N}])+/gu, ' ').trim()).slice(0, nameMax).join('').trim();
}

/** The line for a tool with no line of its own: its name, and its service when it has one. */
export function usedTool(tool: string, server?: string) {
  const name = cleanName(typeof tool === 'string' ? tool : '');
  if (!name) return 'Used another tool';
  const service = cleanName(typeof server === 'string' ? server.replace(/^claude_ai_/, '').replace(/^plugin_.+?_/, '') : '');
  return service ? `Used "${name}" from "${service}"` : `Used the "${name}" tool`;
}

/** Claude's other tools in plain words. A Map, so a name such as constructor is not found by accident. */
const known = new Map<string, string>([
  ['Agent', 'Asked a helper agent to do part of the job'],
  ['Task', 'Asked a helper agent to do part of the job'],
  ['TodoWrite', 'Updated its to-do list'],
  ['TaskCreate', 'Updated its to-do list'],
  ['TaskUpdate', 'Updated its to-do list'],
  ['TaskGet', 'Checked its to-do list'],
  ['TaskList', 'Checked its to-do list'],
  ['TaskStop', 'Stopped something running in the background'],
  ['Monitor', 'Watched something running in the background'],
  ['Skill', 'Followed a saved set of instructions'],
  ['ToolSearch', 'Looked for the right tool'],
  ['EnterPlanMode', 'Started making a plan'],
  ['ExitPlanMode', 'Finished its plan'],
  ['Workflow', 'Ran a set of steps with helper agents'],
  ['ListMcpResources', 'Looked at a connected service'],
  ['ListMcpResourcesTool', 'Looked at a connected service'],
  ['ReadMcpResource', 'Looked at a connected service'],
  ['ReadMcpResourceTool', 'Looked at a connected service'],
  ['ReadMcpResourceDir', 'Looked at a connected service'],
  ['ReadMcpResourceDirTool', 'Looked at a connected service'],
  ['CronCreate', 'Scheduled something for later'],
  ['ScheduleWakeup', 'Scheduled something for later'],
  ['CronDelete', 'Cancelled something scheduled'],
  ['CronList', 'Checked what is scheduled'],
  ['Artifact', 'Made a page to share'],
  ['PushNotification', 'Sent you a notification'],
  ['EnterWorktree', 'Started working in a separate copy of the project'],
  ['ExitWorktree', 'Left the separate copy of the project'],
]);

/** A short line for one tool call. Commands are written out; file contents, full paths and tool input never are. */
function action(tool: string, input: Record<string, unknown>) {
  const file = basename(String(input.file_path ?? input.notebook_path ?? 'a file'));
  if (tool === 'Edit' || tool === 'NotebookEdit') return `Edited ${file}`;
  if (tool === 'Write') return `Wrote ${file}`;
  if (tool === 'Read') return `Read ${file}`;
  if (tool === 'Bash' || tool === 'PowerShell') return input.command ? `Ran: ${visible(String(input.command))}` : 'Ran a command';
  if (tool === 'Grep' || tool === 'Glob') return 'Searched the project';
  if (tool === 'WebSearch' || tool === 'WebFetch') return 'Looked something up online';
  if (tool === 'AskUserQuestion') return 'Asked a question';
  const line = known.get(tool);
  if (line) return line;
  const [, server, name] = /^mcp__(.+?)__(.+)$/s.exec(tool) ?? [];
  return server ? usedTool(name, server) : usedTool(tool);
}

/** A leading ~ read as the home folder. */
export const fromHome = (path: string) => path.replace(windows ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/, () => homedir());

/** Whether `readlinkSync` failed only because there is no link at `path`: a plain file or folder, or nothing yet. */
function noLink(path: string, { code }: NodeJS.ErrnoException) {
  if (code === 'EINVAL' || code === 'ENOENT') return true;
  // Windows has other codes for the same on some disks, so there the disk is asked again.
  return windows && (code === 'UNKNOWN' || code === 'EISDIR') && !lstatSync(path).isSymbolicLink();
}

/** The path in the capitals the disk has, also when its last parts are not there. */
export function onDisk(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    // Windows: what cannot be looked up may be a private file by its short name (GIT-CR~1).
    if (windows && ((error as NodeJS.ErrnoException).code !== 'ENOENT' || /~\d/.test(basename(path)))) throw error;
    return path === dirname(path) ? path : join(onDisk(dirname(path)), basename(path));
  }
}

/**
 * The full path of `path` seen from `folder`. Looks at the text as given: `resolve` can make a network path look like one on this disk,
 * and Windows reads `D:x` from a folder on D: that only the program using it knows.
 */
export function pathFrom(folder: string, path: string) {
  if (windows && /^[\\/]([\\/]|\?\?[\\/])/.test(path)) throw new Error('Network or device path');
  if (windows && /^[a-z]:(?![\\/])/i.test(path)) throw new Error('Drive without a full path');
  return resolve(folder, path);
}

/** The root of a full path. Windows signs in to any computer a network path names, so such a path must never reach the disk. */
function rootOf(path: string) {
  const { root } = parse(path);
  if (windows && /^[\\/]{2}/.test(root)) throw new Error('Network or device path');
  return root;
}

/** Where a path really leads: every link followed in turn, as the system does it, also for a file not there yet. */
export function real(path: string, followed?: string[]) {
  // Windows takes out .. before it follows links, and reads a path without a drive from the current one.
  const full = windows ? pathFrom('', path) : path;
  let at = rootOf(full);
  const parts = full.slice(at.length).split(sep);
  let links = 0;
  while (parts.length) {
    const part = parts.shift()!;
    if (!part || part === '.') continue;
    if (part === '..') {
      at = dirname(at);
      continue;
    }
    // Windows can read `link.` or `link:x` as `link`, so where such a name leads is not known.
    if (windows && /[. ]$|:/.test(part)) throw new Error('Unclear name');
    const next = join(at, part);
    let to: string;
    try {
      to = readlinkSync(next);
    } catch (error) {
      if (!noLink(next, error as NodeJS.ErrnoException)) throw error;
      at = next;
      continue;
    }
    if (++links > 40) throw new Error('Too many links');
    followed?.push(next);
    if (windows) to = pathFrom(at, to);
    const root = rootOf(to);
    if (root) at = root;
    parts.unshift(...to.slice(root.length).split(sep));
  }
  return windows ? onDisk(at) : at; // a short name (GIT-CR~1) is written out
}

/** Hidden, blank and direction-changing characters are written out, and so is a backslash that would imitate that. */
const hidden = /(?![\n\t ])[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Zs}\u2800]|\\(?=u\{)/gu;
export const visible = (text: string) => text.replace(hidden, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

type Asked = { question: string; multiSelect?: boolean; options: { label: string; description?: string }[] };
/** One reply for each question: which choices, and what the owner typed. */
type Reply = { picked: number[]; other: string };

const text = (value: unknown): value is string => typeof value === 'string' && !!value.replaceAll('\0', '').trim();
const show = (value: string) => visible(value.replaceAll('\0', ''));

/** Claude's questions as the owner reads them, or null when they are not in the expected shape. */
export function choices(input: Record<string, unknown>) {
  const asked = input.questions as Asked[];
  const sound = Array.isArray(asked) && asked.length > 0 && asked.every((q) =>
    text(q?.question) && Array.isArray(q.options) && q.options.every((o) => text(o?.label)));
  if (!sound) return null;
  return asked.map((q) => ({
    question: show(q.question),
    multi: q.multiSelect === true,
    options: q.options.map((o) => ({ label: show(o.label), description: show(String(o.description ?? '')) })),
  }));
}

/** The owner's reply in Claude's own wording, or null when it does not fit what was asked. */
export function answers(input: Record<string, unknown>, replies: unknown) {
  const asked = input.questions as Asked[];
  if (!Array.isArray(replies) || replies.length !== asked.length) return null;
  const result: [string, string][] = [];
  for (const [i, q] of asked.entries()) {
    const { picked, other } = (replies[i] ?? {}) as Partial<Reply>;
    if (!Array.isArray(picked) || typeof other !== 'string') return null;
    const chosen = picked.map((n) => q.options[n]?.label);
    if (other.trim()) chosen.push(other.trim());
    if (new Set(picked).size !== picked.length || chosen.includes(undefined as never)) return null;
    if (!chosen.length || (!q.multiSelect && chosen.length > 1)) return null;
    result.push([q.question, chosen.join(', ')]);
  }
  return Object.fromEntries(result);
}

/** A path as the owner reads it. Outside the project the full path shows, so it cannot pass for a project file. */
export function shownPath(folder: string, path: string) {
  const target = real(pathFrom(folder, path));
  const inside = relative(real(folder), target);
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : target;
}

/** What the owner must read to approve one tool call. Nothing is left out; the server marks what is too long. */
export function question(tool: string, input: Record<string, unknown>, folder: string) {
  const path = String(input.file_path ?? input.notebook_path ?? '');
  // Windows: Claude may read /c/x as C:\x, so a path without a drive is never put on the card as if it were known.
  if (windows && /^\s*[\\/](?![\\/])/.test(path)) throw new Error('No drive');
  // Claude's tools trim a path and read a leading ~ as the home folder, so the card does too.
  const target = path && real(pathFrom(folder, fromHome(path.trim())));
  const file = target && shownPath(folder, target);
  const [title, detail] =
    tool === 'Bash' || tool === 'PowerShell' ? [input.dangerouslyDisableSandbox ? 'Run this command outside the sandbox?' : 'Run this command?', String(input.command ?? '')]
    : path && tool === 'Read' ? ['Read this file?', file]
    : path && tool === 'Write' ? ['Write this file?', file]
    : path && (tool === 'Edit' || tool === 'NotebookEdit') ? ['Edit this file?', file]
    : [`Use ${tool}?`, ''];
  // never empty or NUL: the database refuses both, which would retry forever
  return { title: visible(title), detail: visible(detail || JSON.stringify(input, null, 2)) };
}

/**
 * Turns Claude's messages into entries. An action is listed only once it has happened, so one
 * that is still waiting for permission does not show. Thinking, tool output and subagents are left out.
 */
export function entryReader(denied: ReadonlySet<string> = new Set(), answered: ReadonlySet<string> = new Set()) {
  const started = new Map<string, string>();
  return (message: SDKMessage): Entry[] => {
    if ((message.type !== 'assistant' && message.type !== 'user') || message.parent_tool_use_id) return [];
    const { content } = message.message;
    if (typeof content === 'string') return [];
    const entries: Entry[] = [];
    for (const block of content) {
      if (block.type === 'text' && message.type === 'assistant') {
        const body = block.text.replaceAll('\0', '').trim(); // the database refuses NUL, which would retry forever
        if (body) entries.push({ kind: 'said', body });
      } else if (block.type === 'tool_use') {
        started.set(block.id, action(block.name, block.input as Record<string, unknown>).replaceAll('\0', ''));
      } else if (block.type === 'tool_result') {
        const line = started.get(block.tool_use_id);
        // Known from the answer itself: tool output is never trusted to say so.
        if (line) entries.push({ kind: 'did', body: denied.has(block.tool_use_id) ? 'You denied a request' : answered.has(block.tool_use_id) ? 'You answered a question' : block.is_error ? `${line} (did not work)` : line });
      }
    }
    return entries;
  };
}
