import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { appFolder, type AppEntry } from './registry.js';

/**
 * Everything the probe reads about an app before it opens it. All of it is optional.
 *
 * Two kinds of source, kept apart:
 * - The user's own words: only the text inside quotation marks in a design-decisions catalog (PROBE_CATALOG, a
 *   Markdown file with one `#### App name` section per app). These are the only thing a caption may quote, and
 *   every quote is checked against `catalogText`.
 * - Condensed sources: the README, CLAUDE.md, any `docs` the entry lists, and the catalog's own summary lines.
 *   Facts to look for, never quotable as the user's words.
 *
 * Decision records (PROBE_DECISIONS_DIR): a folder of YAML files with `id`, `title`, `decision` and
 * `implementation.where`; those whose `where` names the app are listed in the brief, so shots can cite them.
 */
export interface AppBrief {
  catalogSection: string;
  /** The whole catalog, for checking that a quote is really the user's. */
  catalogText: string;
  principles: string[];
  decisions: { id: string; title: string; decision: string; where: string }[];
  docs: { name: string; text: string }[];
}

const CATALOG = process.env.PROBE_CATALOG ?? '';
const DECISIONS = process.env.PROBE_DECISIONS_DIR ?? '';
const DOC_LIMIT = 9000;

function read(path: string): string {
  return path && existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/** The `#### <name>…` section, up to the next heading of the same or higher level. */
export function catalogSection(catalog: string, heading: string): string {
  const lines = catalog.split('\n');
  const start = lines.findIndex((l) => /^#{3,4} /.test(l) && l.replace(/^#+\s*/, '').toLowerCase().startsWith(heading.toLowerCase()));
  if (start === -1) return '';
  const level = lines[start].match(/^#+/)![0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start, end).join('\n').trim();
}

function principleTitles(catalog: string): string[] {
  const part2 = catalog.split(/^## Part 2/m)[1]?.split(/^## Part 3/m)[0] ?? '';
  return [...part2.matchAll(/^### (\d+\. .+)$/gm)].map((m) => m[1].trim());
}

/** Decision records whose implementation names this app. */
function decisionsFor(app: AppEntry): AppBrief['decisions'] {
  if (!DECISIONS || !existsSync(DECISIONS)) return [];
  const names = [app.name, app.catalog].filter(Boolean).map((n) => n.toLowerCase());
  const out: AppBrief['decisions'] = [];
  for (const file of readdirSync(DECISIONS).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    try {
      const d = YAML.parse(readFileSync(join(DECISIONS, file), 'utf8'));
      const where = String(d?.implementation?.where ?? '');
      if (names.some((n) => where.toLowerCase().includes(n))) {
        out.push({ id: d.id, title: d.title, decision: String(d.decision).trim(), where });
      }
    } catch {
      /* a malformed record is skipped */
    }
  }
  return out;
}

const clip = (text: string) => (text.length > DOC_LIMIT ? text.slice(0, DOC_LIMIT) + '\n…[truncated]' : text);

async function docsFor(app: AppEntry): Promise<AppBrief['docs']> {
  const docs: AppBrief['docs'] = [];
  if (app.folder) {
    const dir = appFolder(app.folder);
    for (const name of ['README.md', 'CLAUDE.md']) {
      const text = read(join(dir, name));
      if (text) docs.push({ name, text: clip(text) });
    }
  }
  for (const src of app.docs ?? []) {
    let text = '';
    if (/^https?:\/\//.test(src)) {
      try {
        const res = await fetch(src, { signal: AbortSignal.timeout(10_000) });
        if (res.ok) text = await res.text();
      } catch {
        /* unreachable: work without it */
      }
    } else text = read(appFolder(src));
    if (text) docs.push({ name: src.split('/').pop() || src, text: clip(text) });
  }
  return docs;
}

export async function buildBrief(app: AppEntry): Promise<AppBrief> {
  const catalogText = read(CATALOG);
  return {
    catalogSection: app.catalog ? catalogSection(catalogText, app.catalog) : '',
    catalogText,
    principles: principleTitles(catalogText),
    decisions: decisionsFor(app),
    docs: await docsFor(app),
  };
}

const norm = (s: string) =>
  s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[…]/g, '...').replace(/\s+/g, ' ').trim().toLowerCase();

/** The catalog's quoted spans: the user's words, as opposed to its summary prose. */
function quotedSpans(catalogText: string): string[] {
  const text = norm(catalogText);
  return [...text.matchAll(/"([^"]{8,})"/g)].map((m) => m[1]);
}

/** True when `quote` appears word for word inside one quotation in the catalog. */
export function isUserQuote(quote: string, catalogText: string): boolean {
  const q = norm(quote).replace(/^["']+|["']+$/g, '').replace(/^\.\.\.\s*|\s*\.\.\.$/g, '');
  if (q.length < 8) return false;
  return quotedSpans(catalogText).some((span) => span.includes(q));
}
