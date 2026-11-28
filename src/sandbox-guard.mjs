/**
 * Loaded into a sandboxed app's server with `node --import`. It is the
 * backstop behind the sandbox's settings: even if an app has a default path
 * or a sibling-app address the probe did not know about, the server cannot
 *
 *  - open a network connection anywhere except its own port and Anthropic
 *    (so no sibling apps on this machine, no third-party sync services, and
 *    not the real copy of the app itself), or
 *  - write a file outside the sandbox folder and the system temp folders.
 *
 * Blocked attempts are printed to stderr with a "[probe-sandbox]" prefix and
 * fail as ordinary errors, so the app degrades the way it does when a
 * sibling is down. SQLite files opened natively are not seen here; the
 * sandbox's environment points every database at the copy.
 *
 * NODE_OPTIONS is removed once this has loaded, so subprocesses (the Claude
 * Code CLI that the apps' AI features run) start without it.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const ROOT = process.env.PROBE_SANDBOX_ROOT ? path.resolve(process.env.PROBE_SANDBOX_ROOT) : null;
const OWN_PORT = Number(process.env.PROBE_SANDBOX_PORT);
delete process.env.NODE_OPTIONS;

if (ROOT) {
  const say = (msg) => process.stderr.write(`[probe-sandbox] blocked ${msg}\n`);

  /* ---------------- network ---------------- */
  const LOCAL = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '']);
  const ANTHROPIC = /(^|\.)(anthropic\.com|claude\.ai|claude\.com)$/i;
  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = args[0];
    let opts = Array.isArray(first) ? first[0] : first;
    if (typeof opts === 'number' || typeof opts === 'string') opts = typeof opts === 'number' ? { port: opts, host: typeof args[1] === 'string' ? args[1] : 'localhost' } : { path: opts };
    if (opts && typeof opts === 'object' && !opts.path) {
      const host = String(opts.host ?? opts.hostname ?? 'localhost').replace(/^\[|\]$/g, '');
      const port = Number(opts.port);
      const ok = (LOCAL.has(host) && port === OWN_PORT) || ANTHROPIC.test(host) || ANTHROPIC.test(String(opts.servername ?? ''));
      if (!ok) {
        say(`connection to ${host}:${port}`);
        const err = Object.assign(new Error(`probe sandbox: connection to ${host}:${port} is not allowed`), { code: 'ECONNREFUSED' });
        process.nextTick(() => this.destroy(err));
        return this;
      }
    }
    return origConnect.apply(this, args);
  };

  /* ---------------- files ---------------- */
  const roots = [ROOT, os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders', '/dev'].map((p) => path.resolve(p));
  const realish = (p) => {
    const abs = path.resolve(String(p instanceof URL ? p.pathname : p));
    try { return fs.realpathSync.native(path.dirname(abs)) + path.sep + path.basename(abs); } catch { return abs; }
  };
  const allowed = (p) => {
    if (typeof p === 'number') return true; // already-open descriptor
    const r = realish(p);
    return roots.some((root) => r === root || r.startsWith(root + path.sep));
  };
  const check = (name, p) => {
    if (!allowed(p)) {
      say(`${name} ${p}`);
      throw Object.assign(new Error(`probe sandbox: writing ${p} is not allowed`), { code: 'EACCES' });
    }
  };
  const writesFlags = (flags) => {
    if (flags == null) return false;
    if (typeof flags === 'number') return (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC)) !== 0;
    return /[wa+]/.test(String(flags));
  };

  const ONE_PATH = ['writeFile', 'appendFile', 'mkdir', 'rm', 'rmdir', 'unlink', 'truncate', 'mkdtemp', 'utimes', 'chmod'];
  const TWO_PATHS = ['rename', 'copyFile', 'cp', 'symlink', 'link'];

  const wrap = (obj, name, paths, kind) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function (...args) {
      try {
        if (paths === 1) check(name, args[0]);
        else check(name, args[1]);
      } catch (e) {
        if (kind === 'cb' && typeof args.at(-1) === 'function') { const cb = args.at(-1); process.nextTick(() => cb(e)); return; }
        if (kind === 'promise') return Promise.reject(e);
        throw e;
      }
      return orig.apply(this, args);
    };
  };
  for (const n of ONE_PATH) { wrap(fs, n, 1, 'cb'); wrap(fs, `${n}Sync`, 1, 'sync'); wrap(fs.promises, n, 1, 'promise'); }
  for (const n of TWO_PATHS) { wrap(fs, n, 2, 'cb'); wrap(fs, `${n}Sync`, 2, 'sync'); wrap(fs.promises, n, 2, 'promise'); }

  const guardOpen = (obj, name, kind) => {
    const orig = obj[name];
    obj[name] = function (p, flags, ...rest) {
      if (writesFlags(flags)) {
        try { check(name, p); } catch (e) {
          if (kind === 'cb') { const cb = [flags, ...rest].at(-1); if (typeof cb === 'function') { process.nextTick(() => cb(e)); return; } }
          if (kind === 'promise') return Promise.reject(e);
          throw e;
        }
      }
      return orig.call(this, p, flags, ...rest);
    };
  };
  guardOpen(fs, 'open', 'cb');
  guardOpen(fs, 'openSync', 'sync');
  guardOpen(fs.promises, 'open', 'promise');

  const origStream = fs.createWriteStream;
  fs.createWriteStream = function (p, ...rest) { check('createWriteStream', p); return origStream.call(this, p, ...rest); };

  syncBuiltinESMExports();
}
