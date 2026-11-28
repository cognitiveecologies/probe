import './env.js';
import { rmSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { findApp } from './registry.js';
import { demoData, demoRoot, startSandbox } from './sandbox.js';

/**
 * npm run demo -- <app-id> [--reset]
 *
 * Runs a sandboxed copy of the app directly on its demo folder
 * (probe/demo/<app>), so dummy material can be added through the app's own
 * screens and imports and stays for later probe runs (`--demo`). The guard is
 * loaded as in any sandbox: no network but its own port and Anthropic, and no
 * writes outside the demo folder. Stop it with Ctrl-C.
 */
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { reset: { type: 'boolean' } } });
  const id = positionals[0];
  if (!id) return console.log('npm run demo -- <app-id> [--reset]');
  const app = findApp(id);
  if (!app) throw new Error(`No app "${id}".`);
  if (!app.sandbox) throw new Error(`${app.name} has no sandbox block in apps.json.`);
  if (values.reset) {
    rmSync(demoRoot(app), { recursive: true, force: true });
    console.log(`  cleared ${demoRoot(app)}`);
  }
  const sb = await startSandbox(app, (s) => console.log(s), 'seed');
  console.log(`  ${app.name} on DEMO data: ${sb.url}\n  demo data: ${demoData(app)}\n  server log: ${sb.root}/server.log\n  Ctrl-C to stop.`);
  const stop = () => {
    sb.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  setInterval(() => {}, 1 << 30);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
