import { join } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { formatSnapshot, type ProbeBrowser } from './browser.js';
import { isUserQuote } from './context.js';

export interface Shot {
  n: number;
  file: string;
  title: string;
  feature: string;
  caption: string;
  design_decisions: string[];
  user_words: string[];
  /** Quotes the agent offered that were not found word for word in the catalog. */
  user_words_dropped: string[];
  url: string;
  viewport: 'desktop' | 'mobile';
  color_scheme: 'light' | 'dark';
  crop: 'viewport' | 'element' | 'full-page';
  privacy: { contains_personal: boolean; note: string };
  provenance: 'ai-drafted-unreviewed';
  review: 'pending';
}

export interface RunState {
  shots: Shot[];
  finished?: { summary: string; not_reached: string[] };
  viewport: 'desktop' | 'mobile';
  scheme: 'light' | 'dark';
}

export const TOOL_NAMES = ['look', 'go', 'click', 'hover', 'type', 'wait', 'press','scroll', 'set_view', 'capture', 'finish'] as const;

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'shot';

export function probeServer(b: ProbeBrowser, state: RunState, opts: { outDir: string; maxShots: number; catalogText: string }) {
  /** Every action reports what changed, plus anything the safety layer stopped. */
  async function after(action: string): Promise<ReturnType<typeof text>> {
    const blocked = b.drainBlocked();
    const snap = await b.snapshot(1200);
    const note = blocked.length
      ? `\n\nBlocked by the probe (writes and leaving the app are not allowed): ${blocked.join('; ')}. The app may show an error for this; take a different route if so.`
      : '';
    return text(`${action}${note}\n\n${formatSnapshot(snap)}`);
  }

  async function guarded(action: () => Promise<void>, label: string) {
    try {
      await action();
      return await after(label);
    } catch (e) {
      return { ...text(`Could not ${label.toLowerCase()}: ${(e as Error).message.split('\n')[0]}`), isError: true };
    }
  }

  const tools = [
    tool(
      'look',
      'See the current screen: a small image of the viewport plus the page outline, its interactive elements (with refs like e12 for click/type/hover) and visible text. Call this whenever you need fresh refs or want to judge what a screen looks like.',
      {},
      async () => {
        const blocked = b.drainBlocked();
        const [img, snap] = await Promise.all([b.glance(), b.snapshot()]);
        return {
          content: [
            { type: 'image' as const, data: img, mimeType: 'image/jpeg' },
            { type: 'text' as const, text: (blocked.length ? `Blocked since last action: ${blocked.join('; ')}\n\n` : '') + formatSnapshot(snap) },
          ],
        };
      },
    ),
    tool('go', 'Open a path inside the app, e.g. "/" or "/review". Only the app\'s own address is allowed.', { path: z.string() }, async ({ path }) =>
      guarded(() => b.goto(path), `Opened ${path}`),
    ),
    tool('click', 'Click an element by its ref from the latest look. Destructive controls (delete, reset, sign out, publish…) are refused.', { ref: z.string() }, async ({ ref }) =>
      guarded(() => b.click(ref), `Clicked ${ref}`),
    ),
    tool('hover', 'Hover an element by ref, to reveal tooltips or hover states.', { ref: z.string() }, async ({ ref }) =>
      guarded(() => b.hover(ref), `Hovered ${ref}`),
    ),
    tool(
      'type',
      'Type into a field by ref. Use plausible, neutral demo text (never personal details). submit=true presses Enter afterwards; remember saving is blocked, so prefer showing a filled-in field over submitting.',
      { ref: z.string(), text: z.string(), submit: z.boolean().default(false) },
      async ({ ref, text: t, submit }) => guarded(() => b.type(ref, t, submit), `Typed into ${ref}`),
    ),
    tool('wait', 'Wait a few seconds (max 10) for an animation, a slow screen or a timed reveal to finish.', { seconds: z.number() }, async ({ seconds }) =>
      guarded(() => b.wait(seconds), `Waited ${seconds}s`),
    ),
    tool('press','Press a key, e.g. "Escape", "Tab", "ArrowRight", "Space".', { key: z.string() }, async ({ key }) =>
      guarded(() => b.press(key), `Pressed ${key}`),
    ),
    tool(
      'scroll',
      'Scroll the main content: down/up by most of a screen, or to top/bottom. Pass ref instead to bring a specific element into view.',
      { direction: z.enum(['down', 'up', 'top', 'bottom']).default('down'), ref: z.string().optional() },
      async ({ direction, ref }) => guarded(() => b.scroll(direction, ref), `Scrolled ${ref ?? direction}`),
    ),
    tool(
      'set_view',
      'Switch the viewport (desktop 1440×900 or mobile 390×844) and/or colour scheme (light/dark), e.g. to show a dark theme or the phone layout.',
      { viewport: z.enum(['desktop', 'mobile']).optional(), color_scheme: z.enum(['light', 'dark']).optional() },
      async ({ viewport, color_scheme }) =>
        guarded(async () => {
          if (viewport) { await b.setViewport(viewport); state.viewport = viewport; }
          if (color_scheme) { await b.setColorScheme(color_scheme); state.scheme = color_scheme; }
        }, `View is now ${state.viewport}, ${state.scheme}`),
    ),
    tool(
      'capture',
      'Save the current screen as a portfolio screenshot (full resolution). Only capture when the screen clearly shows a feature from your shot list. ' +
        'caption: one or two plain sentences on what the screen shows and which design choice it makes visible — descriptive, no promotional language, no "seamless/powerful/intuitive", and never presented as the user\'s own words. ' +
        'user_words: optional, exact quotations copied from the catalog\'s quotation marks only; anything not found word for word is dropped. ' +
        'privacy: say whether real people\'s names, students, health, money, private journaling or other personal content is legible.',
      {
        title: z.string().describe('Short title, e.g. "Typed recall with first-letter cue"'),
        feature: z.string().describe('The learning function or feature shown'),
        caption: z.string(),
        design_decisions: z.array(z.string()).describe('Catalog principle titles and/or decision ids (e.g. D-001) from the brief that this screen evidences; empty if the brief has none'),
        user_words: z.array(z.string()).default([]),
        crop: z.enum(['viewport', 'element', 'full-page']).default('viewport'),
        ref: z.string().optional().describe('Element ref when crop is "element"'),
        contains_personal: z.boolean(),
        privacy_note: z.string().describe('What personal content is visible, or "none"'),
      },
      async (a) => {
        if (state.shots.length >= opts.maxShots) return { ...text(`Shot limit (${opts.maxShots}) reached. Call finish.`), isError: true };
        const n = state.shots.length + 1;
        const file = `${String(n).padStart(2, '0')}-${slug(a.title)}.png`;
        try {
          await b.capture(join(opts.outDir, file), { ref: a.crop === 'element' ? a.ref : undefined, fullPage: a.crop === 'full-page' });
        } catch (e) {
          return { ...text(`Capture failed: ${(e as Error).message.split('\n')[0]}`), isError: true };
        }
        const kept = a.user_words.filter((q) => isUserQuote(q, opts.catalogText));
        const dropped = a.user_words.filter((q) => !kept.includes(q));
        state.shots.push({
          n,
          file,
          title: a.title,
          feature: a.feature,
          caption: a.caption,
          design_decisions: a.design_decisions,
          user_words: kept,
          user_words_dropped: dropped,
          url: (await b.snapshot(0)).url,
          viewport: state.viewport,
          color_scheme: state.scheme,
          crop: a.crop,
          privacy: { contains_personal: a.contains_personal, note: a.privacy_note },
          provenance: 'ai-drafted-unreviewed',
          review: 'pending',
        });
        const dropNote = dropped.length ? ` Dropped ${dropped.length} quote(s) not found word for word in the catalog.` : '';
        return text(`Saved ${file} (${n} of ${opts.maxShots}).${dropNote}`);
      },
    ),
    tool(
      'finish',
      'End the probe. summary: two or three plain sentences on what the set of shots covers. not_reached: features from the shot list you could not show, each with the reason (e.g. "needs saving, which is blocked", "no data in this app yet").',
      { summary: z.string(), not_reached: z.array(z.string()).default([]) },
      async (a) => {
        state.finished = a;
        return text('Done. Stop now.');
      },
    ),
  ];

  return createSdkMcpServer({ name: 'probe', version: '0.1.0', tools });
}
