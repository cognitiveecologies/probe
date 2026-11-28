import { spawn, execSync, type ChildProcess } from 'node:child_process';
import { appFolder, type AppEntry } from './registry.js';

export async function answers(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function waitFor(url: string, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await answers(url)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

export interface Launched {
  /** How the app came to be running, for the log. */
  how: 'already-running' | 'service' | 'dev';
  /** Stops anything the probe started itself. A service it started stays up. */
  stop: () => void;
}

/**
 * Makes sure the app answers at its URL. If it isn't answering and the entry has a `start` command (for an app
 * you keep running as a background service), that command is run once and the service is left up. Otherwise a
 * `dev` command is started for the run and stopped again when the probe is done.
 */
export async function ensureRunning(app: AppEntry, log: (s: string) => void): Promise<Launched> {
  if (await answers(app.url)) return { how: 'already-running', stop: () => {} };

  if (app.start) {
    log(`${app.name} is not answering; running its start command`);
    try {
      execSync(app.start, { stdio: 'ignore', cwd: app.folder ? appFolder(app.folder) : undefined });
    } catch {
      throw new Error(`The start command for ${app.name} failed: ${app.start}`);
    }
    if (await waitFor(app.url, 90_000)) return { how: 'service', stop: () => {} };
    throw new Error(`${app.name} was started but ${app.url} still does not answer after 90s.`);
  }

  if (app.dev && app.folder) {
    log(`${app.name} is not answering; running "${app.dev}" in ${app.folder}`);
    const child: ChildProcess = spawn(app.dev, {
      cwd: appFolder(app.folder),
      shell: true,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, BROWSER: 'none' },
    });
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    };
    if (await waitFor(app.url, 120_000)) return { how: 'dev', stop };
    stop();
    throw new Error(`"${app.dev}" did not bring up ${app.url} within 120s.`);
  }

  throw new Error(`${app.name} is not running at ${app.url} and has no start or dev command in apps.json.`);
}
