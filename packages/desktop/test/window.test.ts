import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathToFileURL } from 'node:url';

const state = vi.hoisted(() => ({
  windows: [] as unknown[],
  sessions: new Map<unknown, { check?: Function; request?: Function; display?: Function; displayOpts?: unknown }>(),
  nav: new Map<unknown, Function>(),
  redirect: new Map<unknown, Function>(),
  frameOwners: new Map<unknown, unknown>(),
  opened: [] as string[],
  packaged: false,
  appPath: '/app',
}));

vi.mock('electron', () => {
  class FakeWindow {
    webContents: Record<string, unknown>;
    constructor() {
      const handlers: { check?: Function; request?: Function; display?: Function; displayOpts?: unknown } = {};
      const session = {
        setPermissionCheckHandler: (h: Function) => { handlers.check = h; },
        setPermissionRequestHandler: (h: Function) => { handlers.request = h; },
        setDisplayMediaRequestHandler: (h: Function, opts?: unknown) => { handlers.display = h; handlers.displayOpts = opts; },
      };
      state.sessions.set(session, handlers);
      this.webContents = {
        session,
        _url: '',
        isDestroyed: () => false,
        getURL: () => this.webContents._url,
        setWindowOpenHandler: () => undefined,
        on: (event: string, listener: Function) => {
          if (event === 'will-navigate') state.nav.set(this.webContents, listener);
          if (event === 'will-redirect') state.redirect.set(this.webContents, listener);
        },
      };
      state.windows.push(this);
    }
    once() { return this; }
    show() { return undefined; }
    destroy() { return undefined; }
    loadURL(url: string) { this.webContents._url = url; return Promise.resolve(); }
    loadFile(file: string) { this.webContents._url = pathToFileURL(`${state.appPath}/${file.replace(/^\//, '')}`).href; return Promise.resolve(); }
    static fromWebContents() { return null; }
  }
  return {
    app: {
      get isPackaged() { return state.packaged; },
      getAppPath: () => state.appPath,
    },
    BrowserWindow: FakeWindow,
    shell: { openExternal: (url: string) => { state.opened.push(url); return Promise.resolve(); } },
    dialog: { showMessageBox: () => Promise.resolve({ response: 1, checkboxChecked: false }) },
    systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: () => Promise.resolve(true) },
    desktopCapturer: { getSources: () => Promise.resolve([{ id: 'screen:1:0', name: 'Main' }]) },
    webContents: { fromFrame: (frame: unknown) => state.frameOwners.get(frame) },
  };
});

import { allowedTargetFor, createWindow, isAllowedTarget } from '../src/window';
import type { WebContents } from 'electron';

const savedDev = process.env.ELECTRON_RENDERER_URL;

afterEach(() => {
  if (savedDev === undefined) delete process.env.ELECTRON_RENDERER_URL;
  else process.env.ELECTRON_RENDERER_URL = savedDev;
  state.windows = [];
  state.sessions.clear();
  state.nav.clear();
  state.redirect.clear();
  state.frameOwners.clear();
  state.opened = [];
  state.packaged = false;
  state.appPath = '/app';
});

describe('window page-target policy', () => {
  it('validates dev origins strictly and packaged files exactly', () => {
    expect(allowedTargetFor({ url: 'https://example.test/call' })).toEqual({ kind: 'origin', origin: 'https://example.test' });
    expect(allowedTargetFor({ url: 'file:///tmp/index.html' })).toEqual({ kind: 'none' });
    expect(allowedTargetFor({ url: 'blob:https://example.test/id' })).toEqual({ kind: 'none' });
    const file = allowedTargetFor({ file: 'index.html', baseDir: '/app' });
    const fileContents = { isDestroyed: () => false, getURL: () => (file.kind === 'file' ? file.url : '') } as unknown as WebContents;
    expect(isAllowedTarget(file, { url: `${file.kind === 'file' ? file.url : ''}?tab=1#x`, origins: ['null'], isMainFrame: true }, fileContents)).toBe(true);
    expect(isAllowedTarget(file, { url: 'file:///tmp/other.html', origins: [], isMainFrame: true }, fileContents)).toBe(false);
  });

  it('rejects an invalid ELECTRON_RENDERER_URL before creating a window', () => {
    process.env.ELECTRON_RENDERER_URL = 'file:///tmp/evil.html';
    expect(() => createWindow({ preload: '/app/preload.mjs', page: 'index.html', title: 'Test' })).toThrow(/Invalid ELECTRON_RENDERER_URL/);
    expect(state.windows).toHaveLength(0);
  });

  it('keeps createWindow audio-only by default and enables camera/screen with media opt-in', () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
    const win = createWindow({ preload: '/app/preload.mjs', page: 'index.html', title: 'Test' });
    const handlers = state.sessions.get((win.webContents as { session: unknown }).session)!;
    const contents = win.webContents as unknown as WebContents;
    const details = { isMainFrame: true, requestingUrl: 'http://localhost:5173/call', securityOrigin: 'http://localhost:5173' };
    expect(handlers.check!(contents, 'media', 'http://localhost:5173', { ...details, mediaType: 'audio' })).toBe(true);
    expect(handlers.check!(contents, 'media', 'http://localhost:5173', { ...details, mediaType: 'video' })).toBe(false);
    expect(handlers.check!(contents, 'display-capture', 'http://localhost:5173', details)).toBe(false);
    expect(handlers.check!(contents, 'media', 'http://localhost:5173', { ...details, mediaType: 'audio', isMainFrame: false })).toBe(false);
    expect(handlers.check!(contents, 'media', 'https://evil.test', { ...details, mediaType: 'audio', requestingUrl: 'https://evil.test/' })).toBe(false);
    expect(handlers.check!(contents, 'media', 'http://localhost:5173', { ...details, mediaType: 'audio', securityOrigin: '' })).toBe(false);
    expect(handlers.check!(contents, 'media', 'http://localhost:5173', { ...details, mediaType: 'audio', securityOrigin: null as never })).toBe(true);
    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });

    const enabled = createWindow({ preload: '/app/preload.mjs', page: 'index.html', title: 'Test', media: true });
    const enabledHandlers = state.sessions.get((enabled.webContents as { session: unknown }).session)!;
    const enabledContents = enabled.webContents as unknown as WebContents;
    expect(enabledHandlers.check!(enabledContents, 'media', 'http://localhost:5173', { ...details, mediaType: 'video' })).toBe(true);
    expect(enabledHandlers.check!(enabledContents, 'display-capture', 'http://localhost:5173', details)).toBe(true);
  });

  it('cancels foreign redirects silently and ignores ELECTRON_RENDERER_URL when packaged', () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
    const win = createWindow({ preload: '/app/preload.mjs', page: 'index.html', title: 'Test' });
    const redirect = state.redirect.get(win.webContents)!;
    let prevented = false;
    redirect({ preventDefault: () => { prevented = true; } }, 'https://evil.test/', false, true);
    expect(prevented).toBe(true);
    expect(state.opened).toEqual([]);

    state.packaged = true;
    state.windows = [];
    const packaged = createWindow({ preload: '/app/preload.mjs', page: 'index.html', title: 'Packaged' });
    expect((packaged.webContents as unknown as { _url: string })._url).toBe(pathToFileURL('/app/index.html').href);
  });
});
