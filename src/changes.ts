import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

import type { Change } from './codexAsk.ts';
import { fromHome, onDisk, pathFrom, real, shownPath, visible, windows } from './entries.ts';

type Held = 'private' | 'outside' | 'unreadable';
/** One file an agent changed. When held, only its name leaves this Mac. */
export type FileChange = { path: string; kind: 'added' | 'edited' | 'deleted'; diff: string | null; held: Held | null };
/** Where one path leads: how the owner reads it, and why its contents must stay here. */
type Place = { path: string; held: Held | null };

const strictest: Held[] = ['private', 'outside', 'unreadable'];
// 'u' with 'i' also catches the few other letters macOS treats as the same as an ASCII one.
const privateFile = /^(\.env.*|.*\.env|\.dev\.vars.*|.*\.(pem|key|p8|p12|pfx|jks|keystore|tfvars|tfvars\.json)|.*\.tfstate.*|id_(rsa|ecdsa|ed25519).*|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.htpasswd|\.git-credentials|credentials.*|.*service[-_]?account.*\.json|secrets\.(json|ya?ml|toml))$/isu;
const privateFolder = /^(\.(ssh|aws|gnupg|docker|kube)|gcloud)$/iu;
const backupEnding = /(\.(bak|backup|old|orig|save|copy)|~)+$/iu;
// shortcut: only the first line of a key block is recognised, so an edit inside an existing block in a file with another name is sent.
const keyBlock = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/;
/** The names in a path. Windows opens the same file with a stream (`:…`), dots or spaces after a name, so they are taken off. */
const namesIn = (path: string) => windows
  ? path.replace(/^[a-z]:/i, '').split(/[\\/]/).map((part) => part.replace(/:.*$/s, '').replace(/[. ]+$/, ''))
  : path.split(sep);
const isPrivate = (path: string) => {
  const names = namesIn(path);
  return privateFile.test((names.findLast(Boolean) ?? '').replace(backupEnding, '')) || names.some((name) => privateFolder.test(name));
};

function there(folder: string, given: unknown): boolean {
  try {
    const path = pathFrom(folder, String(given));
    return !!lstatSync(join(real(dirname(path)), basename(path))); // `real` first: it keeps Windows off the network
  } catch {
    return false;
  }
}

function place(folder: string, given: unknown): Place {
  if (typeof given !== 'string' || !given) return { path: 'a file', held: 'unreadable' };
  const full = resolve(folder, given);
  const named = (path: string) => visible(basename(path) || 'a file');
  const links: string[] = []; // any link on the way may have a private name
  try {
    const target = onDisk(real(pathFrom(folder, given), links));
    const shown = shownPath(onDisk(real(folder)), target);
    const outside = isAbsolute(shown);
    return { path: outside ? named(target) : visible(shown), held: [given, full, target, ...links].some(isPrivate) ? 'private' : outside ? 'outside' : null };
  } catch {
    return { path: named(full), held: [given, full, ...links].some(isPrivate) ? 'private' : 'unreadable' };
  }
}

/** Held for the strictest reason among all places looked at. A null diff is one that could not be read. */
function changed(kind: FileChange['kind'], path: string, places: Place[], diff: string | null): FileChange {
  const held = keyBlock.test(diff ?? '') ? 'private' : strictest.find((why) => places.some((p) => p.held === why)) ?? (diff === null || diff.includes('\0') ? 'unreadable' : null);
  return { path, kind, diff: held ? null : diff, held };
}

/** Every line of a text with the same sign in front. */
const signed = (sign: '+' | '-', text: string) => text && text.replace(/\n$/, '').split('\n').map((line) => sign + line).join('\n');

type Edited = Pick<FileChange, 'kind'> & { diff: string | null };

/** The lines of Claude's own patch, or null when it is not in the expected shape. */
function patchLines(patch: unknown): string | null {
  if (!Array.isArray(patch) || !patch.length) return null;
  const lines: string[] = [];
  for (const part of patch) {
    const { oldStart, oldLines, newStart, newLines, lines: own } = part ?? {};
    if (![oldStart, oldLines, newStart, newLines].every(Number.isInteger) || !Array.isArray(own)) return null;
    if (!own.every((line) => typeof line === 'string' && /^[-+ \\][^\n]*$/.test(line))) return null;
    lines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    // One at a time: spreading a huge patch into push() overflows the stack.
    for (const line of own) if (!line.startsWith('\\')) lines.push(line);
  }
  return lines.join('\n');
}

/** What one finished Claude call did, or null when it changed nothing. */
function claudeEdit(tool: string, out: Record<string, unknown>): Edited | null {
  if (out.staged) return null; // held for review: the file is as it was
  if (tool === 'NotebookEdit') {
    if (out.error) return null;
    const { edit_mode: mode, old_source: before = mode === 'insert' ? '' : undefined, new_source: after = mode === 'delete' ? '' : undefined } = out;
    const known = ['replace', 'insert', 'delete'].includes(mode as string) && typeof before === 'string' && typeof after === 'string';
    if (!known) return { kind: 'edited', diff: null };
    if (mode === 'replace' && before === after) return null;
    const parts = [mode === 'insert' ? '' : signed('-', before), mode === 'delete' ? '' : signed('+', after)];
    return { kind: 'edited', diff: parts.filter(Boolean).join('\n') };
  }
  if (tool === 'Write' && out.type === 'create') return { kind: 'added', diff: typeof out.content === 'string' ? signed('+', out.content) : null };
  const [before, after] = tool === 'Write' ? [out.originalFile, out.content] : [out.oldString, out.newString];
  const empty = Array.isArray(out.structuredPatch) && !out.structuredPatch.length;
  if (empty && typeof before === 'string' && before === after) return null;
  return { kind: 'edited', diff: patchLines(out.structuredPatch) };
}

/** Reads file changes from Claude's messages, subagents too. Only its built-in tools count, by exact name. */
export function claudeChanges(folder: string) {
  const calls = new Map<string, { tool: string; before: Place }>();
  return (message: SDKMessage): FileChange[] => {
    if ((message.type !== 'assistant' && message.type !== 'user') || !Array.isArray(message.message?.content)) return [];
    const { content } = message.message;
    if (message.type === 'assistant') {
      for (const block of content) {
        if (block.type !== 'tool_use' || !['Edit', 'Write', 'NotebookEdit'].includes(block.name)) continue;
        const input = (block.input ?? {}) as Record<string, unknown>;
        const path = input.file_path ?? input.notebook_path;
        // Claude's tools trim a path and read a leading ~ as the home folder.
        const given = typeof path === 'string' ? fromHome(path.trim()) : path;
        calls.set(block.id, { tool: block.name, before: place(folder, given) }); // now too: a link may be gone afterwards
      }
      return [];
    }
    const results = content.filter((block) => block.type === 'tool_result');
    return results.flatMap((block) => {
      const call = calls.get(block.tool_use_id);
      calls.delete(block.tool_use_id);
      if (!call || block.is_error) return [];
      const { tool, before } = call;
      // With several results in one message, the data cannot be matched to one of them.
      const out = results.length === 1 ? message.tool_use_result : undefined;
      if (!out || typeof out !== 'object') return [changed('edited', before.path, [before], null)];
      const data = out as Record<string, unknown>;
      let edit: Edited | null;
      try {
        edit = claudeEdit(tool, data);
      } catch {
        edit = { kind: 'edited', diff: null }; // a surprise in the data must not stop the task
      }
      const after = place(folder, tool === 'NotebookEdit' ? data.notebook_path : data.filePath);
      return edit ? [changed(edit.kind, before.path, [before, after], edit.diff)] : [];
    });
  };
}

/** The text of one Codex change in Runvia's format. Null: not in the expected shape. Undefined: nothing changed. */
function codexDiff(type: string, diff: unknown, to: string | null): string | null | undefined {
  if (typeof diff !== 'string') return null;
  if (type === 'add' || type === 'delete') return signed(type === 'add' ? '+' : '-', diff);
  const ending = `\n\nMoved to: ${to}`; // a full path, which must not leave this Mac
  const patch = to && diff.endsWith(ending) ? diff.slice(0, -ending.length) : diff;
  if (!patch) return to ? '' : undefined;
  const lines = patch.replace(/\n$/, '').split('\n');
  const first = lines.findIndex((line) => line.startsWith('@@'));
  const body = lines.slice(first);
  if (first < 0 || !body.every((line) => /^([-+ \\]|@@)/.test(line))) return null;
  return body.filter((line) => !line.startsWith('\\')).join('\n');
}

const kinds: Record<string, FileChange['kind']> = { add: 'added', delete: 'deleted' };

/** Reads file changes from Codex's items, subagents too. */
export function codexChanges(folder: string) {
  const started = new Map<string, Map<unknown, Place & { there: boolean }>>();
  return (method: string, item: { id?: string; type: string; status?: string; changes?: Change[] }): FileChange[] => {
    if (item.type !== 'fileChange') return [];
    const id = String(item.id);
    const list: (Partial<Change> | null)[] = Array.isArray(item.changes) ? item.changes : [null];
    const sides = (change: Partial<Change> | null) => [change?.path, ...(change?.kind?.move_path ? [change.kind.move_path] : [])];
    if (method !== 'item/completed') {
      // Before the change as well: a deleted or moved link no longer shows where it led.
      started.set(id, new Map(list.flatMap(sides).map((path) => [path, { ...place(folder, path), there: there(folder, path) }])));
      return [];
    }
    const before = started.get(id);
    started.delete(id);
    if (item.status !== 'completed') return [];
    return list.flatMap((change) => {
      const places = sides(change).map((path) => [before?.get(path) ?? place(folder, path), place(folder, path)]);
      const type = String(change?.kind?.type);
      const to = change?.kind?.move_path;
      const known = ['add', 'delete', 'update'].includes(type) && (!to || typeof to === 'string');
      let diff: string | null | undefined = null;
      try {
        if (known) diff = codexDiff(type, change?.diff, to || null);
      } catch {
        // Stays unreadable: a surprise in the data must not stop the task.
      }
      // Otherwise a removed link could send what it led to: a new file must still be there now, any other must have been seen first.
      const unseen = type === 'add' ? !there(folder, change?.path) : !before?.get(change?.path)?.there;
      return diff === undefined ? [] : [changed(kinds[type] ?? 'edited', places.map(([first]) => first.path).join(' → '), places.flat(), unseen ? null : diff)];
    });
  };
}

/** At most `most` characters, ending at a line end unless the first changed line alone is longer. */
function shorten(text: string, most: number) {
  if (text.length <= most) return text;
  const whole = text.slice(0, Math.max(0, text.lastIndexOf('\n', most)));
  // Neither half an emoji nor half a written-out hidden character is left at the end.
  return /^[-+]/m.test(whole) ? whole : text.slice(0, most).replace(/(?:[\ud800-\udbff]|\\(?:u(?:\{[0-9a-f]*)?)?)$/, '');
}

/** The text as it is sent: cleaned, and no longer than the server takes. */
export function cut(text: string, most: number) {
  const lines = text.replace(/\r(?=\n|$)/g, '');
  const first = shorten(lines, most);
  const clean = visible(first);
  const diff = shorten(clean, most);
  return { diff, whole: first === lines && diff === clean };
}
