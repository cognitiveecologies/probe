import { spawn, execFileSync } from 'node:child_process';
import { cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { answers, waitFor } from './launch.js';
import { PROBE_ROOT, type AppEntry } from './registry.js';

/**
 * A sandbox is a second copy of an app, run by the probe for the length of
 * one probe: the installed code, a fresh copy of the app's data, its own
 * port, and the guard in sandbox-guard.mjs loaded into the server. Inside it
 * the probe may save, so it can start a drill, answer it and reach the
 * summary — and none of it touches the real data.
 *
 * The copy is remade every run, so a sandbox always mirrors today's data and
 * nothing the probe did last time carries over.
 *
 * Demo data. With `mode: 'demo'` the sandbox copies `demo/<app>/`
 * instead of the app's real data: a dummy data set, seeded once through the
 * app's own imports, so screenshots show no personal material. `mode: 'seed'`
 * runs the app directly on that demo folder, with saving kept, so it can be
 * filled in (npm run demo -- <app>).
 */
export interface SandboxConfig {
  port: number;
  /** The app's real data folder, copied into the sandbox. */
  data: string;
  /** Names to leave out of the copy (e.g. backups). */
  exclude?: string[];
  /** Folder to run the server from (the installed runtime). */
  cwd: string;
  /** Command and arguments; "node" means this Node. {data} and {port} are filled in. */
  command: string[];
  /** Environment for the server. {data}, {port} and {demo} are filled in. Empty strings switch sibling links off. */
  env: Record<string, string>;
  /**
   * For apps that keep data in a folder beside their code (`../data` from the
   * server), with no setting to move it: the code in `cwd` is copied into the
   * sandbox (without node_modules, which is linked, and without .env, so no
   * keys travel) and run from there, so its own `data` folder is the sandbox's.
   */
  copyCode?: { exclude?: string[]; dataAt?: string };
  /** Names from the real data folder that a new demo folder starts with (e.g. downloaded models, never personal). */
  demoStart?: string[];
  /** Refuse to copy the real data: this app's sandbox runs on demo data only (pass --demo). */
  demoOnly?: boolean;
}

export type SandboxMode = 'copy' | 'demo' | 'seed';

export const SANDBOX_DIR = join(PROBE_ROOT, 'sandboxes');
export const DEMO_DIR = join(PROBE_ROOT, 'demo');
const GUARD = join(PROBE_ROOT, 'src', 'sandbox-guard.mjs');

const expand = (p: string) => resolve(p.replace(/^~(?=\/)/, homedir()));

/** Copies a data folder; SQLite databases go through `.backup` so a live database copies consistently. */
function copyData(src: string, dst: string, exclude: Set<string>): void {
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const name = entry.name;
    if (exclude.has(name) || /-(wal|shm|journal)$/.test(name) || name === '.DS_Store') continue;
    const from = join(src, name);
    const to = join(dst, name);
    if (entry.isDirectory()) copyData(from, to, exclude);
    else if (entry.isFile() && /\.(db|sqlite3?)$/i.test(name)) {
      if (to.includes("'")) throw new Error(`Cannot back up into a path containing a quote: ${to}`);
      execFileSync('sqlite3', ['-readonly', from, `.backup '${to}'`], { stdio: 'pipe' });
    } else if (entry.isFile() || entry.isSymbolicLink()) cpSync(from, to, { dereference: true });
  }
}

const CODE_SKIP = new Set(['node_modules', '.env', '.git', 'backups', '.DS_Store', '.claude']);

/** Copies an app's code (not its data, keys or node_modules) and links its node_modules. */
function copyCode(src: string, dst: string, dataAt: string, exclude: string[]): void {
  const skip = new Set([...CODE_SKIP, dataAt, ...exclude]);
  mkdirSync(dst, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (skip.has(entry.name) || /^\.env/.test(entry.name)) continue;
    rmSync(join(dst, entry.name), { recursive: true, force: true });
    cpSync(join(src, entry.name), join(dst, entry.name), { recursive: true, dereference: true });
  }
  const nm = join(dst, 'node_modules');
  rmSync(nm, { recursive: true, force: true });
  if (existsSync(join(src, 'node_modules'))) symlinkSync(join(src, 'node_modules'), nm);
}

export interface RunningSandbox {
  url: string;
  root: string;
  data: string;
  stop: () => void;
  /** What the guard stopped the server from doing, read from its log. */
  blocked: () => string[];
}

/** Where a sandbox's data lives under its root. */
const dataUnder = (cfg: SandboxConfig, root: string) => (cfg.copyCode ? join(root, 'app', cfg.copyCode.dataAt ?? 'data') : join(root, 'data'));

export const demoRoot = (app: AppEntry) => join(DEMO_DIR, app.id);
export const demoData = (app: AppEntry) => dataUnder(app.sandbox!, demoRoot(app));

export async function startSandbox(app: AppEntry, log: (s: string) => void, mode: SandboxMode = 'copy'): Promise<RunningSandbox> {
  const cfg = app.sandbox!;
  const url = `http://localhost:${cfg.port}`;
  if (await answers(url)) throw new Error(`Port ${cfg.port} is already in use; the sandbox needs it free.`);

  if (mode === 'copy' && cfg.demoOnly) throw new Error(`${app.name}'s sandbox runs on demo data only, because its real data is personal. Pass --demo (or --live to look without saving).`);
  // seed: run on the demo folder itself, so what is added stays. Otherwise a throwaway root.
  const root = mode === 'seed' ? demoRoot(app) : join(SANDBOX_DIR, app.id);
  const data = dataUnder(cfg, root);
  if (mode !== 'seed') rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  if (cfg.copyCode) {
    log(`  copying ${app.name}'s code (no data, keys or node_modules) into ${mode === 'seed' ? 'the demo folder' : 'the sandbox'}`);
    copyCode(expand(cfg.cwd), join(root, 'app'), cfg.copyCode.dataAt ?? 'data', cfg.copyCode.exclude ?? []);
  }

  if (mode === 'copy') {
    if (cfg.demoOnly) throw new Error(`${app.name}'s sandbox runs on demo data only, because its real data is personal. Pass --demo (or --live to look without saving).`);
    const src = expand(cfg.data);
    if (!existsSync(src)) throw new Error(`${app.name}'s data folder is not at ${src}.`);
    log(`  copying ${app.name}'s data into the sandbox`);
    copyData(src, data, new Set(cfg.exclude ?? []));
  } else if (mode === 'demo') {
    const src = demoData(app);
    if (!existsSync(src)) throw new Error(`${app.name} has no demo data yet (${src}). Seed it first: npm run demo -- ${app.id}`);
    log(`  copying ${app.name}'s DEMO data into the sandbox (no real data)`);
    copyData(src, data, new Set());
  } else if (!existsSync(data)) {
    mkdirSync(data, { recursive: true });
    const real = expand(cfg.data);
    for (const name of cfg.demoStart ?? []) {
      if (existsSync(join(real, name))) {
        log(`  new demo folder: starting it with ${name} from the real data folder`);
        cpSync(join(real, name), join(data, name), { recursive: true, dereference: true });
      }
    }
  }

  const fill = (v: string) => v.replaceAll('{data}', data).replaceAll('{port}', String(cfg.port)).replaceAll('{demo}', DEMO_DIR);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, fill(v)])),
    PROBE_SANDBOX_ROOT: root,
    PROBE_SANDBOX_PORT: String(cfg.port),
    NODE_OPTIONS: `--import ${pathToFileURL(GUARD).href}`,
  };
  const [cmd, ...args] = cfg.command.map(fill);
  const logPath = join(root, 'server.log');
  const out = createWriteStream(logPath, { flags: mode === 'seed' ? 'a' : 'w' });
  const cwd = cfg.copyCode ? join(root, 'app') : expand(cfg.cwd);
  const child = spawn(cmd === 'node' ? process.execPath : cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.pipe(out);
  child.stderr!.pipe(out);

  const stop = () => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  };
  const blocked = () => {
    try {
      return [...new Set(readFileSync(logPath, 'utf8').split('\n').filter((l) => l.startsWith('[probe-sandbox]')).map((l) => l.replace('[probe-sandbox] blocked ', '')))];
    } catch {
      return [];
    }
  };

  if (!(await waitFor(url, 60_000))) {
    stop();
    throw new Error(`The ${app.name} sandbox did not come up on ${url}. Its log: ${logPath}`);
  }
  log(`  sandbox running at ${url}`);
  return { url, root, data, stop, blocked };
}
