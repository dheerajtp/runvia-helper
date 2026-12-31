import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { join } from 'node:path';

const chargerCheckSeconds = 60;

/** Windows drops the hold when this script ends, which it does when its input closes. `on` says when to hold. */
const windowsScript = (on: string) => [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  `$power = Add-Type -PassThru -Namespace Runvia -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint state);'`,
  '$closed = [Console]::OpenStandardInput().ReadAsync([byte[]]::new(1), 0, 1)',
  // "continuous" with "system required", or "continuous" alone. In decimal: PowerShell 5 reads the hex form as negative.
  `do { $state = if (${on}) { [uint32]2147483649 } else { [uint32]2147483648 }`,
  `if ($power::SetThreadExecutionState($state) -eq 0) { exit 1 } } until ($closed.Wait(${chargerCheckSeconds * 1000}))`,
].join('\n');

/** Starts the system's own program that stops it sleeping when idle. It ends with this helper, even if that is killed. */
function awake(onCharger: boolean): ChildProcess {
  if (process.platform === 'win32') {
    const script = windowsScript(onCharger ? "[System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -ne 'Offline'" : '$true');
    return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  }
  if (process.platform === 'linux') {
    const why = onCharger ? 'Ready for tasks from your phone' : 'A task is running';
    return spawn('systemd-inhibit', ['--what=idle:sleep', '--mode=block', '--who=Runvia', `--why=${why}`, 'cat'], { stdio: ['pipe', 'ignore', 'ignore'] });
  }
  return spawn('caffeinate', [onCharger ? '-s' : '-i', '-w', String(process.pid)], { stdio: 'ignore' });
}

/** Calls `failed` when the program cannot start or ends by itself with an error. Returns how to end it. */
function watch(held: ChildProcess, failed: () => void) {
  let dropped = false;
  held.stdin?.on('error', () => {}); // its input closing is no news: its end is reported below
  held.on('error', () => void (!dropped && failed()));
  held.on('exit', (code, signal) => void (!dropped && (code || signal) && failed()));
  return () => {
    dropped = true;
    held.kill();
  };
}

function sayOnce(say: (line: string) => void, line: string) {
  let said = false;
  return () => {
    if (!said) say(line);
    said = true;
  };
}

/** One hold shared by all running turns: taken by the first, dropped by the last. Returns how to let go. */
export function keepAwake(say: (line: string) => void, start = () => awake(false)) {
  const failed = sayOnce(say, 'Could not keep this computer awake. Change its sleep settings so tasks are not paused.');
  let holds = 0;
  let drop = () => {};
  return () => {
    if (!holds++) drop = watch(start(), failed);
    return () => {
      if (!--holds) drop();
    };
  };
}

/** Ubuntu only. True on a computer without a charger entry: it has no battery to save. */
export function pluggedIn(folder = '/sys/class/power_supply') {
  const read = (name: string, what: string) => {
    try {
      return readFileSync(join(folder, name, what), 'utf8').trim();
    } catch {
      return '';
    }
  };
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {} // no such folder: no charger entry
  const chargers = names.filter((name) => read(name, 'type') === 'Mains');
  return !chargers.length || chargers.some((name) => read(name, 'online') === '1');
}

/** Keeps the computer awake for as long as this helper lives, only while the charger is connected. */
export function keepAwakeOnCharger(say: (line: string) => void, start = () => awake(true), plugged = pluggedIn) {
  const failed = sayOnce(say, 'Could not keep this computer awake on the charger. Change its sleep settings so the app can reach it.');
  let drop: (() => void) | undefined;
  const hold = () => {
    const held = start();
    held.unref(); // it waits for this helper to end, so the helper must not wait for it
    (held.stdin as Socket | null | undefined)?.unref();
    drop = watch(held, () => {
      drop = undefined; // tried again at the next check
      failed();
    });
  };
  if (process.platform !== 'linux') return hold(); // macOS and the Windows script look at the charger themselves
  const check = () => {
    if (!plugged()) {
      drop?.();
      drop = undefined;
    } else if (!drop) hold();
  };
  check();
  (setInterval(check, chargerCheckSeconds * 1000) as unknown as NodeJS.Timeout).unref();
}
