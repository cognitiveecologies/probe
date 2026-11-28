# Probe

Probe walks through a web app in its own headless browser, with a Claude agent at the
controls, and captures the screenshots a portfolio needs: the functions the app exists for,
and the design decisions you can see on screen. Each run leaves a folder of full-resolution
PNGs, a `manifest.json` with titles, captions and privacy flags, and a contact sheet
(`index.html`) to review them in.

The screenshots below came from a run against the public
[Verbio](https://cognitiveecologies.github.io/verbio/) site:

```bash
npm run probe -- verbio --shots 4 --effort low --model claude-sonnet-5-5 \
  --focus "1) a conjugation drill mid-answer; 2) the colour system for tenses; 3) a level with its scaffold."
```

![A drill mid-answer, captured by the probe](docs/screenshots/verbio-drill.png)

![The shared tense colour key, captured by the probe](docs/screenshots/verbio-colour-key.png)

The run took 13 agent turns. Its contact sheet lists each shot with the agent's draft
caption, the feature shown, a privacy flag, and what it could not reach (here, later levels,
because a fresh browser starts with no progress):

![The run's contact sheet](docs/screenshots/contact-sheet.png)

## Features

- **An agent with a small, safe toolset**: look, go, click, hover, type, press, scroll,
  wait, set_view (desktop/mobile, light/dark), capture and finish. It writes a ranked shot
  list from the brief, then goes looking for each item.
- **A brief built from what you already have**: the app's README and CLAUDE.md, any extra
  documents you list (local paths or URLs), and optionally your own design-decisions
  catalog and decision records.
- **Writes blocked by default**: every POST/PUT/PATCH/DELETE is refused unless you allow
  it, so a probe can't save, generate, sync or delete in a live app.
- **Destructive buttons refused** whatever the write setting (delete, reset, sign out,
  publish, pay…), and navigation stays on the app's own origin.
- **Sandboxes** for screens that only appear after saving (a finished drill, a summary):
  the probe copies the app's data, runs a second copy of the app on it, and lets the agent
  save there.
- **Captions are marked as drafts.** Titles and captions are written by the agent and
  labelled unreviewed. The only words a shot can attribute to you are exact quotations from
  your own catalog, each checked word for word; anything else is dropped and listed.
- **Privacy flags** on every shot (names, health, money, journal text…). Flagged shots get
  an orange border on the contact sheet.
- `npm run snap` takes a scripted screenshot with no agent and no Claude usage.

## How it works

| Path | What |
|---|---|
| `apps.example.json` | Example apps: two public sites and an illustrative local app with a sandbox. Copy it to `apps.json` (gitignored) for your own. |
| `src/registry.ts` | Loads `apps.json`, or the example if you have none |
| `src/context.ts` | Builds the brief; checks quotes against the catalog |
| `src/browser.ts` | The browser, the write/destructive/navigation guards, page snapshots |
| `src/tools.ts` | The agent's tools |
| `src/agent.ts` | The agent's instructions and the run loop (Claude Agent SDK) |
| `src/report.ts` | `manifest.json` and the contact sheet |
| `src/launch.ts` | Starts an app that isn't answering (a `start` or `dev` command) |
| `src/sandbox.ts` | Copies an app's data and runs a throwaway copy of the app on it |
| `src/sandbox-guard.mjs` | Loaded into a sandboxed server: no network but its own port and Anthropic, no writes outside the sandbox |
| `src/snap.ts` | A scripted screenshot with no agent |

### Sandboxes

Give an app a `sandbox` block (see `my-local-app` in `apps.example.json`): the data folder
to copy, the folder to run the server from, the command, and the environment that points
the app at `{data}` and `{port}`. Empty strings switch links to other services off. The
probe copies the data into `sandboxes/<app>/` (SQLite databases through `sqlite3 .backup`,
so a live database copies cleanly), starts the copy on its own port, probes it with saving
allowed, then stops it. The copy is remade every run; the real app keeps running untouched.

The guard (`src/sandbox-guard.mjs`) is loaded into the sandboxed server with
`node --import`. It refuses any network connection except the sandbox's own port and
Anthropic, and any file write outside the sandbox folder and the temp folders. What it
stopped is listed in the run's manifest (`sandbox_blocked`) and in `sandboxes/<app>/server.log`.
Use a command that keeps the server in one Node process (for example
`node --import tsx server/index.ts`) so the guard covers it.

`--demo` probes the sandbox on a demo data set in `demo/<app>/` instead of a copy of real
data; `npm run demo -- <app>` runs the app on that folder so you can fill it through the
app's own screens.

### The optional catalog and decision records

- `PROBE_CATALOG`: a Markdown file with one `#### App name` section per app (the entry's
  `catalog` field names it). Text inside quotation marks counts as your own words; the
  rest is summary. If it has a `## Part 2` with `### 1. Principle` headings, those are given
  to the agent as cross-cutting principles.
- `PROBE_DECISIONS_DIR`: a folder of YAML decision records (`id`, `title`, `decision`,
  `implementation.where`). Records whose `where` names the app are listed in the brief so
  shots can cite them.
- `PROBE_PROJECTS_DIR`: where relative `folder` paths in `apps.json` are resolved.

Without any of these the probe works from the app's documents and what it sees.

## Run it

Needs Node 22 or later and Google Chrome (Playwright drives the installed Chrome).

```bash
npm install
npm run probe -- --list                  # the apps it knows
npm run probe -- verbio --shots 6        # one app
npm run probe -- verbio harf             # several
npm run probe -- --all                   # every app except personal, sensitive and example ones
```

| Option | |
|---|---|
| `--shots <n>` | most screenshots to take (default 10) |
| `--focus "<text>"` | what to concentrate on |
| `--model <id>`, `--effort low\|medium\|high`, `--turns <n>` | agent settings |
| `--live` | probe the real app even when it has a sandbox (writes blocked) |
| `--demo` | probe the sandbox on demo data |
| `--allow-writes` | let a live app save (only for an app that already runs on a copy) |
| `--include-private` | allow apps marked personal or sensitive |
| `--out <dir>` | default `./shots` |

Shots land in `shots/<app>/<date-time>/`, with `shots/<app>/latest` pointing at the newest
run. Open its `index.html`. `shots/`, `sandboxes/` and `demo/` are gitignored.

A short run like the one above takes a dozen turns; a thorough one with a sandbox can take 40 to 90.

## Claude

The agent runs through the Claude Agent SDK, which uses the
[Claude Code](https://docs.claude.com/en/docs/claude-code) CLI. You need either:

- Claude Code installed and signed in (it uses that subscription). By default the probe
  withholds `ANTHROPIC_API_KEY` and stops a run that would bill an API key, or
- `ANTHROPIC_API_KEY` set, together with `PROBE_ALLOW_API_KEY=1` to let it through.

## Tests

There are no unit tests; CI runs the typecheck.

```bash
npm run typecheck
```

## License

MIT
