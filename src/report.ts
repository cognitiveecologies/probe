import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppEntry } from './registry.js';
import type { RunState } from './tools.js';

export interface Manifest {
  app: { id: string; name: string; url: string };
  run: { started: string; finished: string; model: string; writes: 'blocked' | 'allowed'; where: 'sandbox' | 'sandbox (demo data)' | 'live'; sandbox_blocked?: string[]; turns: number; error?: string };
  provenance_note: string;
  summary: string;
  not_reached: string[];
  shots: RunState['shots'];
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function writeReport(outDir: string, app: AppEntry, state: RunState, run: Manifest['run']): Manifest {
  const manifest: Manifest = {
    app: { id: app.id, name: app.name, url: app.url },
    run,
    provenance_note:
      'Titles, captions and the design-decision links were drafted by the probe (Claude) and are unreviewed. Only user_words are the user\'s own, each checked word for word against their design-decisions catalog.',
    summary: state.finished?.summary ?? '',
    not_reached: state.finished?.not_reached ?? [],
    shots: state.shots,
  };
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(outDir, 'index.html'), contactSheet(manifest));
  return manifest;
}

function contactSheet(m: Manifest): string {
  const cards = m.shots
    .map(
      (s) => `
    <figure class="shot${s.privacy.contains_personal ? ' flagged' : ''}">
      <a href="${esc(s.file)}"><img src="${esc(s.file)}" alt="${esc(s.title)}" loading="lazy"></a>
      <figcaption>
        <p class="kicker">${String(s.n).padStart(2, '0')} · ${esc(s.feature)}${s.viewport === 'mobile' ? ' · phone' : ''}${s.color_scheme === 'dark' ? ' · dark' : ''}</p>
        <h2>${esc(s.title)}</h2>
        <p>${esc(s.caption)}</p>
        ${s.user_words.map((q) => `<blockquote>“${esc(q)}”</blockquote>`).join('')}
        ${s.design_decisions.length ? `<p class="tags">${s.design_decisions.map((d) => `<span>${esc(d)}</span>`).join('')}</p>` : ''}
        ${s.privacy.contains_personal ? `<p class="flag"><b>Check before use:</b> ${esc(s.privacy.note)}</p>` : ''}
        <p class="meta">${esc(s.url)}</p>
      </figcaption>
    </figure>`,
    )
    .join('');
  const missed = m.not_reached.length ? `<section class="missed"><h2>Not reached</h2><ul>${m.not_reached.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></section>` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(m.app.name)} shots</title>
<style>
  :root { --bg:#f2efe6; --ink:#1c2a22; --ink-2:#4a5a50; --rule:#d8d2c2; --accent:#4f6b45; --gold:#94741f; --card:#faf8f2; --flag:#8a4b1f; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0e1512; --ink:#ebe7da; --ink-2:#a9ab9f; --rule:#2a332e; --accent:#7f9f73; --gold:#d1b378; --card:#141c18; --flag:#e0a070; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.55 -apple-system, system-ui, sans-serif; }
  main { max-width: 1240px; margin: 0 auto; padding: 48px 16px 80px; }
  h1, h2 { font-family: "Iowan Old Style", "Palatino", Georgia, serif; font-weight: 500; }
  h1 { font-size: clamp(32px, 4vw, 48px); margin: 0 0 8px; }
  .lede { color: var(--ink-2); max-width: 70ch; margin: 0 0 8px; }
  .note { font-size: 13px; color: var(--ink-2); max-width: 70ch; border-left: 2px solid var(--gold); padding-left: 12px; margin: 16px 0 40px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 520px), 1fr)); gap: 28px; }
  .shot { margin: 0; background: var(--card); border: 1px solid var(--rule); }
  .shot.flagged { border-color: var(--flag); }
  .shot img { display: block; width: 100%; height: auto; border-bottom: 1px solid var(--rule); }
  figcaption { padding: 16px 18px 18px; }
  .kicker { font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: var(--accent); margin: 0 0 4px; }
  figcaption h2 { font-size: 22px; margin: 0 0 6px; }
  figcaption p { margin: 0 0 8px; }
  blockquote { margin: 8px 0; padding-left: 12px; border-left: 2px solid var(--accent); font-family: "Iowan Old Style", Georgia, serif; }
  .tags { display: flex; flex-wrap: wrap; gap: 6px; }
  .tags span { font-size: 12px; border: 1px solid var(--rule); padding: 1px 8px; color: var(--ink-2); }
  .flag { color: var(--flag); font-size: 14px; }
  .meta { font: 12px ui-monospace, monospace; color: var(--ink-2); }
  .missed { margin-top: 48px; color: var(--ink-2); }
</style>
</head>
<body>
<main>
  <h1>${esc(m.app.name)}</h1>
  <p class="lede">${esc(m.summary || 'Probe run.')}</p>
  <p class="note">${esc(m.provenance_note)} ${m.shots.length} shots · ${esc(m.run.finished.slice(0, 16).replace('T', ' '))} · ${m.run.where === 'sandbox' ? 'probed in a sandbox copy of the data' : `writes ${m.run.writes}`}.</p>
  <div class="grid">${cards}</div>
  ${missed}
</main>
</body>
</html>
`;
}
