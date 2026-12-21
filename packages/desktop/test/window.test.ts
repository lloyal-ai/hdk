/**
 * `window.ts` owns each window's allowed page target (dev origin or exact packaged HTML file
 * resolved against `app.getAppPath()`) and enforces it uniformly across `will-navigate`,
 * main-frame `will-redirect`, permission checks/requests, and display capture.
 * `createWindow` stays audio-only by default and isolates per-window media hooks on a shared session.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  appPath: '/opt/packaged-app',
  isPackaged: false,
  loadError: null as (Error & { code?: string; errno?: number }) | null,
  sharedSession: null as unknown,
  createdCount: 0,
  destroyedCount: 0,
  installCounts: new Map<unknown, number>(),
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
      state.createdCount++;
      const session = state.sharedSession ?? (() => {
        const handlers: { check?: Function; request?: Function; display?: Function; displayOpts?: unknown } = {};
        const s = {
          setPermissionCheckHandler: (h: Function) => {
            handlers.check = h;
            state.installCounts.set(s, (state.installCounts.get(s) ?? 0) + 1);
          },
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
    destroy() { state.destroyedCount++; }
    loadURL(url: string) {
      this.webContents._url = url;
      return state.loadError ? Promise.reject(state.loadError) : Promise.resolve();
    }
    loadFile(page: string) {
      this.webContents._url = pathToFileURL(resolve(state.appPath, page)).href;
      return state.loadError ? Promise.reject(state.loadError) : Promise.resolve();
    }
    static fromWebContents() { return null; }
  }

  return {
    app: {
      getAppPath: () => state.appPath,
      get isPackaged() { return state.isPackaged; },
    },
    BrowserWindow: FakeBrowserWindow,
    shell: { openExternal: (url: string) => { state.opened.push(url); return Promise.resolve(); } },
    dialog: { showMessageBox: () => Promise.resolve({ response: 1, checkboxChecked: false }) },
    systemPreferences: {
      getMediaAccessStatus: () => 'granted',
      askForMediaAccess: () => Promise.resolve(true),
    },
    desktopCapturer: {
      getSources: () => Promise.resolve([
        { id: 'screen:1:0', name: 'Main' },
        { id: 'screen:2:0', name: 'Secondary' },
      ]),
    },
    webContents: {
      fromFrame: (frame: unknown) => state.frameOwners.get(frame),
    },
  };
});

import { allowedTargetFor, createWindow, isAllowedTarget } from '../src/window';
import { allowMedia } from '../src/media';
import { allowMicrophone } from '../src/microphone';
import type { DesktopCapturerSource, Session, WebContents } from 'electron';

const savedDevUrl = process.env.ELECTRON_RENDERER_URL;

afterEach(() => {
  if (savedDevUrl === undefined) delete process.env.ELECTRON_RENDERER_URL;
  else process.env.ELECTRON_RENDERER_URL = savedDevUrl;
  state.appPath = '/opt/packaged-app';
  state.isPackaged = false;
  state.loadError = null;
  state.sharedSession = null;
  state.createdCount = 0;
  state.destroyedCount = 0;
  state.installCounts.clear();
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
  it('validates top-level URL, frame metadata, main-frame fallback, and app.getAppPath() resolution', () => {
    const devTarget = allowedTargetFor({ url: 'http://localhost:5173/call?room=1' });
    expect(devTarget).toEqual({ kind: 'origin', origin: 'http://localhost:5173' });

    let devUrl = 'http://localhost:5173/call';
    const devContents = {
      isDestroyed: () => false,
      getURL: () => devUrl,
    } as unknown as WebContents;

    // Confirmed main frame passes; all subframes (`isMainFrame !== true`) fail closed
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/settings', origins: ['http://localhost:5173'], isMainFrame: true }, devContents)).toBe(true);
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/embed', origins: ['http://localhost:5173'], isMainFrame: false }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { origins: [], isMainFrame: true }, devContents)).toBe(true);
    expect(isAllowedTarget(devTarget, { origins: [], isMainFrame: false }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { origins: [] }, devContents)).toBe(false);

    // Foreign URL or origin fails closed
    expect(isAllowedTarget(devTarget, { url: 'https://evil.example/steal', origins: ['http://localhost:5173'], isMainFrame: true }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/call', origins: ['http://localhost:5173', 'https://evil.example'], isMainFrame: true }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5174/call', origins: [] }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { url: 'about:blank', origins: [] }, devContents)).toBe(false);

    // Matching frame metadata inside a foreign top-level document must STILL fail closed
    devUrl = 'https://redirected.example/';
    expect(isAllowedTarget(devTarget, { url: 'http://localhost:5173/call', origins: ['http://localhost:5173'], isMainFrame: true }, devContents)).toBe(false);
    expect(isAllowedTarget(devTarget, { origins: [], isMainFrame: true }, devContents)).toBe(false);

    expect(allowedTargetFor({ url: 'javascript:alert(1)' })).toEqual({ kind: 'none' });
    expect(allowedTargetFor({ url: 'not a url' })).toEqual({ kind: 'none' });
    expect(isAllowedTarget({ kind: 'none' }, { url: 'http://localhost:5173/', origins: [], isMainFrame: true }, devContents)).toBe(false);

    // Relative packaged file resolves against app.getAppPath(), not process.cwd()
    const relTarget = allowedTargetFor({ file: 'renderer/index.html' });
    const relFileUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;
    expect(relTarget).toEqual({ kind: 'file', url: relFileUrl });

    let fileTopUrl = relFileUrl;
    const fileContents = {
      isDestroyed: () => false,
      getURL: () => fileTopUrl,
    } as unknown as WebContents;

    // Packaged main frame: verified top-level `contents.getURL()` is authoritative even with bare `file://` or opaque `'null'` origin
    expect(isAllowedTarget(relTarget, { url: `${relFileUrl}?tab=1#call`, origins: ['file://'], isMainFrame: true }, fileContents)).toBe(true);
    expect(isAllowedTarget(relTarget, { origins: ['null'], isMainFrame: true }, fileContents)).toBe(true);
    expect(isAllowedTarget(relTarget, { origins: ['file://'], isMainFrame: true }, fileContents)).toBe(true);
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['null'], isMainFrame: true }, fileContents)).toBe(true);

    // Subframe or unknown `isMainFrame` always fails closed (even with explicit matching file URL)
    expect(isAllowedTarget(relTarget, { origins: ['file://'], isMainFrame: false }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { origins: ['file://'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { origins: ['null'], isMainFrame: false }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { origins: ['null'] }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['null'], isMainFrame: false }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { origins: [] }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['file://'], isMainFrame: false }, fileContents)).toBe(false);

    // Foreign file or origin always fails closed even on main frame
    expect(isAllowedTarget(relTarget, { url: 'file:///tmp/other.html', origins: ['file://'], isMainFrame: true }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { origins: ['file:///tmp/other.html'], isMainFrame: true }, fileContents)).toBe(false);
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['https://evil.example'], isMainFrame: true }, fileContents)).toBe(false);

    // Foreign top-level file URL also fails closed even when frame metadata matches
    fileTopUrl = 'file:///tmp/evil.html';
    expect(isAllowedTarget(relTarget, { url: relFileUrl, origins: ['file://'], isMainFrame: true }, fileContents)).toBe(false);
  });
});

describe('createWindow media opt-in, per-window hook isolation, and navigation/redirect policy', () => {
  it('defaults to audio-only and supports packaged file:// main frames with opaque null or bare file:// origins', async () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Audio Only' });
    const handlers = state.sessions.get(win.webContents.session)!;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;

    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });
    // Packaged main frame with bare `file://` or opaque `'null'` origin is granted audio
    expect(handlers.check!(win.webContents, 'media', 'file://', { mediaType: 'audio', requestingUrl: pageUrl, isMainFrame: true })).toBe(true);
    expect(handlers.check!(win.webContents, 'media', 'null', { mediaType: 'audio', isMainFrame: true })).toBe(true);
    // Subframe with bare `file://` and no `requestingUrl` is denied
    expect(handlers.check!(win.webContents, 'media', 'file://', { mediaType: 'audio', isMainFrame: false })).toBe(false);
    // Video and display capture stay denied by default
    expect(handlers.check!(win.webContents, 'media', 'file://', { mediaType: 'video', requestingUrl: pageUrl, isMainFrame: true })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'file://', { requestingUrl: pageUrl, isMainFrame: true })).toBe(false);

    const videoGranted = await new Promise<boolean>((resolve) =>
      handlers.request!(win.webContents, 'media', resolve, { mediaTypes: ['video'], requestingUrl: pageUrl, isMainFrame: true }),
    );
    expect(videoGranted).toBe(false);

    const frame = { detached: false, isDestroyed: () => false, url: pageUrl, origin: 'file://', parent: null };
    state.frameOwners.set(frame, win.webContents);
    const displayCalls: unknown[] = [];
    handlers.display!(
      { frame, securityOrigin: 'file://', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => displayCalls.push(s),
    );
    await flushMicrotasks();
    expect(displayCalls).toEqual([{}]);
  });

  it('isolates per-window consent and pickSource on one session without reinstalling or cancelling sibling pending grants', async () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;

    let resolveWinAPicker!: (s: DesktopCapturerSource | null) => void;
    const winAScreen = vi.fn(async () => true);
    const winAMic = vi.fn(async () => false);
    const winA = createWindow({
      preload: '/app/preload.mjs',
      page: 'renderer/index.html',
      title: 'Window A',
      media: {
        consent: { microphone: winAMic, screen: winAScreen },
        pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolveWinAPicker = r; }),
      },
    });
    state.sharedSession = winA.webContents.session;
    const handlers = state.sessions.get(winA.webContents.session)!;

    // Start a pending display-capture picker in Window A
    const frameA = { detached: false, isDestroyed: () => false, url: pageUrl, origin: 'null', parent: null };
    state.frameOwners.set(frameA, winA.webContents);
    const winADisplayCalls: unknown[] = [];
    handlers.display!(
      { frame: frameA, securityOrigin: 'null', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => winADisplayCalls.push(s),
    );
    await flushMicrotasks();

    // Open sibling Window B (conflicting screen veto + mic grant + different picker) and Window C (audio-only)
    const winBScreen = vi.fn(async () => false);
    const winBMic = vi.fn(async () => true);
    const winBPicker = vi.fn(async (sources: DesktopCapturerSource[]) => sources[1]!);
    const winB = createWindow({
      preload: '/app/preload.mjs',
      page: 'renderer/index.html',
      title: 'Window B',
      media: {
        consent: { microphone: winBMic, screen: winBScreen },
        pickSource: winBPicker,
      },
    });
    const winC = createWindow({
      preload: '/app/preload.mjs',
      page: 'renderer/index.html',
      title: 'Window C (audio-only)',
    });

    // Session handlers were installed strictly ONCE across all three windows
    expect(state.installCounts.get(winA.webContents.session)).toBe(1);

    // Window A's in-flight picker survives opening sibling windows B and C
    resolveWinAPicker({ id: 'screen:1:0', name: 'Main' } as DesktopCapturerSource);
    await flushMicrotasks();
    expect(winADisplayCalls).toEqual([{ video: { id: 'screen:1:0', name: 'Main' } }]);

    // Each window runs its own consent hooks without interfering with siblings
    const micA = await new Promise<boolean>((r) =>
      handlers.request!(winA.webContents, 'media', r, { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true }),
    );
    const micB = await new Promise<boolean>((r) =>
      handlers.request!(winB.webContents, 'media', r, { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true }),
    );
    const micC = await new Promise<boolean>((r) =>
      handlers.request!(winC.webContents, 'media', r, { mediaTypes: ['audio'], requestingUrl: pageUrl, isMainFrame: true }),
    );
    expect(micA).toBe(false);
    expect(micB).toBe(true);
    expect(micC).toBe(true);
    expect(winAMic).toHaveBeenCalledTimes(1);
    expect(winBMic).toHaveBeenCalledTimes(1);

    // Window B's screen veto blocks Window B's display capture; Window C remains audio-only
    const frameB = { detached: false, isDestroyed: () => false, url: pageUrl, origin: 'file://', parent: null };
    state.frameOwners.set(frameB, winB.webContents);
    const winBDisplayCalls: unknown[] = [];
    handlers.display!(
      { frame: frameB, securityOrigin: 'file://', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => winBDisplayCalls.push(s),
    );
    await flushMicrotasks();
    expect(winBDisplayCalls).toEqual([{}]);
    expect(winBScreen).toHaveBeenCalledTimes(1);
    expect(winBPicker).not.toHaveBeenCalled();

    expect(handlers.check!(winC.webContents, 'media', 'file://', { mediaType: 'video', requestingUrl: pageUrl, isMainFrame: true })).toBe(false);
    expect(handlers.check!(winC.webContents, 'display-capture', 'file://', { requestingUrl: pageUrl, isMainFrame: true })).toBe(false);
  });

  it('enables camera and video-only screen capture when media opt-in is set, and blocks foreign redirects and frames', async () => {
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
    const win = createWindow({
      preload: '/app/preload.mjs',
      page: 'renderer/index.html',
      title: 'Test',
      media: { pickSource: async (sources) => sources[0]! },
    });
    const handlers = state.sessions.get(win.webContents.session)!;
    const onNavigate = state.navHandlers.get(win.webContents)!;
    const onRedirect = state.redirectHandlers.get(win.webContents)!;

    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });

    // Allowed dev origin passes check, request, and display capture
    expect(handlers.check!(win.webContents, 'media', 'http://localhost:5173', {
      mediaType: 'video',
      requestingUrl: 'http://localhost:5173/call',
      isMainFrame: true,
    })).toBe(true);
    const granted = await new Promise<boolean>((resolve) =>
      handlers.request!(win.webContents, 'media', resolve, {
        mediaTypes: ['audio', 'video'],
        requestingUrl: 'http://localhost:5173/call',
        securityOrigin: 'http://localhost:5173',
        isMainFrame: true,
      }),
    );
    expect(granted).toBe(true);

    const devFrame = { detached: false, isDestroyed: () => false, url: 'http://localhost:5173/call', origin: 'http://localhost:5173', parent: null };
    state.frameOwners.set(devFrame, win.webContents);
    const displayCalls: unknown[] = [];
    handlers.display!(
      { frame: devFrame, securityOrigin: 'http://localhost:5173', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => displayCalls.push(s),
    );
    await flushMicrotasks();
    expect(displayCalls).toEqual([{ video: { id: 'screen:1:0', name: 'Main' } }]);

    // Main-frame `will-redirect` blocks foreign HTTP redirects silently without launching the system browser
    // (supporting both legacy positional arguments and modern single-object Electron event payloads)
    let redirectPrevented = false;
    onRedirect({ preventDefault: () => { redirectPrevented = true; } }, 'https://evil.example/redirect', false, true);
    expect(redirectPrevented).toBe(true);
    let modernRedirectPrevented = false;
    (onRedirect as unknown as (ev: { preventDefault: () => void; url: string; isMainFrame: boolean }) => void)({
      preventDefault: () => { modernRedirectPrevented = true; },
      url: 'https://evil.example/modern',
      isMainFrame: true,
    });
    expect(modernRedirectPrevented).toBe(true);
    expect(state.opened).toEqual([]);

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
      isMainFrame: false,
    })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'https://evil.example', {
      requestingUrl: 'https://evil.example/redirect',
      isMainFrame: false,
    })).toBe(false);

    const evilFrame = { detached: false, isDestroyed: () => false, url: 'https://evil.example/redirect', origin: 'https://evil.example', parent: devFrame };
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
      isMainFrame: false,
    })).toBe(false);

    // `will-navigate` prevents navigating to a foreign origin even if the window URL were already redirected
    let prevented = false;
    onNavigate({ preventDefault: () => { prevented = true; } }, 'https://evil.example/redirect');
    expect(prevented).toBe(true);
  });

  it('ignores ELECTRON_RENDERER_URL in packaged builds and denies sandboxed empty-origin iframes and CSP-sandboxed main frames', async () => {
    // 1. Packaged build (`app.isPackaged === true`) ignores ELECTRON_RENDERER_URL and loads packaged `opts.page`
    state.isPackaged = true;
    process.env.ELECTRON_RENDERER_URL = 'https://attacker.example/pwn';
    const packagedWin = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Packaged', media: true });
    const packagedUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;
    expect(packagedWin.webContents.getURL()).toBe(packagedUrl);
    const packagedHandlers = state.sessions.get(packagedWin.webContents.session)!;
    expect(packagedHandlers.check!(packagedWin.webContents, 'media', 'https://attacker.example', {
      mediaType: 'video',
      requestingUrl: 'https://attacker.example/pwn',
      isMainFrame: true,
    })).toBe(false);
    expect(packagedHandlers.check!(packagedWin.webContents, 'media', 'file://', {
      mediaType: 'video',
      requestingUrl: packagedUrl,
      isMainFrame: true,
    })).toBe(true);
    // Sandboxed same-URL iframe with empty-string origin (`""`) is denied
    expect(packagedHandlers.check!(packagedWin.webContents, 'media', '', {
      mediaType: 'audio',
      requestingUrl: packagedUrl,
      securityOrigin: '',
      isMainFrame: false,
    })).toBe(false);

    // 2. Dev build: sandboxed same-URL iframe with empty-string origin (`""`) and CSP-sandboxed main frame (`mainFrame.origin = 'null'`) are denied
    state.isPackaged = false;
    process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
    const devWin = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Dev', media: true });
    const devHandlers = state.sessions.get(devWin.webContents.session)!;
    expect(devHandlers.check!(devWin.webContents, 'media', '', {
      mediaType: 'audio',
      requestingUrl: 'http://localhost:5173/call',
      securityOrigin: '',
      isMainFrame: false,
    })).toBe(false);

    (devWin.webContents as unknown as { mainFrame: unknown }).mainFrame = {
      detached: false,
      isDestroyed: () => false,
      url: 'http://localhost:5173/call',
      origin: 'null',
      parent: null,
      framesInSubtree: [],
    };
    const cspSandboxedGranted = await new Promise<boolean>((resolve) =>
      devHandlers.request!(devWin.webContents, 'display-capture', resolve, {
        requestingUrl: 'http://localhost:5173/call',
        isMainFrame: true,
      }),
    );
    expect(cspSandboxedGranted).toBe(false);
  });

  it('ignores ERR_ABORTED on cancelled redirects while reporting genuine startup load failures', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.env.ELECTRON_RENDERER_URL = 'http://localhost:5173/call';
      state.loadError = Object.assign(new Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED', errno: -3 });
      createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Aborted' });
      await flushMicrotasks();
      expect(errSpy).not.toHaveBeenCalled();

      const realErr = Object.assign(new Error('ERR_CONNECTION_REFUSED'), { code: 'ERR_CONNECTION_REFUSED', errno: -102 });
      state.loadError = realErr;
      createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Down' });
      await flushMicrotasks();
      expect(errSpy).toHaveBeenCalledWith('Failed to load window page:', realErr);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('preserves prototype methods on consent instances and fails before BrowserWindow creation if a media getter throws', async () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;

    class PolicyConsent {
      private allowScreen = false;
      async screen(): Promise<boolean> { return this.allowScreen; }
    }
    const consent = new PolicyConsent();
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Class Consent', media: { consent } });
    const handlers = state.sessions.get(win.webContents.session)!;
    const frame = { detached: false, isDestroyed: () => false, url: pageUrl, origin: 'file://', parent: null };
    state.frameOwners.set(frame, win.webContents);
    const displayCalls: unknown[] = [];
    handlers.display!(
      { frame, securityOrigin: 'file://', videoRequested: true, audioRequested: false, userGesture: true },
      (s: unknown) => displayCalls.push(s),
    );
    await flushMicrotasks();
    // Prototype `screen()` veto was preserved (not dropped by object spread)
    expect(displayCalls).toEqual([{}]);

    // Throwing getter on `opts.media` throws BEFORE allocating a BrowserWindow
    const createdBefore = state.createdCount;
    const hostileMedia = Object.defineProperty({}, 'consent', {
      enumerable: true,
      get() { throw new Error('media getter boom'); },
    });
    expect(() =>
      createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Bad Media', media: hostileMedia }),
    ).toThrow(/media getter boom/);
    expect(state.createdCount).toBe(createdBefore);
  });

  it('rejects invalid or non-HTTP(S) ELECTRON_RENDERER_URL before creating a BrowserWindow', () => {
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'not a url', '   ']) {
      process.env.ELECTRON_RENDERER_URL = bad;
      expect(() => createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Bad Dev' })).toThrow(
        /Invalid ELECTRON_RENDERER_URL/,
      );
    }
    expect(state.createdCount).toBe(0);
  });

  it('rejects mixing createWindow with direct allowMedia/allowMicrophone on the same session in either order', () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Managed' });
    const ses = win.webContents.session;

    expect(() => allowMicrophone(ses, () => true)).toThrow(/managed by createWindow/);
    expect(() => allowMedia(ses, () => true)).toThrow(/managed by createWindow/);

    // Direct session first, then createWindow on that same session -> destroys window and throws
    const directSession = {
      setPermissionCheckHandler: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setDisplayMediaRequestHandler: () => undefined,
    } as unknown as Session;
    allowMicrophone(directSession, () => true);
    state.sharedSession = directSession;
    expect(() => createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Conflict', media: true })).toThrow(
      /managed directly by allowMedia\/allowMicrophone/,
    );
    expect(state.destroyedCount).toBe(1);
  });

  it('binds a packaged window with a relative page path to app.getAppPath() and denies other file:// or https:// pages', () => {
    delete process.env.ELECTRON_RENDERER_URL;
    const pageUrl = pathToFileURL('/opt/packaged-app/renderer/index.html').href;
    const win = createWindow({ preload: '/app/preload.mjs', page: 'renderer/index.html', title: 'Test', media: true });
    const handlers = state.sessions.get(win.webContents.session)!;

    expect(handlers.check!(win.webContents, 'media', 'file://', {
      mediaType: 'video',
      requestingUrl: pageUrl,
      isMainFrame: true,
    })).toBe(true);
    expect(handlers.check!(win.webContents, 'media', 'file://', {
      mediaType: 'audio',
      requestingUrl: 'file:///tmp/other.html',
      isMainFrame: true,
    })).toBe(false);
    expect(handlers.check!(win.webContents, 'display-capture', 'https://evil.example', {
      requestingUrl: 'https://evil.example/steal',
      isMainFrame: true,
    })).toBe(false);
  });
});
