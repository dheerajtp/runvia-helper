import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { codexProgram, endCodex, type Server } from './codex.ts';

const answerSeconds = 30;
// The file inside comes last, so it also proves that the write outside and the connection were tried.
// A connection that gets no answer in 5 seconds is a blocked one.
const tryAll = `
  try { fs.writeFileSync('../outside/written', '') } catch {}
  const blocked = () => { fs.writeFileSync('written', ''); process.exit(0) };
  net.connect(Number(process.argv[1]), '127.0.0.1').on('connect', () => process.exit(1)).on('error', blocked);
  setTimeout(blocked, 5000);
`;
// The limits of `settings` in codex.ts.
const limits = ['sandbox_mode="workspace-write"', 'sandbox_workspace_write.network_access=false', 'sandbox_workspace_write.writable_roots=[]'];

/** Whether Codex's sandbox really holds here: a write inside a folder works, one next to it does not, and no connection gets out. */
export async function codexFence(env: NodeJS.ProcessEnv): Promise<boolean> {
  let folder: string | undefined;
  let reached = false;
  const listener = createServer((socket) => {
    reached = true;
    socket.destroy();
  });
  try {
    const home = join(homedir(), '.runvia'); // not the temporary folder, where the sandbox allows writing
    mkdirSync(home, { recursive: true, mode: 0o700 });
    folder = mkdtempSync(join(home, 'sandbox-test-'));
    const inside = join(folder, 'inside');
    const outside = join(folder, 'outside');
    mkdirSync(inside);
    mkdirSync(outside);
    await once(listener.listen(0, '127.0.0.1'), 'listening');
    const port = String((listener.address() as AddressInfo).port);
    const command = [resolve(codexProgram), 'sandbox', ...limits.flatMap((limit) => ['-c', limit]), '--', process.execPath, '-e', tryAll, port];
    const child = spawn(process.execPath, command, { cwd: inside, env, stdio: 'ignore', windowsHide: true });
    const worked = await new Promise<boolean>((done) => {
      const timer = setTimeout(() => {
        endCodex(child);
        done(false);
      }, answerSeconds * 1000);
      const end = (ok: boolean) => {
        clearTimeout(timer);
        done(ok);
      };
      child.on('error', () => end(false));
      child.on('exit', (code) => end(code === 0));
    });
    return worked && !reached && existsSync(join(inside, 'written')) && !existsSync(join(outside, 'written'));
  } catch {
    return false;
  } finally {
    listener.close();
    try {
      if (folder) rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); // Windows may hold it a moment longer
    } catch {} // only an empty test folder is left
  }
}

/** Starts Codex only once its sandbox has passed the test. A pass counts for this run; a failure is tested again next time. */
export function fenced(start: () => Server, test: () => Promise<boolean>): () => Promise<Server> {
  let holds: Promise<boolean> | undefined;
  return async () => {
    if (process.platform !== 'darwin') {
      // Never on Windows: there `codex sandbox` always limits, but a turn only if the user's Codex settings say so, so a pass proves nothing.
      holds ??= process.platform === 'win32' ? Promise.resolve(false) : test();
      if (!(await holds)) {
        holds = undefined;
        throw new Error('Codex cannot run safely on this computer, so Runvia did not start it. Claude Code still works.');
      }
    }
    return start();
  };
}
