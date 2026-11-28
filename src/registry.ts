import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import type { SandboxConfig } from './sandbox.js';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROBE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Where app folders (for README/CLAUDE.md and sandbox code) are looked up when an entry gives a relative `folder`.
 * Optional: unset, relative folders resolve from the probe's own folder.
 */
export const PROJECTS_DIR = process.env.PROBE_PROJECTS_DIR || PROBE_ROOT;
export const appFolder = (folder: string) => {
  const f = folder.replace(/^~(?=\/)/, homedir());
  return isAbsolute(f) ? f : resolve(PROJECTS_DIR, f);
};

export interface AppEntry {
  id: string;
  name: string;
  url: string;
  /** Local source folder, for its README.md and CLAUDE.md. Absolute, or relative to PROBE_PROJECTS_DIR. */
  folder: string | null;
  /** Heading of the app's section in the design-decisions catalog, if you keep one (PROBE_CATALOG). */
  catalog: string;
  /** Extra documents to read as facts about the app: local paths or http(s) URLs (e.g. a raw README). */
  docs?: string[];
  /** A shell command that starts a background service for the app (left running afterwards), if it isn't answering. */
  start?: string;
  /** A dev command started for the run and stopped after, run in `folder`. */
  dev?: string;
  kind: string;
  personal?: boolean;
  sensitive?: boolean;
  sandboxed?: boolean;
  /** An illustration in apps.example.json; skipped by --all. */
  example?: boolean;
  allowWrites?: string[];
  /** How to run a throwaway copy of the app on copied data (see sandbox.ts). */
  sandbox?: SandboxConfig;
  notes?: string;
}

/** apps.json if you have made one (it is gitignored), otherwise the shipped apps.example.json. */
export function appsFile(): string {
  const own = join(PROBE_ROOT, 'apps.json');
  return existsSync(own) ? own : join(PROBE_ROOT, 'apps.example.json');
}

export function loadApps(): AppEntry[] {
  const raw = JSON.parse(readFileSync(appsFile(), 'utf8')) as { apps: AppEntry[] };
  return raw.apps;
}

export function findApp(id: string): AppEntry | undefined {
  const needle = id.toLowerCase();
  return loadApps().find((a) => a.id === needle || a.name.toLowerCase() === needle);
}
