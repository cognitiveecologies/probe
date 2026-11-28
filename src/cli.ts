import './env.js';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runAgent } from './agent.js';
import { ProbeBrowser } from './browser.js';
import { buildBrief } from './context.js';
import { ensureRunning } from './launch.js';
import { startSandbox } from './sandbox.js';
import { PROBE_ROOT, findApp, loadApps, type AppEntry } from './registry.js';
import { writeReport } from './report.js';
import type { RunState } from './tools.js';

const HELP = `probe: walk an app and capture portfolio screenshots

  npm run probe -- <app-id> [options]
  npm run probe -- --all [options]
  npm run probe -- --list

Options
  --shots <n>        most screenshots to take (default 10)
  --focus "<text>"   what to concentrate on this run
  --model <id>       default claude-opus-5-5
  --effort <level>   low | medium | high (default medium)
  --turns <n>        most agent turns (default 120)
  --live             probe the real app even when it has a sandbox (writes blocked)
  --demo             probe the sandbox on demo data (demo/<app>) instead of a copy of real data
  --allow-writes     let a live app save (only sensible on an app that already runs on a copy)
  --include-private  allow apps marked personal or sensitive in apps.json
  --out <dir>        default ./shots
`;

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

async function probeOne(app: AppEntry, o: { shots: number; focus?: string; model: string; effort: 'low' | 'medium' | 'high'; turns: number; allowWrites: boolean; live: boolean; demo: boolean; out: string }) {
  const log = (s: string) => console.log(s);
  const appDir = join(o.out, app.id);
  const outDir = join(appDir, stamp());
  mkdirSync(outDir, { recursive: true });

  log(`\n${app.name} — ${app.url}`);
  // An app with a sandbox is probed in it by default: a copy on copied data, where saving is safe.
  const useSandbox = !!app.sandbox && !o.live;
  if (o.demo && !useSandbox) throw new Error(`${app.name} has no sandbox in apps.json, so it cannot run on demo data.`);
  let target: AppEntry = app;
  let allowWrites = o.allowWrites;
  let stopApp: () => void;
  let sandboxBlocked: () => string[] = () => [];
  if (useSandbox) {
    const sb = await startSandbox(app, log, o.demo ? 'demo' : 'copy');
    target = { ...app, url: sb.url, sandboxed: true };
    allowWrites = true;
    stopApp = sb.stop;
    sandboxBlocked = sb.blocked;
    log(`  writes allowed inside the sandbox; the real ${app.name} is not touched`);
  } else {
    const launched = await ensureRunning(app, log);
    stopApp = launched.stop;
    log(`  running (${launched.how}); writes ${allowWrites ? 'ALLOWED' : 'blocked'}`);
  }

  const brief = await buildBrief(app);
  if (app.catalog && !brief.catalogSection) log(`  note: no "${app.catalog}" section in the catalog; working from the app's documents only`);

  const browser = new ProbeBrowser(target, { allowWrites });
  const state: RunState = { shots: [], viewport: 'desktop', scheme: 'light' };
  const started = new Date().toISOString();
  let res: Awaited<ReturnType<typeof runAgent>> = { turns: 0 };
  try {
    await browser.open();
    await browser.goto(app.url);
    res = await runAgent({ app: target, brief, browser, state, outDir, maxShots: o.shots, maxTurns: o.turns, model: o.model, effort: o.effort, focus: o.focus, log });
  } catch (e) {
    res = { ...res, error: (e as Error).message };
  } finally {
    await browser.close();
    stopApp();
  }

  const m = writeReport(outDir, app, state, {
    started,
    finished: new Date().toISOString(),
    model: o.model,
    writes: allowWrites ? 'allowed' : 'blocked',
    where: useSandbox ? (o.demo ? 'sandbox (demo data)' : 'sandbox') : 'live',
    sandbox_blocked: useSandbox ? sandboxBlocked() : undefined,
    turns: res.turns,
    error: res.error,
  });
  const latest = join(appDir, 'latest');
  rmSync(latest, { force: true });
  symlinkSync(outDir.split('/').pop()!, latest);

  if (res.error) log(`  ! ${res.error}`);
  if (m.run.sandbox_blocked?.length) log(`  the sandbox guard stopped ${m.run.sandbox_blocked.length} outside call(s): ${m.run.sandbox_blocked.slice(0, 5).join('; ')}`);
  const flagged = m.shots.filter((s) => s.privacy.contains_personal).length;
  log(`  ${m.shots.length} shots${flagged ? `, ${flagged} flagged for privacy` : ''} → ${join(outDir, 'index.html')}`);
  if (m.not_reached.length) log(`  not reached: ${m.not_reached.join(' | ')}`);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      list: { type: 'boolean' },
      all: { type: 'boolean' },
      shots: { type: 'string', default: '10' },
      focus: { type: 'string' },
      model: { type: 'string', default: 'claude-opus-5-5' },
      effort: { type: 'string', default: 'medium' },
      turns: { type: 'string', default: '120' },
      'allow-writes': { type: 'boolean' },
      live: { type: 'boolean' },
      demo: { type: 'boolean' },
      'include-private': { type: 'boolean' },
      out: { type: 'string', default: join(PROBE_ROOT, 'shots') },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help || (!values.list && !values.all && positionals.length === 0)) return console.log(HELP);

  const apps = loadApps();
  if (values.list) {
    for (const a of apps) console.log(`${a.id.padEnd(20)} ${a.name.padEnd(26)} ${a.url}${a.personal ? '  [personal]' : ''}${a.sensitive ? '  [sensitive]' : ''}${a.sandboxed ? '  [runs on a copy]' : ''}${a.sandbox ? `  [sandbox :${a.sandbox.port}]` : ''}${a.example ? '  [example]' : ''}`);
    return;
  }

  const isPrivate = (a: AppEntry) => a.personal || a.sensitive;
  let targets: AppEntry[];
  if (values.all) {
    targets = apps.filter((a) => !a.example && (values['include-private'] || !isPrivate(a)));
  } else {
    targets = positionals.map((id) => {
      const a = findApp(id);
      if (!a) throw new Error(`No app "${id}". Run with --list to see ids.`);
      if (isPrivate(a) && !values['include-private']) throw new Error(`${a.name} is marked ${a.personal ? 'personal' : 'sensitive'}; pass --include-private to probe it anyway.`);
      return a;
    });
  }

  const effort = values.effort as 'low' | 'medium' | 'high';
  for (const app of targets) {
    if (values['allow-writes'] && !app.sandboxed && (values.live || !app.sandbox)) console.log(`  warning: ${app.name} is not sandboxed and --allow-writes lets the probe change its real data.`);
    try {
      await probeOne(app, {
        shots: Number(values.shots),
        focus: values.focus,
        model: values.model!,
        effort,
        turns: Number(values.turns),
        allowWrites: !!values['allow-writes'],
        live: !!values.live,
        demo: !!values.demo,
        out: values.out!,
      });
    } catch (e) {
      console.error(`  ! ${app.name}: ${(e as Error).message}`);
    }
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
