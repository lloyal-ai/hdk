/**
 * `window.ts` owns each window's allowed page target (dev origin or exact packaged HTML file)
 * and enforces it uniformly across `will-navigate`, permission checks/requests, and display capture.
 */
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sessions: new Map<unknown, { check?: Function; request?: Function; display?: Function; displayOpts?: unknown }>(),
  navHandlers: new Map<unknown, (e: { preventDefault: () => void }, url: string) => void>(),
  frameOwners: new Map<unknown, unknown>(),
  opened: [] as string[],
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    webContents: Record<string, unknown>;
    constructor() {
      const handlers: { check?: Function; request?: Function; display?: Function; displayOpts?: unknown } = {};
      const session = {
        setPermissionCheckHandler: (h: Function) => { handlers.check = h; },
        setPermissionRequestHandler: (h: Function) => { handlers.request = h; },
        setDisplayMediaRequestHandler: (h: Function, opts?: unknown) => {
          handlers.display = h;
          handlers.displayOpts = opts;
        },
      };
      state.sessions.set(session, handlers);
      this.webContents = {
        session,
        _url: '',
        isDestroyed: () => false,
        getURL: () => this.webContents._url,
        setWindowOpenHandler: () => undefined,
        on: (event: string, listener: (e: { preventDefault: () => void }, url: string) => void) => {
          if (event === 'will-navigate') state.navHandlers.set(this.webContents, listener);
        },
      };
    }
    once() { return this; }
    show() { return undefined; }
    loadURL(url: string) { this.webContents._url = url; return Promise.resolve(); }
    loadFile(page: string) { this.webContents._url = pathToFileURL(page).href; return Promise.resolve(); }
    static fromWebContents() { return null; }
  }

  return {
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
  state.sessions.clear();
  state.navHandlers.clear();
  state.frameOwners.clear();
  state.opened = [];
});

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

describe('allowedTargetFor and isAllowedTarget', () => {
  it('validates dev origins and packaged file URLs strictly and fails closed on invalid targets', () => {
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
    devUrl = 'https://redirected.example/';
    expect(isAllowedTarget(devTarget, { origins: [] }, devContents)).toBe(false);

    expect(allowedTargetFor({ url: 'javascript:alert(1)' })).toEqual({ kind: 'none' });
    expect(allowedTargetFor({ url: 'not a url' })).toEqual({ kind: 'none' });
    expect(isAllowedTarget({ kind: 'none' }, { url: 'http://localhost:5173/', origins: [] }, devContents)).toBe(false);

    const filePath = '/app/renderer/index.html';
    const fileUrl = pathToFileURL(filePath).href;
    const fileTarget = allowedTargetFor({ file: filePath });
    expect(fileTarget).toEqual({ kind: 'file', url: fileUrl });

    const fileContents = {
      isDestroyed: () => false,
      getURL: () => fileUrl,
    } as unknown as WebContents;

    expect(isAllowedTarget(fileTarget, { url: `${fileUrl}?tab=1#call`, origins: ['file://'] }, fileContents)).toBe(true);
    expect(isAllowedTarget(fileTarget, { url: fileUrl, origins: ['null'] }, fileContents)).toBe(true);
    expect(isAllowedTarget(fileTarget, { origins: ['null'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(fileTarget, { url: 'file:///tmp/other.html', origins: ['file://'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(fileTarget, { origins: ['file:///tmp/other.html'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(fileTarget, { url: fileUrl, origins: ['https://evil.example'] }, fileContents)).toBe(false);
  });
});

describe('createWindow media and navigation page-target policy', () => {
  it('binds a dev window to its configured dev origin across check, request, display, and will-navigate', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
    const win = createWindow({ preload: '/app/preload.mjs', page: '/app/index.html', title: 'Test' });
    const handlers = state.sessions.get(win.webContents.session)!;
    const onNavigate = state.navHandlers.get(win.webContents)!;

    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });

    // Allowed dev origin passes check, request, and display capture
    expect(handlers.check!(win.webContents, 'media', 'http://localhost:5173', {
      mediaType: 'video',
      requestingUrl: 'http://localhost:5173/call',
    })).toBe(true);
    const granted = await new Promise<boolean>((resolve) =>
      handlers.request!(win.webContents, 'media', resolve, {
        mediaTypes: ['audio'],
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

    // Redirected or foreign origin inside the SAME owned window is denied everywhere
    expect(handlers.check!(win.webContents, 'media', 'https://evil.example', {
      mediaType: 'video',
      requestingUrl: 'https://evil.example/redirect',
    })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'https://evil.example', {
      requestingUrl: 'https://evil.example/redirect',
    })).toBe(false);
    const denied = await new Promise<boolean>((resolve) =>
      handlers.request!(win.webContents, 'media', resolve, {
        mediaTypes: ['audio'],
        requestingUrl: 'https://evil.example/redirect',
        securityOrigin: 'https://evil.example',
      }),
    );
    expect(denied).toBe(false);

    const evilFrame = { detached: false, isDestroyed: () => false, url: 'https://evil.example/redirect', origin: 'https://evil.example' };
    state.frameOwners.set(evilFrame, win.webContents);
    const evilDisplayCalls: unknown[] = [];
    handlers.display!(
      { frame: evilFrame, securityOrigin: 'https://evil.example', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => evilDisplayCalls.push(s),
    );
    await flushMicrotasks();
    expect(evilDisplayCalls).toEqual([{}]);

    // `will-navigate` prevents navigating to a foreign origin even if the window URL were already redirected
    (win.webContents as unknown as { _url: string })._url = 'https://evil.example/redirect';
    let prevented = false;
    onNavigate({ preventDefault: () => { prevented = true; } }, 'https://evil.example/redirect');
    expect(prevented).toBe(true);
    expect(state.opened).toEqual(['https://evil.example/redirect']);
  });

  it('binds a packaged window to its exact HTML file and denies other file:// or https:// pages', () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const page = '/app/renderer/index.html';
    const pageUrl = pathToFileURL(page).href;
    const win = createWindow({ preload: '/app/preload.mjs', page, title: 'Test' });
    const handlers = state.sessions.get(win.webContents.session)!;

    expect(handlers.check!(win.webContents, 'media', 'file://', {
      mediaType: 'audio',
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
