/**
 * The window: one `BrowserWindow` over the preload bridge, links kept out of
 * the renderer. The renderer loads the dev server's URL when electron-vite
 * provides one, else the built page. One page-target policy governs navigation,
 * redirects and media permissions for each owned window.
 *
 * @category Desktop
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, shell } from 'electron';
import type { BrowserWindowConstructorOptions, Session, WebContents } from 'electron';
import type { AllowMediaOpts } from './media';
import { installMediaPolicy } from './media';
import type { MediaRequest } from './media';
import { fileUrl, networkOrigin } from './origin';

/** The single allowed page target for an app-owned window: a dev-server origin or exact packaged file URL. */
export type AllowedTarget =
  | { readonly kind: 'origin'; readonly origin: string }
  | { readonly kind: 'file'; readonly url: string }
  | { readonly kind: 'none' };

interface OwnedWindow {
  readonly target: AllowedTarget;
  readonly media: boolean;
  readonly consent?: AllowMediaOpts['consent'];
  readonly pickSource?: AllowMediaOpts['pickSource'];
}

const own = new WeakMap<WebContents, OwnedWindow>();
const installed = new WeakSet<Session>();

/** Only http(s) links may leave the app. */
function isExternalUrl(url: string): boolean {
  return networkOrigin(url) !== null;
}

function isAbortedLoad(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errno?: unknown };
  return e.code === 'ERR_ABORTED' || e.errno === -3;
}

/** Resolve the allowed target for a window. Relative files resolve against `app.getAppPath()`,
 *  matching `BrowserWindow.loadFile()`. Non-http(s) dev URLs are rejected. */
export function allowedTargetFor(
  source: { readonly url: string } | { readonly file: string; readonly baseDir?: string },
): AllowedTarget {
  if ('url' in source) {
    const origin = networkOrigin(source.url);
    return origin ? { kind: 'origin', origin } : { kind: 'none' };
  }
  const base = source.baseDir ?? (typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd());
  return { kind: 'file', url: pathToFileURL(resolve(base, source.file)).href };
}

function matchesTargetUrl(target: AllowedTarget, url: string): boolean {
  if (target.kind === 'origin') return networkOrigin(url) === target.origin;
  if (target.kind === 'file') return fileUrl(url) === target.url;
  return false;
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

/** Verify the top-level page and any request metadata stay on the window's configured target. */
export function isAllowedTarget(target: AllowedTarget, req: MediaRequest, contents: WebContents | null): boolean {
  if (target.kind === 'none') return false;
  const topUrl = safeContentsUrl(contents);
  if (!topUrl || !matchesTargetUrl(target, topUrl)) return false;
  if (req.url && !matchesTargetUrl(target, req.url)) return false;

  if (target.kind === 'origin') {
    return req.origins.every((origin) => networkOrigin(origin) === target.origin);
  }
  return req.origins.every((origin) => {
    const trimmed = origin.trim();
    return trimmed === 'null' || trimmed === 'file://' || trimmed === 'file:///' || fileUrl(trimmed) === target.url;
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
   *  Defaults to audio-only (`false`) so packaged macOS hosts without the required
   *  `NSCameraUsageDescription` / `NSScreenCaptureUsageDescription` keys cannot crash. */
  media?: boolean | AllowMediaOpts;
}

export function createWindow(opts: CreateWindowOpts): BrowserWindow {
  const dev = app?.isPackaged === true ? undefined : process.env.ELECTRON_RENDERER_URL;
  const target = allowedTargetFor(dev ? { url: dev } : { file: opts.page });
  if (target.kind === 'none') {
    throw new Error(`Invalid ELECTRON_RENDERER_URL: expected an http(s) URL, got ${JSON.stringify(dev)}`);
  }
  // Snapshot options before allocating the window so a throwing getter cannot leak a window/preload.
  const mediaOpt = opts.media;
  const mediaEnabled = mediaOpt === true || (typeof mediaOpt === 'object' && mediaOpt !== null);
  const consent = typeof mediaOpt === 'object' && mediaOpt !== null ? mediaOpt.consent : undefined;
  const pickSource = typeof mediaOpt === 'object' && mediaOpt !== null ? mediaOpt.pickSource : undefined;

  const win = new BrowserWindow({
    width: 1100, height: 760, minWidth: 800, minHeight: 520, show: false, title: opts.title,
    ...opts.window,
    webPreferences: { preload: opts.preload, contextIsolation: true, sandbox: false, ...(opts.window?.webPreferences ?? {}) },
  });
  const ses = win.webContents.session;
  win.once('ready-to-show', () => win.show());
  own.set(win.webContents, { target, media: mediaEnabled, consent, pickSource });
  try {
    if (!installed.has(ses)) {
      installMediaPolicy(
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
            consent: owned.consent,
            pickSource: owned.pickSource,
            requireMainFrame: true,
          };
        },
        'window',
      );
      installed.add(ses);
    }
  } catch (err) {
    own.delete(win.webContents);
    if (typeof win.destroy === 'function') win.destroy();
    throw err;
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!matchesTargetUrl(target, url)) {
      e.preventDefault();
      if (isExternalUrl(url)) void shell.openExternal(url).catch(() => undefined);
    }
  });
  win.webContents.on('will-redirect', (e, url, _isInPlace, isMainFrame) => {
    if (isMainFrame !== false && !matchesTargetUrl(target, url)) e.preventDefault();
  });

  const load = dev ? win.loadURL(dev) : win.loadFile(opts.page);
  void load.catch((err) => {
    if (!isAbortedLoad(err)) console.error('Failed to load window page:', err);
  });
  return win;
}
