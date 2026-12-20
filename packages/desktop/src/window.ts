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
import type { BrowserWindowConstructorOptions, Session, WebContents } from 'electron';
import { installMediaPermissions } from './media';
import type { AllowMediaOpts, MediaRequestOrigin } from './media';

/** The single allowed page target for an app-owned window: either a dev-server origin or an exact packaged file URL. */
export type AllowedTarget =
  | { readonly kind: 'origin'; readonly origin: string }
  | { readonly kind: 'file'; readonly url: string }
  | { readonly kind: 'none' };

interface OwnedWindow {
  readonly target: AllowedTarget;
  readonly media: boolean;
}

/** The windows this host opened (with each window's allowed page target and media opt-in), and the sessions already guarded. */
const own = new WeakMap<WebContents, OwnedWindow>();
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

function matchesTargetUrl(target: AllowedTarget, url: string): boolean {
  if (target.kind === 'origin') return originOf(url) === target.origin;
  if (target.kind === 'file') return fileUrlOf(url) === target.url;
  return false;
}

/** Verify that both the window's top-level document and the requesting frame stay on the window's
 *  configured dev origin or exact packaged file. */
export function isAllowedTarget(target: AllowedTarget, req: MediaRequestOrigin, contents: WebContents | null): boolean {
  if (target.kind === 'none') return false;

  const topUrl = safeContentsUrl(contents);
  if (!topUrl || !matchesTargetUrl(target, topUrl)) return false;

  if (req.url && !matchesTargetUrl(target, req.url)) return false;

  if (target.kind === 'origin') {
    for (const origin of req.origins) {
      if (originOf(origin) !== target.origin) return false;
    }
    return true;
  }

  let opaqueOrigin = false;
  for (const origin of req.origins) {
    if (origin === 'null') {
      opaqueOrigin = true;
      continue;
    }
    if (origin !== 'file://' && origin !== 'file:///' && !matchesTargetUrl(target, origin)) {
      return false;
    }
  }
  // An opaque `'null'` origin (for example a sandboxed subframe) must carry an explicit matching
  // file URL rather than inheriting the top-level window URL.
  if (opaqueOrigin && !req.url) return false;
  return true;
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
  const win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 800, minHeight: 520, show: false, title: opts.title,
    ...opts.window,
    webPreferences: { preload: opts.preload, contextIsolation: true, sandbox: false, ...(opts.window?.webPreferences ?? {}) },
  });
  win.once('ready-to-show', () => win.show());
  const dev = process.env.ELECTRON_RENDERER_URL;
  const target = allowedTargetFor(dev ? { url: dev } : { file: opts.page });
  // Media permissions reach this window only when both its top-level document and requesting frame
  // stay on its configured dev origin or exact packaged file; default is audio-only per window unless opted in.
  own.set(win.webContents, { target, media: Boolean(opts.media) });
  const ses = win.webContents.session;
  const mediaOpts = typeof opts.media === 'object' ? opts.media : undefined;
  if (!guarded.has(ses) || mediaOpts !== undefined) {
    guarded.add(ses);
    const hasMedia = (contents: WebContents | null): boolean => Boolean(contents && own.get(contents)?.media);
    installMediaPermissions(
      ses,
      (contents, request) => {
        const owned = contents ? own.get(contents) : undefined;
        return owned !== undefined && isAllowedTarget(owned.target, request, contents);
      },
      {
        video: hasMedia,
        display: hasMedia,
        consent: mediaOpts?.consent,
        pickSource: mediaOpts?.pickSource,
      },
    );
  }
  // Links open in the system browser; the renderer never navigates or redirects away from its allowed page target.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL() || !matchesTargetUrl(target, url)) {
      e.preventDefault();
      if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    }
  });
  win.webContents.on('will-redirect', (e, url, _isInPlace, isMainFrame) => {
    if (isMainFrame && !matchesTargetUrl(target, url)) {
      e.preventDefault();
      if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    }
  });
  if (dev) void win.loadURL(dev);
  else void win.loadFile(opts.page);
  return win;
}
