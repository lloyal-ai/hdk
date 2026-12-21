/**
 * The window: one `BrowserWindow` over the preload bridge, links kept out of
 * the renderer. The renderer loads the dev server's URL when electron-vite
 * provides one, else the built page. One page-target policy governs navigation,
 * redirects, and media permissions for each owned window.
 *
 * @category Desktop
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, shell } from 'electron';
import type { BrowserWindowConstructorOptions, WebContents } from 'electron';
import { installMediaPermissions, safeContentsUrl } from './media';
import type { AllowMediaOpts, MediaRequestOrigin } from './media';
import { canonicalOrigin } from './origin';

/** The single allowed page target for an app-owned window: either a dev-server origin or an exact packaged file URL. */
export type AllowedTarget =
  | { readonly kind: 'origin'; readonly origin: string }
  | { readonly kind: 'file'; readonly url: string }
  | { readonly kind: 'none' };

interface OwnedWindow {
  readonly target: AllowedTarget;
  readonly media: boolean;
  readonly opts?: AllowMediaOpts;
}

/** The windows this host opened, each with its allowed page target and per-window media options. */
const own = new WeakMap<WebContents, OwnedWindow>();

/** Only http(s) links may leave the app. */
function isExternalUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

function isAbortedLoad(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errno?: unknown };
  return e.code === 'ERR_ABORTED' || e.errno === -3;
}

/** Resolve the allowed page target for a window from its configured dev URL or packaged HTML file path.
 *  Relative file paths resolve against `app.getAppPath()` (matching `BrowserWindow.loadFile`). */
export function allowedTargetFor(
  source: { readonly url: string } | { readonly file: string; readonly baseDir?: string },
): AllowedTarget {
  if ('url' in source) {
    try {
      const parsed = new URL(source.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'none' };
      return { kind: 'origin', origin: parsed.origin };
    } catch {
      return { kind: 'none' };
    }
  }
  const base = source.baseDir ?? (typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd());
  return { kind: 'file', url: pathToFileURL(resolve(base, source.file)).href };
}

function matchesTargetUrl(target: AllowedTarget, url: string): boolean {
  if (target.kind === 'origin') return canonicalOrigin(url) === target.origin;
  if (target.kind === 'file') return canonicalOrigin(url) === target.url;
  return false;
}

/** Verify that a confirmed main-frame request and the window's top-level document stay on the
 *  window's configured dev origin or exact packaged file. All subframes fail closed. */
export function isAllowedTarget(target: AllowedTarget, req: MediaRequestOrigin, contents: WebContents | null): boolean {
  if (target.kind === 'none' || req.isMainFrame !== true) return false;

  const topUrl = safeContentsUrl(contents);
  if (!topUrl || !matchesTargetUrl(target, topUrl)) return false;

  if (req.url && !matchesTargetUrl(target, req.url)) return false;

  if (target.kind === 'origin') {
    return req.origins.every((origin) => canonicalOrigin(origin) === target.origin);
  }

  // Packaged `file://` main frame: verified top-level `contents.getURL()` is authoritative even when
  // Electron reports bare `file://` or opaque `'null'` origin; reject any foreign origin.
  return req.origins.every((origin) => {
    const canonical = canonicalOrigin(origin);
    return canonical === 'null' || canonical === 'file://' || canonical === target.url;
  });
}

export interface CreateWindowOpts {
  /** The preload bundle. electron-vite names it after its entry and emits `.mjs`. */
  preload: string;
  /** The built page, loaded when no dev server URL is set (`ELECTRON_RENDERER_URL`). */
  page: string;
  title: string;
  /** Window options over the defaults (size, colours). */
  window?: Partial<BrowserWindowConstructorOptions>;
  /** Opt in to camera and video-only screen capture alongside microphone.
   *  Defaults to audio-only (`false`) because packaged macOS hosts must declare
   *  `NSCameraUsageDescription` and `NSScreenCaptureUsageDescription` in Info.plist
   *  before requesting camera or screen capture. */
  media?: boolean | AllowMediaOpts;
}

export function createWindow(opts: CreateWindowOpts): BrowserWindow {
  // Packaged production builds ignore `ELECTRON_RENDERER_URL` so an environment variable cannot
  // redirect the app to an arbitrary origin with the preload bridge attached.
  const dev = app?.isPackaged === true ? undefined : process.env.ELECTRON_RENDERER_URL;
  const target = allowedTargetFor(dev ? { url: dev } : { file: opts.page });
  // Validate `ELECTRON_RENDERER_URL` before creating the BrowserWindow so an invalid or non-HTTP(S)
  // URL can never load programmatically with the app preload attached.
  if (target.kind === 'none') {
    throw new Error(`Invalid ELECTRON_RENDERER_URL: expected an http(s) URL, got ${JSON.stringify(dev)}`);
  }

  const win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 800, minHeight: 520, show: false, title: opts.title,
    ...opts.window,
    webPreferences: { preload: opts.preload, contextIsolation: true, sandbox: false, ...(opts.window?.webPreferences ?? {}) },
  });
  const ses = win.webContents.session;
  win.once('ready-to-show', () => win.show());
  const rawMediaOpts = typeof opts.media === 'object' ? opts.media : undefined;
  const mediaOpts: AllowMediaOpts | undefined = rawMediaOpts
    ? {
        consent: rawMediaOpts.consent ? { ...rawMediaOpts.consent } : undefined,
        pickSource: rawMediaOpts.pickSource,
      }
    : undefined;
  // Media permissions and hooks are stored per window; the single session dispatcher is owned
  // centrally by `media.ts` so opening sibling windows never overwrites hooks or cancels grants.
  own.set(win.webContents, {
    target,
    media: Boolean(opts.media),
    opts: mediaOpts,
  });
  try {
    installMediaPermissions(
      ses,
      (contents, request) => {
        const owned = contents ? own.get(contents) : undefined;
        return owned !== undefined && isAllowedTarget(owned.target, request, contents);
      },
      (contents) => {
        const owned = contents ? own.get(contents) : undefined;
        if (!owned) return undefined;
        return {
          video: owned.media,
          display: owned.media,
          ...owned.opts,
        };
      },
      'window',
    );
  } catch (err) {
    own.delete(win.webContents);
    if (typeof win.destroy === 'function') win.destroy();
    throw err;
  }
  // Links open in the system browser; the renderer never navigates away, and foreign redirects are cancelled silently.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const nextUrl = typeof (e as { url?: unknown }).url === 'string' ? (e as { url: string }).url : url;
    if (nextUrl !== win.webContents.getURL() || !matchesTargetUrl(target, nextUrl)) {
      e.preventDefault();
      if (isExternalUrl(nextUrl)) void shell.openExternal(nextUrl).catch(() => undefined);
    }
  });
  win.webContents.on('will-redirect', (e, url, _isInPlace, isMainFrame) => {
    const ev = e as { url?: unknown; isMainFrame?: unknown };
    const nextUrl = typeof ev.url === 'string' ? ev.url : url;
    const main = typeof ev.isMainFrame === 'boolean' ? ev.isMainFrame : isMainFrame !== false;
    if (main && !matchesTargetUrl(target, nextUrl)) {
      e.preventDefault();
    }
  });
  const load = dev ? win.loadURL(dev) : win.loadFile(opts.page);
  void load.catch((err) => {
    if (!isAbortedLoad(err)) console.error('Failed to load window page:', err);
  });
  return win;
}
