/**
 * `window.ts` owns each window's allowed page target (dev origin or exact packaged HTML file
 * resolved against `app.getAppPath()`) and enforces it uniformly across `will-navigate`,
 * main-frame `will-redirect`, permission checks/requests, and display capture.
 * `createWindow` stays audio-only by default unless the host explicitly opts into `media`.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  appPath: '/opt/packaged-app',
  sharedSession: null as unknown,
  sessions: new Map<unknown, { check?: Function; request?: Function; display?: Function; displayOpts?: unknown }>(),
  navHandlers: new Map<unknown, (e: { preventDefault: () => void }, url: string) => void>(),
  redirectHandlers: new Map<unknown, (e: { preventDefault: () => void }, url: string, isInPlace: boolean, isMainFrame: boolean) => void>(),
  frameOwners: new Map<unknown, unknown>(),
  opened: [] as string[],
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    webContents: Record<string, unknown>;
    constructor() {
      const session = state.sharedSession ?? (() => {
        const handlers: { check?: Function; request?: Function; display?: Function; displayOpts?: unknown } = {};
        const s = {
          setPermissionCheckHandler: (h: Function) => { handlers.check = h; },
          setPermissionRequestHandler: (h: Function) => { handlers.request = h; },
          setDisplayMediaRequestHandler: (h: Function, opts?: unknown) => {
            handlers.display = h;
            handlers.displayOpts = opts;
          },
        };
        state.sessions.set(s, handlers);
        return s;
      })();
      this.webContents = {
        session,
        _url: '',
        isDestroyed: () => false,
        getURL: () => this.webContents._url,
        setWindowOpenHandler: () => undefined,
        on: (event: string, listener: Function) => {
          if (event === 'will-navigate') state.navHandlers.set(this.webContents, listener as never);
          if (event === 'will-redirect') state.redirectHandlers.set(this.webContents, listener as never);
        },
      };
    }
    once() { return this; }
    show() { return undefined; }
    loadURL(url: string) { this.webContents._url = url; return Promise.resolve(); }
    loadFile(page: string) { this.webContents._url = pathToFileURL(resolve(state.appPath, page)).href; return Promise.resolve(); }
    static fromWebContents() { return null; }
  }

  return {
    app: { getAppPath: () => state.appPath },
    BrowserWindow: FakeBrowserWindow,
    shell: { openExternal: (url: string) => { state.opened.push(url); return Promise.resolve(); } },
    dialog: { showMessageBox: () => Promise.resolve({ response: 1, checkboxChecked: false }) },
    systemPreferences: {
      getMediaAccessStatus: () => 'granted',
      askForMediaAccess: () => Promise.resolve(true),
    },
    desktopCapturer: {
      getSources: () => Promise.resolve([{ id: 'screen:1:0', name: 'Main' }]),
    },
    webContents: {
      fromFrame: (frame: unknown) => state.frameOwners.get(frame),
    },
  };
});

import { allowedTargetFor, createWindow, isAllowedTarget } from '../src/window';
import type { WebContents } from 'electron';

const savedDevUrl = process.env.ELECTRON_RENDERER_URL;

afterEach(() => {
  if (savedDevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL;
  else process.env.ELECTRON_RENDERER_URL = savedDevUrl;
  state.appPath = '/opt/packaged-app';
  state.sharedSession = null;
  state.sessions.clear();
  state.navHandlers.clear();
  state.redirectHandlers.clear();
  state.frameOwners.clear();
  state.opened = [];
});

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe('allowedTargetFor and isAllowedTarget', () => {
  it('validates both top-level document URL and requesting frame strictly, and resolves relative files against app.getAppPath()', () => {
    const devTarget = allowedTargetFor({ url: 'http://localhost:5173/call?room=1' });
    expect(devTarget).toEqual({ kind: 'origin', origin: 'http://localhost:5173' });

    let devUrl = 'http://localhost:5173/call';
    const devContents = {
      isDestroyed: () => false,
      getURL: () => devUrl,
    } as unknown as WebContents;

    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/settings', origins: ['http://localhost:5173'] }, devContents)).toBe(true);
    expect(isAllowedTarget(devTarget, { url: 'https://evil.example/steal', origins: ['http://localhost:5173'] }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/call', origins: ['http://localhost:5173', 'https://evil.example'] }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5174/call', origins: [] }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { url: 'about:blank', origins: [] }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { origins: [] }, devContents)).toBe(true);

    // Matching frame metadata inside a foreign top-level document must STILL fail closed
    devUrl = 'https://redirected.example/';
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/call', origins: ['http://localhost:5173'] }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { origins: [] }, devContents)).toBe(false);

    expect(allowedTargetFor({ url: 'javascript:alert(1)' })).toEqual({ kind: 'none' });
    expect(allowedTargetFor({ url: 'not a url' })).toEqual({ kind: 'none' });
    expect(isAllowedTarget({ kind: 'none' }, { url: 'http://localhost:5173/', origins: [] }, devContents)).toBe(false);

    // Relative packaged file resolves against app.getAppPath(), not process.cwd()
    const relTarget = allowedTargetFor({ file: 'renderer/index.html' });
    const relFileUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;
    expect(relTarget).toEqual({ kind: 'file', url: relFileUrl });

    let fileTopUrl = relFileUrl;
    const fileContents = {
      isDestroyed: () => false,
      getURL: () => fileTopUrl,
    } as unknown as WebContents;

    expect(isAllowedTarget(relTarget, { url: `${relFileUrl}?tab=1#call`, origins: ['file://'] }, fileContents)).toBe(true);
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['null'] }, fileContents)).toBe(true);
    expect(isAllowedTarget(relTarget, { origins: ['null'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { url: 'file:///tmp/other.html', origins: ['file://'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { origins: ['file:///tmp/other.html'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['https://evil.example'] }, fileContents)).toBe(false);

    // Foreign top-level file URL also fails closed even when frame metadata matches
    fileTopUrl = 'file:///tmp/evil.html';
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['file://'] }, fileContents)).toBe(false);
  });
});

describe('createWindow media opt-in and navigation/redirect policy', () => {
  it('defaults to audio-only so hosts without NSCameraUsageDescription cannot trigger camera or screen capture', async () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Audio Only' });
    const handlers = state.sessions.get(win.webContents.session)!;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;

    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });
    expect(handlers.check!(win.webContents, 'media', 'file://', { mediaType: 'audio', requestingUrl: pageUrl })).toBe(true);
    expect(handlers.check!(win.webContents, 'media', 'file://', { mediaType: 'video', requestingUrl: pageUrl })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'file://', { requestingUrl: pageUrl })).toBe(false);

    const videoGranted = await new Promise<boolean>((resolve) =>
      handlers.request!(win.webContents, 'media', resolve, { mediaTypes: ['video'], requestingUrl: pageUrl }),
    );
    expect(videoGranted).toBe(false);

    const frame = { detached: false, isDestroyed: () => false, url: pageUrl, origin: 'file://' };
    state.frameOwners.set(frame, win.webContents);
    const displayCalls: unknown[] = [];
    handlers.display!(
      { frame, securityOrigin: 'file://', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => displayCalls.push(s),
    );
    await flushMicrotasks();
    expect(displayCalls).toEqual([{}]);
  });

  it('enables camera and video-only screen capture when media opt-in is set, and blocks foreign redirects and frames', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Test', media: true });
    const handlers = state.sessions.get(win.webContents.session)!;
    const onNavigate = state.navHandlers.get(win.webContents)!;
    const onRedirect = state.redirectHandlers.get(win.webContents)!;

    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });

    // Allowed dev origin passes check, request, and display capture
    expect(handlers.check!(win.webContents, 'media', 'http://localhost:5173', {
      mediaType: 'video',
      requestingUrl: 'http://localhost:5173/call',
    })).toBe(true);
    const granted = await new Promise<boolean>((resolve) =>
      handlers.request!(win.webContents, 'media', resolve, {
        mediaTypes: ['audio', 'video'],
        requestingUrl: 'http://localhost:5173/call',
        securityOrigin: 'http://localhost:5173',
      }),
    );
    expect(granted).toBe(true);

    const devFrame = { detached: false, isDestroyed: () => false, url: 'http://localhost:5173/call', origin: 'http://localhost:5173' };
    state.frameOwners.set(devFrame, win.webContents);
    const displayCalls: unknown[] = [];
    handlers.display!(
      { frame: devFrame, securityOrigin: 'http://localhost:5173', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => displayCalls.push(s),
    );
    await flushMicrotasks();
    expect(displayCalls).toEqual([{ video: { id: 'screen:1:0', name: 'Main' } }]);

    // Main-frame `will-redirect` blocks foreign HTTP redirects before the document commits (protecting preload bridge)
    let redirectPrevented = false;
    onRedirect({ preventDefault: () => { redirectPrevented = true; } }, 'https://evil.example/redirect', false, true);
    expect(redirectPrevented).toBe(true);
    expect(state.opened).toEqual(['https://evil.example/redirect']);

    // Same-origin main-frame redirect and subframe redirects are allowed
    let sameOriginPrevented = false;
    onRedirect({ preventDefault: () => { sameOriginPrevented = true; } }, 'http://localhost:5173/room', false, true);
    expect(sameOriginPrevented).toBe(false);
    let subframePrevented = false;
    onRedirect({ preventDefault: () => { subframePrevented = true; } }, 'https://evil.example/embed', false, false);
    expect(subframePrevented).toBe(false);

    // Foreign frame inside the SAME owned window is denied everywhere
    expect(handlers.check!(win.webContents, 'media', 'https://evil.example', {
      mediaType: 'video',
      requestingUrl: 'https://evil.example/redirect',
    })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'https://evil.example', {
      requestingUrl: 'https://evil.example/redirect',
    })).toBe(false);

    const evilFrame = { detached: false, isDestroyed: () => false, url: 'https://evil.example/redirect', origin: 'https://evil.example' };
    state.frameOwners.set(evilFrame, win.webContents);
    const evilDisplayCalls: unknown[] = [];
    handlers.display!(
      { frame: evilFrame, securityOrigin: 'https://evil.example', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => evilDisplayCalls.push(s),
    );
    await flushMicrotasks();
    expect(evilDisplayCalls).toEqual([{}]);

    // If top-level document somehow changed to a foreign URL, even a matching-origin subframe is denied
    (win.webContents as unknown as { _url: string })._url = 'https://evil.example/redirect';
    expect(handlers.check!(win.webContents, 'media', 'http://localhost:5173', {
      mediaType: 'video',
      requestingUrl: 'http://localhost:5173/call',
    })).toBe(false);

    // `will-navigate` prevents navigating to a foreign origin even if the window URL were already redirected
    let prevented = false;
    onNavigate({ preventDefault: () => { prevented = true; } }, 'https://evil.example/redirect');
    expect(prevented).toBe(true);
  });

  it('keeps an audio-only window restricted even when another window on the same session opts into media', () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const audioWin = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Audio' });
    state.sharedSession = audioWin.webContents.session;
    const mediaWin = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Media', media: true });
    const handlers = state.sessions.get(audioWin.webContents.session)!;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;

    expect(handlers.check!(audioWin.webContents, 'media', 'file://', { mediaType: 'audio', requestingUrl: pageUrl })).toBe(true);
    expect(handlers.check!(audioWin.webContents, 'media', 'file://', { mediaType: 'video', requestingUrl: pageUrl })).toBe(false);
    expect(handlers.check!(audioWin.webContents, 'display-capture', 'file://', { requestingUrl: pageUrl })).toBe(false);

    expect(handlers.check!(mediaWin.webContents, 'media', 'file://', { mediaType: 'video', requestingUrl: pageUrl })).toBe(true);
    expect(handlers.check!(mediaWin.webContents, 'display-capture', 'file://', { requestingUrl: pageUrl })).toBe(true);
  });

  it('binds a packaged window with a relative page path to app.getAppPath() and denies other file:// or https:// pages', () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Test', media: true });
    const handlers = state.sessions.get(win.webContents.session)!;

    expect(handlers.check!(win.webContents, 'media', 'file://', {
      mediaType: 'video',
      requestingUrl: pageUrl,
    })).toBe(true);
    expect(handlers.check!(win.webContents, 'media', 'file://', {
      mediaType: 'audio',
      requestingUrl: 'file:///tmp/other.html',
    })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'https://evil.example', {
      requestingUrl: 'https://evil.example/steal',
    })).toBe(false);
  });
});
