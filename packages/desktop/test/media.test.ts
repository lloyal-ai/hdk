/**
 * Unified desktop media and display-capture permission policy:
 * microphone, camera, and video-only screen sharing reach authorized windows and origins
 * after per-surface OS consent; display audio, foreign windows, foreign origins,
 * missing user gestures, superseded policies, mid-flight revocations, throwing predicates,
 * and destroyed frames are denied cleanly.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

type AccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

const electron = vi.hoisted(() => ({
  status: {
    microphone: 'not-determined' as AccessStatus,
    camera: 'not-determined' as AccessStatus,
    screen: 'not-determined' as AccessStatus,
  },
  asked: [] as string[],
  answer: { microphone: true, camera: true },
  opened: [] as string[],
  openExternalError: null as Error | null,
  shown: [] as { parent: unknown; type?: string; message: string; detail?: string; buttons: string[]; cancelId?: number }[],
  choice: 0,
  sources: [] as { id: string; name: string }[],
  sourcesError: null as Error | null,
  getSourcesTypes: [] as string[][],
  onGetSources: null as (() => void) | null,
  onGetStatus: null as ((kind: string) => void) | null,
  frameOwners: new Map<unknown, unknown>(),
  windowForContents: null as ((contents: { id: number; isDestroyed?: () => boolean }) => unknown) | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: (contents: { id: number; isDestroyed?: () => boolean }) => {
      if (contents.isDestroyed?.()) throw new Error('Object has been destroyed');
      if (electron.windowForContents) return electron.windowForContents(contents);
      return { window: contents.id, isDestroyed: () => false };
    },
  },
  dialog: {
    showMessageBox: (...args: unknown[]) => {
      const [parent, options] = args.length === 2 ? args : [null, args[0]];
      if (parent && (parent as { isDestroyed?: () => boolean }).isDestroyed?.()) {
        throw new Error('Object has been destroyed');
      }
      const o = options as { type?: string; message: string; detail?: string; buttons: string[]; cancelId?: number };
      electron.shown.push({ parent, type: o.type, message: o.message, detail: o.detail, buttons: o.buttons, cancelId: o.cancelId });
      return Promise.resolve({ response: electron.choice, checkboxChecked: false });
    },
  },
  shell: {
    openExternal: (url: string) => {
      electron.opened.push(url);
      return electron.openExternalError ? Promise.reject(electron.openExternalError) : Promise.resolve();
    },
  },
  systemPreferences: {
    getMediaAccessStatus: (kind: 'microphone' | 'camera' | 'screen') => {
      electron.onGetStatus?.(kind);
      return electron.status[kind];
    },
    askForMediaAccess: (kind: 'microphone' | 'camera') => {
      electron.asked.push(kind);
      return Promise.resolve(electron.answer[kind]);
    },
  },
  desktopCapturer: {
    getSources: (opts: { types: string[] }) => {
      electron.getSourcesTypes.push(opts.types);
      electron.onGetSources?.();
      if (electron.sourcesError) return Promise.reject(electron.sourcesError);
      return Promise.resolve(electron.sources);
    },
  },
  webContents: {
    fromFrame: (frame: unknown) => electron.frameOwners.get(frame),
  },
}));

import {
  allowMedia,
  cameraConsent,
  installMediaPermissions,
  microphoneConsent,
  pickDisplaySource,
  prepareMicrophone,
  screenConsent,
} from '../src/media';
import type { MediaRequestOrigin } from '../src/media';
import { allowMicrophone } from '../src/microphone';
import type {
  DesktopCapturerSource,
  DisplayMediaRequestHandlerHandlerRequest,
  DisplayMediaRequestHandlerOpts,
  Session,
  Streams,
  WebContents,
  WebFrameMain,
} from 'electron';

type Check = Parameters<Session['setPermissionCheckHandler']>[0];
type Request = Parameters<Session['setPermissionRequestHandler']>[0];
type DisplayHandler = Parameters<Session['setDisplayMediaRequestHandler']>[0];

function fakeSession() {
  const handlers: {
    check?: Check;
    request?: Request;
    display?: DisplayHandler;
    displayOpts?: DisplayMediaRequestHandlerOpts;
  } = {};
  const session = {
    setPermissionCheckHandler: (h: Check) => { handlers.check = h; },
    setPermissionRequestHandler: (h: Request) => { handlers.request = h; },
    setDisplayMediaRequestHandler: (h: DisplayHandler, opts?: DisplayMediaRequestHandlerOpts) => {
      handlers.display = h;
      handlers.displayOpts = opts;
    },
  } as unknown as Session;
  return { session, handlers };
}

type FakeContents = WebContents & {
  _destroyed: boolean;
  _url: string;
  _events: EventEmitter;
};

function fakeContents(id: number, destroyed = false, url = 'file:///app/index.html'): FakeContents {
  const events = new EventEmitter();
  const c = {
    id,
    _destroyed: destroyed,
    _url: url,
    _events: events,
    isDestroyed: () => c._destroyed,
    getURL: () => c._url,
    on: (ev: string, fn: (...args: unknown[]) => void) => { events.on(ev, fn); return c; },
    off: (ev: string, fn: (...args: unknown[]) => void) => { events.off(ev, fn); return c; },
  };
  return c as unknown as FakeContents;
}

type FakeFrame = WebFrameMain & {
  detached: boolean;
  _destroyed: boolean;
  isDestroyed: () => boolean;
  url: string;
  origin: string;
  parent: WebFrameMain | null;
};

function fakeFrame(
  owner: WebContents | undefined,
  opts: {
    detached?: boolean;
    destroyed?: boolean;
    throwOnDestroyed?: boolean;
    url?: string;
    origin?: string;
    parent?: WebFrameMain | null;
  } = {},
): FakeFrame {
  const f = {
    detached: opts.detached ?? false,
    _destroyed: opts.destroyed ?? false,
    isDestroyed: () => {
      if (opts.throwOnDestroyed) throw new Error('RenderFrameHost disposed');
      return f._destroyed;
    },
    url: opts.url ?? 'file:///app/index.html',
    origin: opts.origin ?? 'file://',
    parent: opts.parent === undefined ? null : opts.parent,
  } as FakeFrame;
  if (owner !== undefined) electron.frameOwners.set(f, owner);
  return f;
}

const askPermission = (handlers: { request?: Request }, contents: WebContents, permission: string, details: object = {}) =>
  new Promise<boolean>((resolve) =>
    handlers.request!(contents, permission as never, resolve, { isMainFrame: true, ...details } as never),
  );

/** Flush queued microtasks so async display handlers settle deterministically without timers. */
async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

async function askDisplay(
  handlers: { display?: DisplayHandler },
  request: {
    frame?: WebFrameMain | null;
    getFrame?: () => WebFrameMain | null;
    securityOrigin?: string;
    videoRequested?: boolean;
    audioRequested?: boolean;
    userGesture?: boolean;
    onCallback?: (streams: Streams | null) => void;
  },
): Promise<{ calls: (Streams | null)[] }> {
  const calls: (Streams | null)[] = [];
  const req = {
    get frame() { return request.getFrame ? request.getFrame() : (request.frame ?? null); },
    securityOrigin: request.securityOrigin ?? 'file://',
    videoRequested: request.videoRequested ?? true,
    audioRequested: request.audioRequested ?? false,
    userGesture: request.userGesture ?? true,
  } as DisplayMediaRequestHandlerHandlerRequest;

  handlers.display!(req, (streams) => {
    calls.push(streams);
    request.onCallback?.(streams);
  });
  await flushMicrotasks();
  return { calls };
}

const onPlatform = async (value: string, body: () => Promise<void>): Promise<void> => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value });
  try { await body(); } finally { Object.defineProperty(process, 'platform', platform); }
};
const onDarwin = (body: () => Promise<void>): Promise<void> => onPlatform('darwin', body);

const configFrame = (dictates: boolean, dev: boolean) =>
  ({ type: 'config:loaded', config: { model: dictates ? { transcription: { id: 'asr' } } : { llm: { id: 'x' } } }, dev });

const SCREEN_1 = { id: 'screen:1:0', name: 'Built-in Retina Display' } as DesktopCapturerSource;
const SCREEN_2 = { id: 'screen:2:0', name: 'External Monitor' } as DesktopCapturerSource;
const WINDOW_1 = { id: 'window:42:0', name: 'Browser' } as DesktopCapturerSource;

afterEach(() => {
  // Reset module-level dev flag cleanly between tests.
  prepareMicrophone(configFrame(false, false), () => null);
  electron.status.microphone = 'not-determined';
  electron.status.camera = 'not-determined';
  electron.status.screen = 'not-determined';
  electron.asked = [];
  electron.answer = { microphone: true, camera: true };
  electron.opened = [];
  electron.openExternalError = null;
  electron.shown = [];
  electron.choice = 0;
  electron.sources = [];
  electron.sourcesError = null;
  electron.getSourcesTypes = [];
  electron.onGetSources = null;
  electron.onGetStatus = null;
  electron.frameOwners.clear();
  electron.windowForContents = null;
});

describe('allowMedia permission check and request policy', () => {
  it('grants media audio, media video, audio+video, and display-capture to owned windows, and denies everything else', async () => {
    const ours = fakeContents(1);
    const theirs = fakeContents(2);
    const { session, handlers } = fakeSession();
    const mic = vi.fn(async () => true);
    const cam = vi.fn(async () => true);
    const screen = vi.fn(async () => true);

    allowMedia(session, (c) => c === ours, { consent: { microphone: mic, camera: cam, screen } });

    // Check handler
    expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'audio', isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'video', isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'unknown', isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(ours, 'media', 'file://', { isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(ours, 'display-capture' as never, 'file://', { isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(theirs, 'media', 'file://', { mediaType: 'video', isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(theirs, 'display-capture' as never, 'file://', { isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(null, 'media', 'file://', { mediaType: 'audio', isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(null, 'display-capture' as never, 'file://', { isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(ours, 'geolocation', 'file://', { isMainFrame: true } as never)).toBe(false);

    // Request handler
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(true);
    expect(mic).toHaveBeenCalledTimes(1);
    expect(cam).toHaveBeenCalledTimes(0);

    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['video'] })).toBe(true);
    expect(cam).toHaveBeenCalledTimes(1);

    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'video'] })).toBe(true);
    expect(mic).toHaveBeenCalledTimes(2);
    expect(cam).toHaveBeenCalledTimes(2);

    // Electron passes `PermissionRequest` (no mediaTypes) for `display-capture`; screen consent is enforced here too.
    expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true, requestingUrl: 'file:///app/index.html' })).toBe(true);
    expect(screen).toHaveBeenCalledExactlyOnceWith(ours);

    // Refusals: empty/invalid mediaTypes, foreign contents, other permissions
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: [] })).toBe(false);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'unknown'] })).toBe(false);
    expect(await askPermission(handlers, ours, 'media', {})).toBe(false);
    expect(await askPermission(handlers, theirs, 'media', { mediaTypes: ['video'] })).toBe(false);
    expect(await askPermission(handlers, theirs, 'display-capture', { isMainFrame: true, requestingUrl: 'file:///app/index.html' })).toBe(false);
    expect(await askPermission(handlers, ours, 'notifications', {})).toBe(false);
  });

  it('passes canonical deduplicated MediaRequestOrigin to allows and denies all subframes', async () => {
    const ours = fakeContents(1, false, 'http://localhost:5173/call');
    const { session, handlers } = fakeSession();
    const seen: MediaRequestOrigin[] = [];
    const allows = vi.fn((c: WebContents | null, req: MediaRequestOrigin) => {
      seen.push(req);
      return c === ours && req.origins.every((o) => o === 'http://localhost:5173');
    });
    electron.sources = [SCREEN_1];
    allowMedia(session, allows, { consent: { microphone: async () => true, screen: async () => true } });

    // Trailing-slash URL-form origin and bare origin canonicalize and deduplicate before reaching `allows`
    expect(handlers.check!(ours, 'media', 'http://localhost:5173/', {
      mediaType: 'audio',
      requestingUrl: 'http://localhost:5173/call',
      securityOrigin: 'http://localhost:5173',
      isMainFrame: true,
    } as never)).toBe(true);
    expect(seen[0]).toEqual({
      url: 'http://localhost:5173/call',
      origins: ['http://localhost:5173'],
      isMainFrame: true,
    });

    expect(handlers.check!(ours, 'media', 'https://evil.example/', {
      mediaType: 'audio',
      requestingUrl: 'http://localhost:5173/call',
      securityOrigin: 'http://localhost:5173/',
      isMainFrame: true,
    } as never)).toBe(false);
    expect(seen[1]).toEqual({
      url: 'http://localhost:5173/call',
      origins: ['http://localhost:5173', 'https://evil.example'],
      isMainFrame: true,
    });

    expect(await askPermission(handlers, ours, 'media', {
      mediaTypes: ['audio'],
      requestingUrl: 'http://localhost:5173/call',
      securityOrigin: 'http://localhost:5173/',
      isMainFrame: true,
    })).toBe(true);
    expect(seen[2]).toEqual({
      url: 'http://localhost:5173/call',
      origins: ['http://localhost:5173'],
      isMainFrame: true,
    });

    // Subframes (`isMainFrame: false`, non-null `frame.parent`) AND unconfirmed requests (missing `isMainFrame` / missing `frame.parent`)
    // are denied in the single shared gate before calling `allows`
    const countBeforeSubframes = allows.mock.calls.length;
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', {
      mediaType: 'audio',
      requestingUrl: 'http://localhost:5173/embed',
      isMainFrame: false,
    } as never)).toBe(false);
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', {
      mediaType: 'audio',
      requestingUrl: 'http://localhost:5173/call',
    } as never)).toBe(false);
    expect(await askPermission(handlers, ours, 'media', {
      mediaTypes: ['audio'],
      requestingUrl: 'http://localhost:5173/embed',
      securityOrigin: 'http://localhost:5173',
      isMainFrame: false,
    })).toBe(false);
    expect(await askPermission(handlers, ours, 'media', {
      mediaTypes: ['audio'],
      requestingUrl: 'http://localhost:5173/call',
      securityOrigin: 'http://localhost:5173',
      isMainFrame: undefined,
    })).toBe(false);
    const parentFrame = fakeFrame(ours, { url: 'http://localhost:5173/call', origin: 'http://localhost:5173' });
    const subFrame = fakeFrame(ours, { url: 'http://localhost:5173/embed', origin: 'http://localhost:5173', parent: parentFrame });
    expect((await askDisplay(handlers, { frame: subFrame, securityOrigin: 'http://localhost:5173' })).calls).toEqual([{}]);
    const unknownParentFrame = {
      detached: false,
      isDestroyed: () => false,
      url: 'http://localhost:5173/call',
      origin: 'http://localhost:5173',
    } as unknown as WebFrameMain;
    electron.frameOwners.set(unknownParentFrame, ours);
    expect((await askDisplay(handlers, { frame: unknownParentFrame, securityOrigin: 'http://localhost:5173' })).calls).toEqual([{}]);
    expect(allows).toHaveBeenCalledTimes(countBeforeSubframes);
  });

  it('denies cleanly without throwing when allows returns a Promise/non-boolean or throws, or policy resolver throws', async () => {
    const ours = fakeContents(1);
    const ourFrame = fakeFrame(ours);
    const { session, handlers } = fakeSession();
    electron.sources = [SCREEN_1];

    // Async predicate returning Promise<false> or rejecting must fail closed with zero unhandledRejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      allowMedia(session, (async () => false) as unknown as () => boolean);
      expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
      expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);
      expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true })).toBe(false);
      expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

      allowMedia(session, (async () => { throw new Error('async allows reject'); }) as unknown as () => boolean);
      expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
      expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);
      expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

      // `allowMicrophone` also observes rejected async `owns` promises without unhandledRejection
      const { session: sAsyncMic, handlers: hAsyncMic } = fakeSession();
      allowMicrophone(sAsyncMic, (async () => { throw new Error('async owns reject'); }) as unknown as () => boolean);
      expect(hAsyncMic.check!(ours, 'media', 'file://', { mediaType: 'audio', isMainFrame: true } as never)).toBe(false);
      expect(await askPermission(hAsyncMic, ours, 'media', { mediaTypes: ['audio'], isMainFrame: true })).toBe(false);
      await flushMicrotasks();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    // Re-entrant `allows` that mutates session policy or destroys contents before returning `true` must fail closed
    const { session: sMut, handlers: hMut } = fakeSession();
    const mutContents = fakeContents(20);
    allowMedia(sMut, () => {
      allowMicrophone(sMut, () => false);
      return true;
    });
    expect(hMut.check!(mutContents, 'media', 'file://', { mediaType: 'video' } as never)).toBe(false);

    const { session: sDest, handlers: hDest } = fakeSession();
    const destContents = fakeContents(21);
    allowMedia(sDest, () => {
      destContents._destroyed = true;
      return true;
    });
    expect(hDest.check!(destContents, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
    expect(await askPermission(hDest, fakeContents(22), 'media', { mediaTypes: ['audio'] })).toBe(true);
    const destContents2 = fakeContents(23);
    allowMedia(sDest, () => {
      destContents2._destroyed = true;
      return true;
    });
    expect(await askPermission(hDest, destContents2, 'media', { mediaTypes: ['audio'] })).toBe(false);

    allowMedia(session, (() => 'yes') as unknown as () => boolean);
    expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);

    allowMedia(session, () => { throw new Error('allows boom'); });
    expect(handlers.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);
    expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true })).toBe(false);
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

    const { session: s2, handlers: h2 } = fakeSession();
    installMediaPermissions(s2, () => true, () => { throw new Error('resolver boom'); });
    expect(h2.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
    expect(await askPermission(h2, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);
    expect((await askDisplay(h2, { frame: ourFrame })).calls).toEqual([{}]);

    // Async/thenable policy resolver must fail closed for audio (never treat a Promise object as a valid entry)
    const { session: sAsyncPol, handlers: hAsyncPol } = fakeSession();
    installMediaPermissions(sAsyncPol, () => true, (async () => ({ video: false, display: false })) as unknown as () => undefined);
    expect(hAsyncPol.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
    expect(await askPermission(hAsyncPol, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);

    // First setter throws: untouched host request and display handlers are preserved (never cleared to null)
    const hostRequest = vi.fn() as unknown as Request;
    const hostDisplay = vi.fn() as unknown as DisplayHandler;
    const firstThrowHandlers: { check?: Check; request?: Request; display?: DisplayHandler } = {
      request: hostRequest,
      display: hostDisplay,
    };
    const firstThrowSession = {
      setPermissionCheckHandler: () => { throw new Error('check setter failed'); },
      setPermissionRequestHandler: (h: Request) => { firstThrowHandlers.request = h; },
      setDisplayMediaRequestHandler: (h: DisplayHandler) => { firstThrowHandlers.display = h; },
    } as unknown as Session;
    expect(() => installMediaPermissions(firstThrowSession, () => true, { video: false, display: false }, 'window')).toThrow(
      /check setter failed/,
    );
    expect(firstThrowHandlers.request).toBe(hostRequest);
    expect(firstThrowHandlers.display).toBe(hostDisplay);

    // Later setter throws on fresh session: already-installed handlers stay fail-closed (never cleared to allow-all null),
    // untouched display handler stays intact, and a retry installs cleanly
    let failDisplay = true;
    const flakyHandlers: { check?: Check; request?: Request; display?: DisplayHandler } = { display: hostDisplay };
    const flakySession = {
      setPermissionCheckHandler: (h: Check) => { flakyHandlers.check = h; },
      setPermissionRequestHandler: (h: Request) => { flakyHandlers.request = h; },
      setDisplayMediaRequestHandler: (h: DisplayHandler) => {
        if (failDisplay) throw new Error('register failed');
        flakyHandlers.display = h;
      },
    } as unknown as Session;
    expect(() => installMediaPermissions(flakySession, () => true, { video: false, display: false }, 'window')).toThrow(
      /register failed/,
    );
    expect(flakyHandlers.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
    expect(await askPermission(flakyHandlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);
    expect(flakyHandlers.display).toBe(hostDisplay);
    failDisplay = false;
    installMediaPermissions(flakySession, (c) => c === ours, { video: true, display: true }, 'window');
    expect(flakyHandlers.check!(ours, 'media', 'file://', { mediaType: 'video', isMainFrame: true } as never)).toBe(true);
    expect(flakyHandlers.display).not.toBe(hostDisplay);

    // Failed re-install on an active direct session rolls back to the previously active handlers
    let failReplace = false;
    const rollbackHandlers: { check?: Check; request?: Request; display?: DisplayHandler } = {};
    const rollbackSession = {
      setPermissionCheckHandler: (h: Check) => { rollbackHandlers.check = h; },
      setPermissionRequestHandler: (h: Request) => { rollbackHandlers.request = h; },
      setDisplayMediaRequestHandler: (h: DisplayHandler) => {
        if (failReplace) throw new Error('replace failed');
        rollbackHandlers.display = h;
      },
    } as unknown as Session;
    allowMedia(rollbackSession, (c) => c === ours);
    failReplace = true;
    expect(() => allowMicrophone(rollbackSession, () => false)).toThrow(/replace failed/);
    failReplace = false;
    expect(rollbackHandlers.check!(ours, 'media', 'file://', { mediaType: 'video', isMainFrame: true } as never)).toBe(true);

    // `allowMicrophone` denies both explicit subframes (`isMainFrame: false`) and unconfirmed (`isMainFrame: undefined`) requests
    const { session: sMic, handlers: hMic } = fakeSession();
    allowMicrophone(sMic, (c) => c === ours, async () => true);
    expect(hMic.check!(ours, 'media', 'https://evil.example', { mediaType: 'audio', isMainFrame: false } as never)).toBe(false);
    expect(hMic.check!(ours, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);
    expect(await askPermission(hMic, ours, 'media', { mediaTypes: ['audio'], requestingUrl: 'https://evil.example', isMainFrame: false })).toBe(false);
    expect(await askPermission(hMic, ours, 'media', { mediaTypes: ['audio'], isMainFrame: undefined })).toBe(false);

    // Malformed (non-function / non-object) hooks are rejected at registration instead of silently defaulting
    const { session: sMalformed } = fakeSession();
    expect(() => allowMedia(sMalformed, () => true, false as never)).toThrow(TypeError);
    expect(() => allowMedia(sMalformed, () => true, null as never)).toThrow(TypeError);
    expect(() => allowMedia(sMalformed, () => true, { consent: { screen: false as unknown as () => Promise<boolean> } })).toThrow(TypeError);
    expect(() => allowMedia(sMalformed, () => true, { consent: 'bad' as unknown as Record<string, never> })).toThrow(TypeError);
    expect(() => allowMedia(sMalformed, () => true, { pickSource: 123 as unknown as () => Promise<null> })).toThrow(TypeError);
    expect(() => allowMicrophone(sMalformed, () => true, false as unknown as () => Promise<boolean>)).toThrow(TypeError);
  });

  it('handles contents teardown, reloads, SPA in-page reauthorization, lazy getter throws, and prototype hook receivers', async () => {
    // 1. Identity-only `allows` still fails closed when WebContents closes while mic consent is pending
    const closing = fakeContents(10);
    let resolveMic!: (v: boolean) => void;
    const camSpy = vi.fn(async () => true);
    const { session: sClose, handlers: hClose } = fakeSession();
    allowMedia(sClose, (c) => c === closing, {
      consent: {
        microphone: () => new Promise<boolean>((r) => { resolveMic = r; }),
        camera: camSpy,
      },
    });
    const pendingClose = askPermission(hClose, closing, 'media', { mediaTypes: ['audio', 'video'], isMainFrame: true });
    closing._destroyed = true;
    resolveMic(true);
    expect(await pendingClose).toBe(false);
    expect(camSpy).not.toHaveBeenCalled();
    expect(hClose.check!(closing, 'media', 'file://', { mediaType: 'audio' } as never)).toBe(false);

    // 2. Main-frame navigation while mic consent is pending denies before camera consent
    const navContents = fakeContents(11, false, 'http://localhost:5173/call');
    let resolveNavMic!: (v: boolean) => void;
    const navCamSpy = vi.fn(async () => true);
    const { session: sNav, handlers: hNav } = fakeSession();
    allowMedia(sNav, (c) => c === navContents, {
      consent: {
        microphone: () => new Promise<boolean>((r) => { resolveNavMic = r; }),
        camera: navCamSpy,
      },
    });
    const pendingNav = askPermission(hNav, navContents, 'media', {
      mediaTypes: ['audio', 'video'],
      requestingUrl: 'http://localhost:5173/call',
      isMainFrame: true,
    });
    navContents._url = 'https://evil.example/hijack';
    resolveNavMic(true);
    expect(await pendingNav).toBe(false);
    expect(navCamSpy).not.toHaveBeenCalled();

    // 3. Same-URL reload (`did-navigate` / `did-start-navigation`) while mic consent is pending
    //    denies before camera consent even though URL, origin, and frame liveness stay identical
    const reloadContents = fakeContents(12, false, 'http://localhost:5173/call');
    let resolveReloadMic!: (v: boolean) => void;
    const reloadCamSpy = vi.fn(async () => true);
    const { session: sReload, handlers: hReload } = fakeSession();
    allowMedia(sReload, (c) => c === reloadContents, {
      consent: {
        microphone: () => new Promise<boolean>((r) => { resolveReloadMic = r; }),
        camera: reloadCamSpy,
      },
    });
    const pendingReload = askPermission(hReload, reloadContents, 'media', {
      mediaTypes: ['audio', 'video'],
      requestingUrl: 'http://localhost:5173/call',
      isMainFrame: true,
    });
    // Simulate a same-URL reload: URL does not change, `did-navigate` fires and disposes listeners immediately
    reloadContents._events.emit('did-navigate', {}, 'http://localhost:5173/call', 200, 'OK');
    expect(reloadContents._events.listenerCount('did-navigate')).toBe(0);
    resolveReloadMic(true);
    expect(await pendingReload).toBe(false);
    expect(reloadCamSpy).not.toHaveBeenCalled();

    // 4. Same-URL reload while display picker is open -> selecting a source returns `{}` and disposes listeners
    electron.sources = [SCREEN_1];
    const reloadDisplayContents = fakeContents(13, false, 'http://localhost:5173/call');
    const reloadFrame = fakeFrame(reloadDisplayContents, { url: 'http://localhost:5173/call', origin: 'http://localhost:5173' });
    let resolveReloadPicker!: (s: DesktopCapturerSource | null) => void;
    const { session: sReloadDisp, handlers: hReloadDisp } = fakeSession();
    allowMedia(sReloadDisp, (c) => c === reloadDisplayContents, {
      consent: { screen: async () => true },
      pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolveReloadPicker = r; }),
    });
    const reloadDispCalls: (Streams | null)[] = [];
    hReloadDisp.display!(
      { frame: reloadFrame, securityOrigin: 'http://localhost:5173', videoRequested: true, audioRequested: false, userGesture: true } as DisplayMediaRequestHandlerHandlerRequest,
      (s) => reloadDispCalls.push(s),
    );
    await flushMicrotasks();
    // Same-URL reload begins (`isSameDocument: false, isMainFrame: true`) -> disposes listeners immediately
    reloadDisplayContents._events.emit('did-start-navigation', { isSameDocument: false, isMainFrame: true });
    expect(reloadDisplayContents._events.listenerCount('did-start-navigation')).toBe(0);
    resolveReloadPicker(SCREEN_1);
    await flushMicrotasks();
    expect(reloadDispCalls).toEqual([{}]);

    // 5. Same-document SPA path/fragment change (`did-navigate-in-page`) updates the bound URL
    //    and reauthorizes against it for both media consent and display capture
    const spaContents = fakeContents(14, false, 'http://localhost:5173/call');
    let resolveSpaMic!: (v: boolean) => void;
    const seenSpaUrls: (string | undefined)[] = [];
    const { session: sSpa, handlers: hSpa } = fakeSession();
    allowMedia(sSpa, (c, req) => {
      seenSpaUrls.push(req.url);
      return c === spaContents && (req.url?.startsWith('http://localhost:5173/call') ?? false);
    }, {
      consent: {
        microphone: () => new Promise<boolean>((r) => { resolveSpaMic = r; }),
        screen: async () => true,
      },
      pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolveReloadPicker = r; }),
    });
    const pendingSpa = askPermission(hSpa, spaContents, 'media', {
      mediaTypes: ['audio'],
      requestingUrl: 'http://localhost:5173/call',
      isMainFrame: true,
    });
    spaContents._events.emit('did-start-navigation', { isSameDocument: true, isMainFrame: true });
    spaContents._url = 'http://localhost:5173/call/room2#mic';
    spaContents._events.emit('did-navigate-in-page', {}, 'http://localhost:5173/call/room2#mic', true);
    resolveSpaMic(true);
    expect(await pendingSpa).toBe(true);
    expect(seenSpaUrls.at(-1)).toBe('http://localhost:5173/call/room2#mic');
    expect(spaContents._events.listenerCount('did-navigate-in-page')).toBe(0);

    // Same-document route change during open display picker also succeeds after reauthorization
    const spaFrame = fakeFrame(spaContents, { url: 'http://localhost:5173/call/room2#mic', origin: 'http://localhost:5173' });
    const spaDispCalls: (Streams | null)[] = [];
    hSpa.display!(
      { frame: spaFrame, securityOrigin: 'http://localhost:5173', videoRequested: true, audioRequested: false, userGesture: true } as DisplayMediaRequestHandlerHandlerRequest,
      (s) => spaDispCalls.push(s),
    );
    await flushMicrotasks();
    spaContents._events.emit('did-start-navigation', { isSameDocument: true, isMainFrame: true });
    spaContents._url = 'http://localhost:5173/call/room2#share';
    spaFrame.url = 'http://localhost:5173/call/room2#share';
    spaContents._events.emit('did-navigate-in-page', {}, 'http://localhost:5173/call/room2#share', true);
    resolveReloadPicker(SCREEN_1);
    await flushMicrotasks();
    expect(spaDispCalls).toEqual([{ video: SCREEN_1 }]);
    expect(spaContents._events.listenerCount('did-navigate-in-page')).toBe(0);

    // 6. Throwing `consent.screen` getter on a dynamic policySource still answers `{}` and disposes listeners
    const getterContents = fakeContents(15, false, 'http://localhost:5173/call');
    const getterFrame = fakeFrame(getterContents, { url: 'http://localhost:5173/call', origin: 'http://localhost:5173' });
    const { session: sGetter, handlers: hGetter } = fakeSession();
    const hostileConsent = Object.defineProperty({}, 'screen', {
      enumerable: true,
      get() { throw new Error('lazy screen getter boom'); },
    });
    installMediaPermissions(sGetter, (c) => c === getterContents, () => ({ video: true, display: true, consent: hostileConsent }));
    expect((await askDisplay(hGetter, { frame: getterFrame, securityOrigin: 'http://localhost:5173' })).calls).toEqual([{}]);
    expect(getterContents._events.listenerCount('did-navigate')).toBe(0);

    // 7. Direct `allowMedia` snapshots and preserves class prototype receivers (`this`) on consent & pickSource
    class DirectConsent {
      private allowMic = true;
      private allowScreen = true;
      async microphone(): Promise<boolean> { return this.allowMic; }
      async screen(): Promise<boolean> { return this.allowScreen; }
    }
    class DirectMediaOpts {
      consent = new DirectConsent();
      private index = 0;
      async pickSource(sources: DesktopCapturerSource[]): Promise<DesktopCapturerSource | null> {
        return sources[this.index] ?? null;
      }
    }
    const { session: sProto, handlers: hProto } = fakeSession();
    const protoContents = fakeContents(16, false, 'http://localhost:5173/call');
    const protoFrame = fakeFrame(protoContents, { url: 'http://localhost:5173/call', origin: 'http://localhost:5173' });
    allowMedia(sProto, (c) => c === protoContents, new DirectMediaOpts());
    expect(await askPermission(hProto, protoContents, 'media', { mediaTypes: ['audio'], isMainFrame: true })).toBe(true);
    expect((await askDisplay(hProto, { frame: protoFrame, securityOrigin: 'http://localhost:5173' })).calls).toEqual([{ video: SCREEN_1 }]);
  });

  it('requires every requested mediaType and display-capture consent to pass and denies on refusal, rejection, or sync throw', async () => {
    const ours = fakeContents(1);
    const { session, handlers } = fakeSession();

    const cam = vi.fn(async () => true);
    allowMedia(session, () => true, { consent: { microphone: async () => false, camera: cam } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'video'] })).toBe(false);
    expect(cam).not.toHaveBeenCalled();

    allowMedia(session, () => true, { consent: { microphone: async () => true, camera: async () => false } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'video'] })).toBe(false);

    allowMedia(session, () => true, { consent: { camera: async () => { throw new Error('tcc error'); } } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['video'] })).toBe(false);

    allowMedia(session, () => true, { consent: { screen: async () => false } });
    expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true })).toBe(false);

    allowMedia(session, () => true, { consent: { screen: async () => { throw new Error('screen tcc error'); } } });
    expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true })).toBe(false);

    // Synchronous throw from a non-async caller-supplied `consent.screen` still resolves callback(false)
    allowMedia(session, () => true, {
      consent: {
        screen: (() => { throw new Error('sync screen throw'); }) as unknown as () => Promise<boolean>,
      },
    });
    expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true })).toBe(false);
  });

  it('denies in-flight consent and picker grants when allows is revoked mid-request or frame navigates', async () => {
    const ours = fakeContents(1);
    const ourFrame = fakeFrame(ours, { url: 'http://localhost:5173/call', origin: 'http://localhost:5173' });
    electron.sources = [SCREEN_1];

    // 1. Revoke `allows` after mic resolves, before camera consent starts -> camera is never prompted, denied
    let authorized = true;
    const camSpy = vi.fn(async () => true);
    let resolveMic!: (v: boolean) => void;
    const { session: s1, handlers: h1 } = fakeSession();
    allowMedia(s1, (c) => c === ours && authorized, {
      consent: {
        microphone: () => new Promise<boolean>((r) => { resolveMic = r; }),
        camera: camSpy,
      },
    });
    const pendingBoth = askPermission(h1, ours, 'media', { mediaTypes: ['audio', 'video'] });
    authorized = false;
    resolveMic(true);
    expect(await pendingBoth).toBe(false);
    expect(camSpy).not.toHaveBeenCalled();

    // 2a. Revoke `allows` before queued display-capture consent even runs -> screen consent not invoked, denied
    authorized = true;
    const queuedScreenSpy = vi.fn(async () => true);
    const { session: sQueued, handlers: hQueued } = fakeSession();
    allowMedia(sQueued, (c) => c === ours && authorized, { consent: { screen: queuedScreenSpy } });
    const pendingQueuedScreen = askPermission(hQueued, ours, 'display-capture', { isMainFrame: true });
    authorized = false;
    expect(await pendingQueuedScreen).toBe(false);
    expect(queuedScreenSpy).not.toHaveBeenCalled();

    // 2b. Revoke `allows` while camera consent and display-capture consent are awaiting resolution -> denied
    authorized = true;
    let resolveCam!: (v: boolean) => void;
    let resolveScreenPerm!: (v: boolean) => void;
    const { session: s2, handlers: h2 } = fakeSession();
    allowMedia(s2, (c) => c === ours && authorized, {
      consent: {
        camera: () => new Promise<boolean>((r) => { resolveCam = r; }),
        screen: () => new Promise<boolean>((r) => { resolveScreenPerm = r; }),
      },
    });
    const pendingCam = askPermission(h2, ours, 'media', { mediaTypes: ['video'] });
    const pendingDisplayPerm = askPermission(h2, ours, 'display-capture', { isMainFrame: true });
    await flushMicrotasks();
    authorized = false;
    resolveCam(true);
    resolveScreenPerm(true);
    expect(await pendingCam).toBe(false);
    expect(await pendingDisplayPerm).toBe(false);

    // 3. Revoke `allows` while display picker is open -> selecting a source still returns `{}`
    authorized = true;
    let resolvePicker!: (s: DesktopCapturerSource | null) => void;
    const { session: s3, handlers: h3 } = fakeSession();
    allowMedia(s3, (c, req) => c === ours && authorized && req.url === 'http://localhost:5173/call', {
      consent: { screen: async () => true },
      pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolvePicker = r; }),
    });
    const pickerCalls: (Streams | null)[] = [];
    h3.display!(
      { frame: ourFrame, securityOrigin: 'http://localhost:5173', videoRequested: true, audioRequested: false, userGesture: true } as DisplayMediaRequestHandlerHandlerRequest,
      (s) => pickerCalls.push(s),
    );
    await flushMicrotasks();
    authorized = false;
    resolvePicker(SCREEN_1);
    await flushMicrotasks();
    expect(pickerCalls).toEqual([{}]);

    // 4. Frame navigates to a foreign URL while display picker is open -> selecting a source returns `{}`
    authorized = true;
    const navFrame = fakeFrame(ours, { url: 'http://localhost:5173/call', origin: 'http://localhost:5173' });
    const navCalls: (Streams | null)[] = [];
    h3.display!(
      { frame: navFrame, securityOrigin: 'http://localhost:5173', videoRequested: true, audioRequested: false, userGesture: true } as DisplayMediaRequestHandlerHandlerRequest,
      (s) => navCalls.push(s),
    );
    await flushMicrotasks();
    navFrame.url = 'https://evil.example/hijack';
    resolvePicker(SCREEN_1);
    await flushMicrotasks();
    expect(navCalls).toEqual([{}]);
  });

  it('revokes display-capture and denies in-flight consent and picker grants when switching from allowMedia to allowMicrophone', async () => {
    const ours = fakeContents(1);
    const ourFrame = fakeFrame(ours);
    const { session, handlers } = fakeSession();
    electron.sources = [SCREEN_1];

    // 1. In-flight camera consent and display-capture consent both resolve true AFTER downgrade -> denied
    let resolveCam!: (v: boolean) => void;
    let resolveScreenReq!: (v: boolean) => void;
    let resolvePicker!: (s: DesktopCapturerSource | null) => void;

    allowMedia(session, (c) => c === ours, {
      consent: {
        camera: () => new Promise<boolean>((r) => { resolveCam = r; }),
        screen: () => new Promise<boolean>((r) => { resolveScreenReq = r; }),
      },
      pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolvePicker = r; }),
    });

    const pendingCam = askPermission(handlers, ours, 'media', { mediaTypes: ['video'] });
    const pendingDisplayPerm = askPermission(handlers, ours, 'display-capture', { isMainFrame: true });

    const displayCalls: (Streams | null)[] = [];
    const req = {
      frame: ourFrame,
      securityOrigin: 'file://',
      videoRequested: true,
      audioRequested: false,
      userGesture: true,
    } as DisplayMediaRequestHandlerHandlerRequest;

    const { session: pickerSession, handlers: pickerHandlers } = fakeSession();
    allowMedia(pickerSession, (c) => c === ours, {
      consent: { screen: async () => true },
      pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolvePicker = r; }),
    });
    pickerHandlers.display!(req, (streams) => displayCalls.push(streams));
    await flushMicrotasks();

    // Downgrade both sessions to audio-only `allowMicrophone` while grants are pending
    allowMicrophone(session, (c) => c === ours, async () => true);
    allowMicrophone(pickerSession, (c) => c === ours, async () => true);

    resolveCam(true);
    resolveScreenReq(true);
    resolvePicker(SCREEN_1);
    await flushMicrotasks();

    expect(await pendingCam).toBe(false);
    expect(await pendingDisplayPerm).toBe(false);
    expect(displayCalls).toEqual([{}]);

    // Subsequent requests on the downgraded session stay denied
    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });
    expect(handlers.check!(ours, 'display-capture' as never, 'file://', {} as never)).toBe(false);
    expect(await askPermission(handlers, ours, 'display-capture', { isMainFrame: true })).toBe(false);
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

    // Still skips destroyed/detached frames on the revoking display handler
    expect((await askDisplay(handlers, { frame: fakeFrame(ours, { destroyed: true }) })).calls).toEqual([]);
    expect((await askDisplay(handlers, { frame: fakeFrame(fakeContents(1, true)) })).calls).toEqual([]);
  });
});

describe('separate macOS TCC consent for microphone, camera, and screen', () => {
  it('handles every TCC status for camera and opens Privacy_Camera on refusal', async () => {
    const ours = fakeContents(1);
    await onDarwin(async () => {
      electron.status.camera = 'not-determined';
      expect(await cameraConsent(ours)).toBe(true);
      expect(electron.asked).toEqual(['camera']);

      electron.status.camera = 'unknown';
      electron.answer.camera = false;
      expect(await cameraConsent(ours)).toBe(false);
      expect(electron.asked).toEqual(['camera', 'camera']);

      electron.status.camera = 'granted';
      expect(await cameraConsent(ours)).toBe(true);
      expect(electron.asked).toHaveLength(2);

      electron.status.camera = 'denied';
      electron.choice = 0;
      expect(await cameraConsent(ours)).toBe(false);
      expect(electron.shown.at(-1)?.message).toBe('Camera access is off for this app');
      expect(electron.shown.at(-1)?.detail).toContain('Camera');
      expect(electron.shown.at(-1)?.detail).not.toContain('Started from a terminal');
      expect(electron.opened).toEqual(['x-apple.systempreferences:com.apple.preference.security?Privacy_Camera']);

      electron.status.camera = 'restricted';
      electron.choice = 1;
      expect(await cameraConsent(ours)).toBe(false);
      expect(electron.opened).toHaveLength(1);
    });

    await onPlatform('linux', async () => {
      electron.status.camera = 'denied';
      expect(await cameraConsent(ours)).toBe(true);
    });
  });

  it('handles every TCC status for screen without calling askForMediaAccess and opens Privacy_ScreenCapture on refusal', async () => {
    const ours = fakeContents(1);
    await onDarwin(async () => {
      for (const status of ['granted', 'not-determined', 'unknown'] as const) {
        electron.status.screen = status;
        expect(await screenConsent(ours)).toBe(true);
      }
      expect(electron.asked).toEqual([]);
      expect(electron.shown).toEqual([]);

      electron.status.screen = 'denied';
      electron.choice = 0;
      expect(await screenConsent(ours)).toBe(false);
      expect(electron.shown.at(-1)?.message).toBe('Screen Recording is off for this app');
      expect(electron.shown.at(-1)?.detail).toContain('Screen Recording');
      expect(electron.opened).toEqual(['x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']);

      electron.status.screen = 'restricted';
      electron.choice = 1;
      expect(await screenConsent(ours)).toBe(false);
      expect(electron.opened).toHaveLength(1);
      expect(electron.asked).toEqual([]);
    });

    await onPlatform('win32', async () => {
      electron.status.screen = 'denied';
      expect(await screenConsent(ours)).toBe(true);
    });
  });

  it('shares the single dev flag from prepareMicrophone across microphone, camera, and screen refusal notes', async () => {
    const ours = fakeContents(1);
    await onDarwin(async () => {
      prepareMicrophone(configFrame(false, true), () => ours);
      electron.status.microphone = 'denied';
      electron.status.camera = 'denied';
      electron.status.screen = 'denied';
      electron.choice = 0;

      expect(await microphoneConsent(ours)).toBe(false);
      expect(await cameraConsent(ours)).toBe(false);
      expect(await screenConsent(ours)).toBe(false);

      expect(electron.shown.map((s) => s.detail?.includes('Started from a terminal'))).toEqual([true, true, true]);
      expect(electron.opened).toEqual([
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      ]);
    });
  });

  it('swallows shell.openExternal rejections cleanly without changing refusal result', async () => {
    const ours = fakeContents(1);
    await onDarwin(async () => {
      electron.status.camera = 'denied';
      electron.choice = 0;
      electron.openExternalError = new Error('System Settings unavailable');
      expect(await cameraConsent(ours)).toBe(false);
      expect(electron.opened).toEqual(['x-apple.systempreferences:com.apple.preference.security?Privacy_Camera']);
    });
  });

  it('falls back to a parentless dialog when WebContents or BrowserWindow is already destroyed', async () => {
    await onDarwin(async () => {
      electron.status.camera = 'denied';
      electron.choice = 1;

      const destroyedContents = fakeContents(1, true);
      expect(await cameraConsent(destroyedContents)).toBe(false);
      expect(electron.shown.at(-1)?.parent).toBeNull();

      const liveContents = fakeContents(2);
      electron.windowForContents = () => ({ window: 2, isDestroyed: () => true });
      expect(await cameraConsent(liveContents)).toBe(false);
      expect(electron.shown.at(-1)?.parent).toBeNull();
    });
  });
});

describe('setDisplayMediaRequestHandler policy and fallback picker', () => {
  it('keeps useSystemPicker disabled on every platform so display-audio refusal and screen consent always run', async () => {
    await onDarwin(async () => {
      const { session, handlers } = fakeSession();
      allowMedia(session, () => true);
      expect(handlers.displayOpts).toEqual({ useSystemPicker: false });

      const { session: s2, handlers: h2 } = fakeSession();
      allowMedia(s2, () => true, { pickSource: async () => null });
      expect(h2.displayOpts).toEqual({ useSystemPicker: false });
    });
    await onPlatform('linux', async () => {
      const { session, handlers } = fakeSession();
      allowMedia(session, () => true);
      expect(handlers.displayOpts).toEqual({ useSystemPicker: false });
    });
  });

  it('refuses foreign contents, null contents, missing userGesture, videoRequested: false, and audioRequested: true', async () => {
    const ours = fakeContents(1);
    const theirs = fakeContents(2);
    const ourFrame = fakeFrame(ours);
    const theirFrame = fakeFrame(theirs);
    const orphanFrame = fakeFrame(undefined);
    const screen = vi.fn(async () => true);
    const { session, handlers } = fakeSession();
    electron.sources = [SCREEN_1];
    allowMedia(session, (c) => c === ours, { consent: { screen } });

    expect((await askDisplay(handlers, { frame: theirFrame })).calls).toEqual([{}]);
    expect((await askDisplay(handlers, { frame: orphanFrame })).calls).toEqual([{}]);
    expect((await askDisplay(handlers, { frame: ourFrame, userGesture: false })).calls).toEqual([{}]);
    expect((await askDisplay(handlers, { frame: ourFrame, videoRequested: false })).calls).toEqual([{}]);
    expect((await askDisplay(handlers, { frame: ourFrame, videoRequested: true, audioRequested: true })).calls).toEqual([{}]);
    expect(screen).not.toHaveBeenCalled();
    expect(electron.getSourcesTypes).toEqual([]);
  });

  it('does not invoke callback when frame is null, detached, destroyed, throws on inspection, disappears mid-request, or callback throws', async () => {
    const ours = fakeContents(1);
    const { session, handlers } = fakeSession();
    electron.sources = [SCREEN_1];
    allowMedia(session, (c) => c === ours, { consent: { screen: async () => true } });

    expect((await askDisplay(handlers, { frame: null })).calls).toEqual([]);
    expect((await askDisplay(handlers, { frame: fakeFrame(ours, { detached: true }) })).calls).toEqual([]);
    expect((await askDisplay(handlers, { frame: fakeFrame(ours, { destroyed: true }) })).calls).toEqual([]);
    expect((await askDisplay(handlers, { frame: fakeFrame(ours, { throwOnDestroyed: true }) })).calls).toEqual([]);
    expect((await askDisplay(handlers, { frame: fakeFrame(fakeContents(1, true)) })).calls).toEqual([]);

    // Dynamic `request.frame` getter returning null after `getSources` starts
    let currentFrame: WebFrameMain | null = fakeFrame(ours);
    electron.onGetSources = () => { currentFrame = null; };
    expect((await askDisplay(handlers, { getFrame: () => currentFrame })).calls).toEqual([]);

    // Frame destroyed (`isDestroyed() === true`) while awaiting `screen(contents)`
    electron.onGetSources = null;
    const destroyedMidRequest = fakeFrame(ours);
    const { session: sDestroyed, handlers: hDestroyed } = fakeSession();
    allowMedia(sDestroyed, (c) => c === ours, {
      consent: { screen: async () => { destroyedMidRequest._destroyed = true; return true; } },
    });
    expect((await askDisplay(hDestroyed, { frame: destroyedMidRequest })).calls).toEqual([]);

    // Frame detaches while awaiting `screen(contents)`
    const detachingFrame = fakeFrame(ours);
    const { session: sScreen, handlers: hScreen } = fakeSession();
    allowMedia(sScreen, (c) => c === ours, {
      consent: { screen: async () => { detachingFrame.detached = true; return true; } },
    });
    expect((await askDisplay(hScreen, { frame: detachingFrame })).calls).toEqual([]);

    // WebContents destroyed while awaiting `pickSource`
    const dying = fakeContents(3);
    const dyingFrame = fakeFrame(dying);
    const { session: s2, handlers: h2 } = fakeSession();
    allowMedia(s2, (c) => c === dying, {
      consent: { screen: async () => true },
      pickSource: async (sources) => { dying._destroyed = true; return sources[0]!; },
    });
    expect((await askDisplay(h2, { frame: dyingFrame })).calls).toEqual([]);

    // Throwing callback is caught once and never double-invoked
    const throwingFrame = fakeFrame(ours);
    const result = await askDisplay(handlers, {
      frame: throwingFrame,
      onCallback: () => { throw new Error('frame disposed during callback'); },
    });
    expect(result.calls).toHaveLength(1);
  });

  it('handles zero sources, one source, multiple screens dialog choice, empty source names, and cancellation without falling back to primary', async () => {
    const ours = fakeContents(1);
    const ourFrame = fakeFrame(ours);
    const { session, handlers } = fakeSession();
    allowMedia(session, (c) => c === ours, { consent: { screen: async () => true } });

    // Zero sources -> callback({}) without showing dialog; built-in fallback requests ['screen'] only
    electron.sources = [];
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);
    expect(electron.getSourcesTypes).toEqual([['screen']]);
    expect(electron.shown).toEqual([]);

    // One source -> picks directly without showing dialog, video only
    electron.sources = [SCREEN_1];
    const single = await askDisplay(handlers, { frame: ourFrame });
    expect(single.calls).toEqual([{ video: SCREEN_1 }]);
    expect('audio' in (single.calls[0] ?? {})).toBe(false);
    expect(electron.shown).toEqual([]);

    // Multiple sources -> shows native dialog, sanitizes blank names, returns chosen non-primary source
    const unnamed = { id: 'screen:3:0', name: '   ' } as DesktopCapturerSource;
    electron.sources = [SCREEN_1, SCREEN_2, unnamed];
    electron.choice = 2;
    const picked = await askDisplay(handlers, { frame: ourFrame });
    expect(picked.calls).toEqual([{ video: unnamed }]);
    expect(electron.shown).toHaveLength(1);
    expect(electron.shown[0]!.buttons).toEqual([SCREEN_1.name, SCREEN_2.name, unnamed.id, 'Cancel']);
    expect(electron.shown[0]!.cancelId).toBe(3);

    // Picker cancellation (Cancel button or dismissed with -1) -> denies with {} (never falls back to primary)
    electron.choice = 3;
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);
    electron.choice = -1;
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

    // Standalone pickDisplaySource with empty array and null contents
    expect(await pickDisplaySource([], null)).toBeNull();
    electron.choice = 0;
    expect(await pickDisplaySource([SCREEN_1, SCREEN_2], null)).toBe(SCREEN_1);
    expect(electron.shown.at(-1)?.parent).toBeNull();
  });

  it('runs caller-supplied screen veto before getSources, and keeps built-in macOS getSources-before-screenConsent registration order', async () => {
    const ours = fakeContents(1);
    const ourFrame = fakeFrame(ours);
    electron.sources = [SCREEN_1, SCREEN_2, WINDOW_1];

    // 1. Caller-supplied `consent.screen` runs BEFORE `getSources` and prevents enumeration on veto/throw
    const order: string[] = [];
    electron.onGetSources = () => order.push('getSources');
    const screen = vi.fn(async () => { order.push('customScreen'); return true; });
    const pickSource = vi.fn(async (sources: DesktopCapturerSource[]) => { order.push('pickSource'); return sources[2]!; });

    const { session, handlers } = fakeSession();
    allowMedia(session, (c) => c === ours, { consent: { screen }, pickSource });
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{ video: WINDOW_1 }]);
    expect(order).toEqual(['customScreen', 'getSources', 'pickSource']);
    expect(electron.getSourcesTypes).toEqual([['screen', 'window']]);
    expect(pickSource).toHaveBeenCalledWith([SCREEN_1, SCREEN_2, WINDOW_1], ours);

    electron.getSourcesTypes = [];
    allowMedia(session, (c) => c === ours, { consent: { screen: async () => false } });
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);
    expect(electron.getSourcesTypes).toEqual([]);

    allowMedia(session, (c) => c === ours, {
      consent: {
        screen: (() => { throw new Error('sync veto throw'); }) as unknown as () => Promise<boolean>,
      },
    });
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);
    expect(electron.getSourcesTypes).toEqual([]);

    // Custom picker cancels or throws
    allowMedia(session, (c) => c === ours, { consent: { screen: async () => true }, pickSource: async () => null });
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

    allowMedia(session, (c) => c === ours, {
      consent: { screen: async () => true },
      pickSource: async () => { throw new Error('picker failed'); },
    });
    expect((await askDisplay(handlers, { frame: ourFrame })).calls).toEqual([{}]);

    // 2. Built-in macOS screenConsent runs AFTER `getSources` so fresh installs register in Screen Recording
    await onDarwin(async () => {
      const macOrder: string[] = [];
      electron.sources = [SCREEN_1];
      electron.status.screen = 'granted';
      electron.onGetSources = () => macOrder.push('getSources');
      electron.onGetStatus = (kind) => macOrder.push(`status:${kind}`);
      const { session: macSession, handlers: macHandlers } = fakeSession();
      allowMedia(macSession, (c) => c === ours);
      expect((await askDisplay(macHandlers, { frame: ourFrame })).calls).toEqual([{ video: SCREEN_1 }]);
      expect(macOrder).toEqual(['getSources', 'status:screen']);

      // When `getSources` throws with built-in screenConsent on macOS, standing refusal is still explained
      electron.status.screen = 'denied';
      electron.choice = 1;
      electron.sourcesError = new Error('capturer failed');
      electron.shown = [];
      expect((await askDisplay(macHandlers, { frame: ourFrame })).calls).toEqual([{}]);
      expect(electron.shown.at(-1)?.message).toBe('Screen Recording is off for this app');
    });
  });
});
