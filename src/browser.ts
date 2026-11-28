import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { AppEntry } from './registry.js';

/**
 * The probe's own browser: system Chrome, headless, a throwaway profile (no
 * cookies or storage from your own Chrome), service workers off.
 *
 * Safety, in layers, because these may be real apps with real data:
 * 1. Network: every POST/PUT/PATCH/DELETE is blocked unless the app's
 *    `allowWrites` patterns match it or `--allow-writes` was passed. Reading
 *    is free; saving, generating with Claude, syncing and deleting are not.
 * 2. Clicks: controls whose label reads as destructive or outward-facing are
 *    refused whatever the write setting.
 * 3. Navigation stays on the app's own origin.
 * The probe tells the agent about every block so it can choose another route.
 */

const DESTRUCTIVE =
  /\b(delete|remove|erase|discard|archive|trash|reset|wipe|clear (all|data|history)|sign ?out|log ?out|unsubscribe|revoke|disconnect|uninstall|pay|purchase|buy|checkout|publish|empty)\b/i;

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const DESKTOP = { width: 1440, height: 900 };
export const MOBILE = { width: 390, height: 844 };

export interface ElementRef {
  ref: string;
  role: string;
  label: string;
  inView: boolean;
}

export interface Snapshot {
  url: string;
  title: string;
  scroll: string;
  headings: string[];
  elements: ElementRef[];
  text: string;
}

export class ProbeBrowser {
  private browser!: Browser;
  private context!: BrowserContext;
  page!: Page;
  readonly origin: string;
  private blocked: string[] = [];
  private allowAll: boolean;
  private allow: RegExp[];

  constructor(private app: AppEntry, opts: { allowWrites: boolean }) {
    this.origin = new URL(app.url).origin;
    this.allowAll = opts.allowWrites;
    this.allow = (app.allowWrites ?? []).map((p) => new RegExp(p));
  }

  async open(): Promise<void> {
    this.browser = await chromium.launch({ channel: 'chrome', headless: true });
    this.context = await this.browser.newContext({
      viewport: DESKTOP,
      deviceScaleFactor: 2,
      serviceWorkers: 'block',
      acceptDownloads: false,
      reducedMotion: 'reduce',
      colorScheme: 'light',
    });
    // tsx compiles with keepNames, which wraps functions sent to page.evaluate in a __name() helper the page lacks.
    await this.context.addInitScript({ content: 'globalThis.__name = globalThis.__name || ((f) => f);' });
    await this.context.route('**/*', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const sameOrigin = url.origin === this.origin;
      if (req.isNavigationRequest() && req.frame() === this.page?.mainFrame() && !sameOrigin && !/^(about|data|blob):/.test(url.protocol)) {
        this.blocked.push(`navigation away to ${url.host}`);
        return route.abort('blockedbyclient');
      }
      if (!READ_METHODS.has(req.method())) {
        const path = url.pathname + url.search;
        const allowed = sameOrigin && (this.allowAll || this.allow.some((r) => r.test(path)));
        if (!allowed) {
          this.blocked.push(`${req.method()} ${sameOrigin ? path : url.host + path}`);
          return route.abort('blockedbyclient');
        }
      }
      return route.continue();
    });
    this.page = await this.context.newPage();
    this.page.on('dialog', (d) => d.dismiss().catch(() => {}));
    this.page.on('popup', (p) => p.close().catch(() => {}));
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
  }

  /** Blocks since the last call, for the agent's next tool result. */
  drainBlocked(): string[] {
    const b = this.blocked;
    this.blocked = [];
    return [...new Set(b)];
  }

  async settle(): Promise<void> {
    await this.page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
    await this.page.waitForLoadState('networkidle', { timeout: 4_000 }).catch(() => {});
    await this.page.waitForTimeout(500);
  }

  /** Paths starting with "/" are taken relative to the app's base path, so an app served under /name/ works too. */
  resolve(path: string): URL {
    if (/^https?:\/\//i.test(path)) return new URL(path);
    const base = new URL(this.app.url);
    const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname.replace(/[^/]*$/, '');
    if (path.startsWith('/') && !path.startsWith(basePath)) path = basePath + path.slice(1);
    return new URL(path, base.origin + basePath);
  }

  async goto(path: string): Promise<void> {
    const target = this.resolve(path);
    if (target.origin !== this.origin) throw new Error(`Only ${this.origin} is allowed; ${target.origin} is outside the app.`);
    await this.page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await this.settle();
    await this.waitOutSplash();
  }

  /** Some apps open on a launch image for a few seconds; wait until it no longer covers the page. */
  async waitOutSplash(maxMs = 10_000): Promise<void> {
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      const covered = await this.page
        .evaluate(() => {
          let e = document.elementFromPoint(innerWidth / 2, innerHeight / 2) as HTMLElement | null;
          for (; e; e = e.parentElement) {
            const name = `${e.id} ${typeof e.className === 'string' ? e.className : ''}`;
            if (/splash|launch|loading-screen|intro-screen/i.test(name)) return true;
          }
          return false;
        })
        .catch(() => false);
      if (!covered) return;
      await this.page.waitForTimeout(400);
    }
  }

  async wait(seconds: number): Promise<void> {
    await this.page.waitForTimeout(Math.min(10, Math.max(0.2, seconds)) * 1000);
  }

  private locator(ref: string) {
    return this.page.locator(`[data-probe-ref="${ref.replace(/"/g, '')}"]`).first();
  }

  async labelOf(ref: string): Promise<string> {
    const loc = this.locator(ref);
    if ((await loc.count()) === 0) throw new Error(`No element ${ref} on the page any more. Call look again for fresh refs.`);
    return loc.evaluate((el) => {
      const h = el as HTMLElement;
      return [h.getAttribute('aria-label'), h.innerText, h.getAttribute('title'), (h as HTMLInputElement).value].filter(Boolean).join(' ').slice(0, 200);
    });
  }

  async guardClick(ref: string): Promise<void> {
    const label = await this.labelOf(ref);
    if (DESTRUCTIVE.test(label)) throw new Error(`Refused: "${label.trim().slice(0, 80)}" looks destructive or outward-facing. The probe never presses those.`);
  }

  async click(ref: string): Promise<void> {
    await this.guardClick(ref);
    await this.locator(ref).click({ timeout: 6_000 });
    await this.settle();
  }

  async hover(ref: string): Promise<void> {
    await this.locator(ref).hover({ timeout: 6_000 });
    await this.page.waitForTimeout(400);
  }

  async type(ref: string, text: string, submit: boolean): Promise<void> {
    const loc = this.locator(ref);
    await loc.click({ timeout: 6_000 });
    await loc.fill(text, { timeout: 6_000 }).catch(async () => {
      await this.page.keyboard.type(text, { delay: 15 });
    });
    if (submit) await this.page.keyboard.press('Enter');
    await this.settle();
  }

  async press(key: string): Promise<void> {
    await this.page.keyboard.press(key);
    await this.settle();
  }

  async scroll(direction: 'down' | 'up' | 'top' | 'bottom', ref?: string): Promise<void> {
    if (ref) {
      await this.locator(ref).scrollIntoViewIfNeeded({ timeout: 6_000 });
    } else {
      await this.page.evaluate((dir) => {
        // Scroll whichever element actually scrolls: many app shells keep the body fixed.
        const candidates = [document.scrollingElement, ...document.querySelectorAll('main, [class*="scroll"], [class*="content"], section, div')]
          .filter((e): e is Element => !!e && e.scrollHeight > e.clientHeight + 40 && getComputedStyle(e).overflowY !== 'hidden');
        const el = candidates.sort((a, b) => b.clientHeight - a.clientHeight)[0] ?? document.scrollingElement!;
        const step = el.clientHeight * 0.8;
        if (dir === 'top') el.scrollTop = 0;
        else if (dir === 'bottom') el.scrollTop = el.scrollHeight;
        else el.scrollTop += dir === 'down' ? step : -step;
      }, direction);
    }
    await this.page.waitForTimeout(400);
  }

  async setViewport(kind: 'desktop' | 'mobile'): Promise<void> {
    await this.page.setViewportSize(kind === 'mobile' ? MOBILE : DESKTOP);
    await this.page.waitForTimeout(500);
  }

  async setColorScheme(scheme: 'light' | 'dark'): Promise<void> {
    await this.page.emulateMedia({ colorScheme: scheme });
    await this.page.waitForTimeout(400);
  }

  /** A small JPEG of the viewport for the agent to look at (not a portfolio shot). */
  async glance(): Promise<string> {
    const buf = await this.page.screenshot({ type: 'jpeg', quality: 55, scale: 'css', animations: 'disabled' });
    return buf.toString('base64');
  }

  /** A full-resolution PNG for the portfolio. */
  async capture(path: string, opts: { ref?: string; fullPage?: boolean }): Promise<void> {
    await this.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    await this.page.mouse.move(0, 0);
    // Hide the probe's own markers from the picture: they are attributes only, but keep focus rings away.
    if (opts.ref) {
      await this.locator(opts.ref).screenshot({ path, animations: 'disabled', timeout: 10_000 });
    } else {
      await this.page.screenshot({ path, fullPage: !!opts.fullPage, animations: 'disabled' });
    }
  }

  async snapshot(maxText = 2500): Promise<Snapshot> {
    return this.page.evaluate((maxText) => {
      document.querySelectorAll('[data-probe-ref]').forEach((e) => e.removeAttribute('data-probe-ref'));
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const s = getComputedStyle(el);
        return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
      };
      const inView = (el: Element) => {
        const r = el.getBoundingClientRect();
        return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
      };
      const SEL =
        'a[href],button,input,textarea,select,summary,[role=button],[role=tab],[role=link],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=slider],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
      const picked = new Set<Element>(document.querySelectorAll(SEL));
      let n = 0;
      for (const el of document.body.querySelectorAll('*')) {
        if (++n > 6000) break;
        if (picked.has(el)) continue;
        const parent = el.parentElement;
        if (getComputedStyle(el).cursor === 'pointer' && !(parent && getComputedStyle(parent).cursor === 'pointer')) picked.add(el);
      }
      const elements: { ref: string; role: string; label: string; inView: boolean }[] = [];
      let i = 0;
      for (const el of picked) {
        if (!visible(el)) continue;
        if (el.closest('[aria-hidden="true"]')) continue;
        const h = el as HTMLElement;
        const role = h.getAttribute('role') ?? (h instanceof HTMLInputElement ? `input:${h.type}` : h.tagName.toLowerCase());
        const img = h.querySelector('img[alt]')?.getAttribute('alt');
        const label = [
          h.getAttribute('aria-label'),
          h.innerText?.replace(/\s+/g, ' ').trim().slice(0, 90),
          (h as HTMLInputElement).placeholder,
          h.getAttribute('title'),
          img,
          h instanceof HTMLInputElement && h.type !== 'password' ? h.value?.slice(0, 40) : '',
        ].find((x) => x && x.trim()) ?? '';
        const ref = `e${++i}`;
        h.setAttribute('data-probe-ref', ref);
        elements.push({ ref, role, label: label.trim(), inView: inView(el) });
        if (i >= 220) break;
      }
      const headings = [...document.querySelectorAll('h1,h2,h3')].filter(visible).map((h) => `${h.tagName.toLowerCase()}: ${(h as HTMLElement).innerText.replace(/\s+/g, ' ').trim().slice(0, 100)}`).slice(0, 40);
      const se = document.scrollingElement!;
      return {
        url: location.pathname + location.search + location.hash,
        title: document.title,
        scroll: `${Math.round(se.scrollTop)} of ${Math.max(0, se.scrollHeight - se.clientHeight)}`,
        headings,
        elements,
        text: (document.body.innerText ?? '').replace(/\n{3,}/g, '\n\n').slice(0, maxText),
      };
    }, maxText);
  }
}

export function formatSnapshot(s: Snapshot): string {
  const els = s.elements.map((e) => `  ${e.ref} ${e.role} "${e.label}"${e.inView ? '' : ' (off-screen)'}`).join('\n');
  return [
    `Page: ${s.title} — ${s.url}  (scrolled ${s.scroll}px)`,
    s.headings.length ? `Headings:\n  ${s.headings.join('\n  ')}` : 'Headings: none',
    `Interactive elements:\n${els || '  none found'}`,
    `Visible text (trimmed):\n${s.text}`,
  ].join('\n\n');
}
