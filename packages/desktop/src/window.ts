/**
 * The window: one `BrowserWindow` over the preload bridge, links kept out of
 * the renderer. The renderer loads the dev server's URL when electron-vite
 * provides one, else the built page. One page-target policy governs both
 * navigation and media permissions for each owned window.
 *
 * @category Desktop
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserWindow, shell } from 'electron';
import type { BrowserWindowConstructorOptions, Session, WebContents } from 'electron';
import { allowMedia } from './media';
import type { MediaRequestOrigin } from './media';

/** The single allowed page target for an app-owned window: either a dev-server origin or an exact packaged file URL. */
export type AllowedTarget =
  | { readonly kind: 'origin'; readonly origin: string }
  | { readonly kind: 'file'; readonly url: string }
  | { readonly kind: 'none' };

/** The windows this host opened (with each window's allowed page target), and the sessions already guarded. */
const own = new WeakMap<WebContents, AllowedTarget>();
const guarded = new WeakSet<Session>();

/** Only http(s) links may leave the app. */
function isExternalUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

/** Resolve the allowed page target for a window from its configured dev URL or packaged HTML file path. */
export function allowedTargetFor(source: { readonly url: string } | { readonly file: string }): AllowedTarget {
  if ('url' in source) {
    try {
      const parsed = new URL(source.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'none' };
      return { kind: 'origin', origin: parsed.origin };
    } catch {
      return { kind: 'none' };
    }
  }
  return { kind: 'file', url: pathToFileURL(resolve(source.file)).href };
}

function originOf(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

function fileUrlOf(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'file:') return null;
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

function safeContentsUrl(contents: WebContents | null): string | undefined {
  if (!contents) return undefined;
  try {
    if (typeof contents.isDestroyed === 'function' && contents.isDestroyed()) return undefined;
    return typeof contents.getURL === 'function' ? contents.getURL() : undefined;
  } catch {
    return undefined;
  }
}

/** Verify that a navigation or media request stays on the window's configured dev origin or exact packaged file. */
export function isAllowedTarget(target: AllowedTarget, req: MediaRequestOrigin, contents: WebContents | null): boolean {
  if (target.kind === 'none') return false;

  if (target.kind === 'origin') {
    if (req.url && originOf(req.url) !== target.origin) return false;
    for (const origin of req.origins) {
      if (originOf(origin) !== target.origin) return false;
    }
    if (req.url || req.origins.length > 0) return true;
    const fallback = safeContentsUrl(contents);
    return fallback !== undefined && originOf(fallback) === target.origin;
  }

  let opaqueOrigin = false;
  for (const origin of req.origins) {
    if (origin === 'null') {
      opaqueOrigin = true;
      continue;
    }
    if (origin !== 'file://' && origin !== 'file:///' && fileUrlOf(origin) !== target.url) {
      return false;
    }
  }
  // An opaque `'null'` origin (for example a sandboxed subframe or `file://` origin) must carry
  // an explicit matching file URL rather than inheriting the top-level window URL.
  const url = req.url ?? (opaqueOrigin ? undefined : safeContentsUrl(contents));
  return url !== undefined && fileUrlOf(url) === target.url;
}

export interface CreateWindowOpts {
  /** The preload bundle. electron-vite names it after its entry and emits `.mjs`. */
  preload: string;
  /** The built page, loaded when no dev server URL is set (`ELECTRON_RENDERER_URL`). */
  page: string;
  title: string;
  /** Window options over the defaults (size, colours). */
  window?: Partial<BrowserWindowConstructorOptions>;
}

export function createWindow(opts: CreateWindowOpts): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 800, minHeight: 520, show: false, title: opts.title,
    ...opts.window,
    webPreferences: { preload: opts.preload, contextIsolation: true, sandbox: false, ...(opts.window?.webPreferences ?? {}) },
  });
  win.once('ready-to-show', () => win.show());
  const dev = process.env.ELECTRON_RENDERER_URL;
  const target = allowedTargetFor(dev ? { url: dev } : { file: opts.page });
  // Media and screen capture reach this window only for its configured dev origin or exact packaged file;
  // an HTTP redirect or foreign frame inside the window cannot inherit permissions.
  own.set(win.webContents, target);
  if (!guarded.has(win.webContents.session)) {
    guarded.add(win.webContents.session);
    allowMedia(win.webContents.session, (contents, request) => {
      const allowed = contents ? own.get(contents) : undefined;
      return allowed !== undefined && isAllowedTarget(allowed, request, contents);
    });
  }
  // Links open in the system browser; the renderer never navigates away from its allowed page target.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL() || !isAllowedTarget(target, { url, origins: [] }, win.webContents)) {
      e.preventDefault();
      if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    }
  });
  if (dev) void win.loadURL(dev);
  else void win.loadFile(opts.page);
  return win;
}
