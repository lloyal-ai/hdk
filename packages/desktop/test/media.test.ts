import { afterEach, describe, expect, it, vi } from 'vitest';

type AccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

const state = vi.hoisted(() => ({
  status: { microphone: 'not-determined' as AccessStatus, camera: 'not-determined' as AccessStatus, screen: 'not-determined' as AccessStatus },
  asked: [] as string[],
  answer: { microphone: true, camera: true },
  opened: [] as string[],
  openError: null as Error | null,
  shown: [] as { parent: unknown; message: string; detail?: string; buttons: string[] }[],
  choice: 0,
  sources: [] as { id: string; name: string }[],
  sourcesTypes: [] as string[][],
  thumbnailSizes: [] as { width: number; height: number }[],
  sourcesError: null as Error | null,
  frameOwners: new Map<unknown, unknown>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: (contents: { id: number }) => ({ window: contents.id, isDestroyed: () => false }) },
  dialog: {
    showMessageBox: (...args: unknown[]) => {
      const [parent, options] = args.length === 2 ? args : [null, args[0]];
      const o = options as { message: string; detail?: string; buttons: string[] };
      state.shown.push({ parent, message: o.message, detail: o.detail, buttons: o.buttons });
      return Promise.resolve({ response: state.choice, checkboxChecked: false });
    },
  },
  shell: {
    openExternal: (url: string) => {
      state.opened.push(url);
      return state.openError ? Promise.reject(state.openError) : Promise.resolve();
    },
  },
  systemPreferences: {
    getMediaAccessStatus: (kind: keyof typeof state.status) => state.status[kind],
    askForMediaAccess: (kind: 'microphone' | 'camera') => {
      state.asked.push(kind);
      return Promise.resolve(state.answer[kind]);
    },
  },
  desktopCapturer: {
    getSources: (opts: { types: string[]; thumbnailSize?: { width: number; height: number } }) => {
      state.sourcesTypes.push(opts.types);
      if (opts.thumbnailSize) state.thumbnailSizes.push(opts.thumbnailSize);
      if (state.sourcesError) return Promise.reject(state.sourcesError);
      return Promise.resolve(state.sources);
    },
  },
  webContents: { fromFrame: (frame: unknown) => state.frameOwners.get(frame) },
}));

import { allowMedia, cameraConsent, microphoneConsent, pickDisplaySource, screenConsent } from '../src/media';
import { allowMicrophone } from '../src/microphone';
import type { DesktopCapturerSource, DisplayMediaRequestHandlerHandlerRequest, DisplayMediaRequestHandlerOpts, Session, Streams, WebContents, WebFrameMain } from 'electron';

type Check = Parameters<Session['setPermissionCheckHandler']>[0];
type Request = Parameters<Session['setPermissionRequestHandler']>[0];
type Display = Parameters<Session['setDisplayMediaRequestHandler']>[0];

function fakeSession() {
  const handlers: { check?: Check; request?: Request; display?: Display; displayOpts?: DisplayMediaRequestHandlerOpts } = {};
  const session = {
    setPermissionCheckHandler: (h: Check) => { handlers.check = h; },
    setPermissionRequestHandler: (h: Request) => { handlers.request = h; },
    setDisplayMediaRequestHandler: (h: Display, opts?: DisplayMediaRequestHandlerOpts) => { handlers.display = h; handlers.displayOpts = opts; },
  } as unknown as Session;
  return { session, handlers };
}


function emitterContents(id: number): WebContents & { emit(event: string, ...args: unknown[]): void } {
  const listeners = new Map<string, Set<Function>>();
  const c = {
    id,
    isDestroyed: () => false,
    getURL: () => 'http://localhost:5173/',
    on: (event: string, fn: Function) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    removeListener: (event: string, fn: Function) => { listeners.get(event)?.delete(fn); },
    emit: (event: string, ...args: unknown[]) => { for (const fn of listeners.get(event) ?? []) fn(...args); },
  };
  return c as unknown as WebContents & { emit(event: string, ...args: unknown[]): void };
}

const ours = { id: 1, isDestroyed: () => false, getURL: () => 'http://localhost:5173/' } as unknown as WebContents;
const theirs = { id: 2, isDestroyed: () => false, getURL: () => 'http://localhost:5173/' } as unknown as WebContents;

function fakeFrame(owner: WebContents | undefined, opts: { parent?: unknown; url?: string; origin?: string; destroyed?: boolean; detached?: boolean } = {}) {
  const frame = {
    parent: opts.parent ?? null,
    url: opts.url ?? 'http://localhost:5173/',
    origin: opts.origin ?? 'http://localhost:5173',
    detached: opts.detached ?? false,
    isDestroyed: () => opts.destroyed ?? false,
  } as unknown as WebFrameMain;
  if (owner !== undefined) state.frameOwners.set(frame, owner);
  return frame;
}

const askPermission = (handlers: { request?: Request }, contents: WebContents, permission: string, details: object = {}) =>
  new Promise<boolean>((resolve) =>
    handlers.request!(contents, permission as never, resolve, { isMainFrame: true, ...details } as never),
  );

async function flush(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

async function askDisplay(handlers: { display?: Display }, request: Partial<DisplayMediaRequestHandlerHandlerRequest> & { frame?: WebFrameMain | null } = {}) {
  const calls: (Streams | null)[] = [];
  const req = {
    frame: request.frame ?? null,
    securityOrigin: request.securityOrigin ?? 'http://localhost:5173',
    videoRequested: request.videoRequested ?? true,
    audioRequested: request.audioRequested ?? false,
    userGesture: request.userGesture ?? true,
  } as DisplayMediaRequestHandlerHandlerRequest;
  handlers.display!(req, (streams) => calls.push(streams));
  await flush();
  return calls;
}

const onPlatform = async (value: string, body: () => Promise<void>): Promise<void> => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value });
  try { await body(); } finally { Object.defineProperty(process, 'platform', platform); }
};
const onDarwin = (body: () => Promise<void>): Promise<void> => onPlatform('darwin', body);

const SCREEN_1 = { id: 'screen:1:0', name: 'Built-in Retina Display' } as DesktopCapturerSource;
const SCREEN_2 = { id: 'screen:2:0', name: 'External Monitor' } as DesktopCapturerSource;

afterEach(() => {
  state.status = { microphone: 'not-determined', camera: 'not-determined', screen: 'not-determined' };
  state.asked = [];
  state.answer = { microphone: true, camera: true };
  state.opened = [];
  state.openError = null;
  state.shown = [];
  state.choice = 0;
  state.sources = [];
  state.sourcesTypes = [];
  state.thumbnailSizes = [];
  state.sourcesError = null;
  state.frameOwners.clear();
});

describe('allowMedia permission policy', () => {
  it('grants owned main-frame audio, video and display capture and denies everything else', async () => {
    const { session, handlers } = fakeSession();
    const mic = vi.fn(async () => true);
    const cam = vi.fn(async () => true);
    const screen = vi.fn(async () => true);
    allowMedia(session, (c) => c === ours, { consent: { microphone: mic, camera: cam, screen } });

    expect(handlers.displayOpts).toEqual({ useSystemPicker: false });
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', { mediaType: 'audio', isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', { mediaType: 'video', isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(ours, 'display-capture', 'http://localhost:5173', { isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', { isMainFrame: true } as never)).toBe(true);
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', { isMainFrame: false } as never)).toBe(false);
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', { mediaType: 'video', isMainFrame: false } as never)).toBe(false);
    expect(handlers.check!(theirs, 'media', 'http://localhost:5173', { mediaType: 'audio', isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(null, 'media', 'http://localhost:5173', { mediaType: 'audio', isMainFrame: true } as never)).toBe(false);
    expect(handlers.check!(ours, 'geolocation', 'http://localhost:5173', { isMainFrame: true } as never)).toBe(false);

    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(true);
    expect(mic).toHaveBeenCalledTimes(1);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['video'] })).toBe(true);
    expect(cam).toHaveBeenCalledTimes(1);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'video'] })).toBe(true);
    expect(mic).toHaveBeenCalledTimes(2);
    expect(cam).toHaveBeenCalledTimes(2);
    expect(await askPermission(handlers, ours, 'display-capture')).toBe(true);
    expect(screen).not.toHaveBeenCalled();

    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'], isMainFrame: false })).toBe(false);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: [] })).toBe(true);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['video', 'unknown'] })).toBe(false);
    expect(await askPermission(handlers, theirs, 'media', { mediaTypes: ['audio'] })).toBe(false);
    expect(await askPermission(handlers, ours, 'geolocation')).toBe(false);
  });

  it('requires every requested media type and denies on refusal or error', async () => {
    const { session, handlers } = fakeSession();
    const cam = vi.fn(async () => true);
    allowMedia(session, () => true, { consent: { microphone: async () => false, camera: cam } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'video'] })).toBe(false);
    expect(cam).not.toHaveBeenCalled();

    allowMedia(session, () => true, { consent: { microphone: async () => true, camera: async () => false } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio', 'video'] })).toBe(false);

    allowMedia(session, () => true, { consent: { camera: () => { throw new Error('sync'); } } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['video'] })).toBe(false);
  });
});

describe('separate macOS TCC consent and refusal dialogs', () => {
  it('tracks camera and screen separately and opens the right Settings pane', async () => {
    await onDarwin(async () => {
      state.status.camera = 'not-determined';
      expect(await cameraConsent(ours)).toBe(true);
      expect(state.asked).toEqual(['camera']);

      state.status.camera = 'denied';
      state.choice = 0;
      expect(await cameraConsent(ours)).toBe(false);
      expect(state.shown.at(-1)?.message).toBe('Camera access is off for this app');
      expect(state.opened).toEqual(['x-apple.systempreferences:com.apple.preference.security?Privacy_Camera']);

      for (const status of ['granted', 'not-determined', 'unknown'] as const) {
        state.status.screen = status;
        expect(await screenConsent(ours)).toBe(true);
      }
      state.status.screen = 'denied';
      state.choice = 0;
      expect(await screenConsent(ours)).toBe(false);
      expect(state.shown.at(-1)?.message).toBe('Screen Recording is off for this app');
      expect(state.opened.at(-1)).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      expect(state.asked).toEqual(['camera']);
    });
    await onPlatform('linux', async () => {
      state.status.camera = 'denied';
      state.status.screen = 'denied';
      expect(await cameraConsent(ours)).toBe(true);
      expect(await screenConsent(ours)).toBe(true);
      expect(await microphoneConsent(ours)).toBe(true);
    });
  });

  it('handles shell.openExternal failure without changing the refusal', async () => {
    await onDarwin(async () => {
      state.status.camera = 'denied';
      state.choice = 0;
      state.openError = new Error('no settings');
      expect(await cameraConsent(ours)).toBe(false);
      expect(state.opened).toEqual(['x-apple.systempreferences:com.apple.preference.security?Privacy_Camera']);
    });
  });
});

describe('display capture policy and picker', () => {
  it('refuses audio, non-main frames, foreign or missing contents and bad gestures', async () => {
    const { session, handlers } = fakeSession();
    const frame = fakeFrame(ours);
    const sub = fakeFrame(ours, { parent: {} });
    const orphan = fakeFrame(undefined);
    state.sources = [SCREEN_1];
    allowMedia(session, (c) => c === ours, { consent: { screen: async () => true } });

    expect(await askDisplay(handlers, { frame })).toEqual([{ video: SCREEN_1 }]);
    expect(await askDisplay(handlers, { frame, audioRequested: true })).toEqual([{}]);
    expect(await askDisplay(handlers, { frame, userGesture: false })).toEqual([{}]);
    expect(await askDisplay(handlers, { frame, videoRequested: false })).toEqual([{}]);
    expect(await askDisplay(handlers, { frame: sub })).toEqual([{}]);
    expect(await askDisplay(handlers, { frame: orphan })).toEqual([{}]);
    expect(await askDisplay(handlers, { frame: fakeFrame(ours, { destroyed: true }) })).toEqual([{}]);
  });

  it('denies display capture when the policy has display disabled', async () => {
    const { session, handlers } = fakeSession();
    const frame = fakeFrame(ours);
    state.sources = [SCREEN_1];
    allowMicrophone(session, (c) => c === ours, async () => true);
    expect(handlers.check!(ours, 'media', 'http://localhost:5173', { isMainFrame: true } as never)).toBe(false);
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: [] })).toBe(false);
    expect(await askDisplay(handlers, { frame })).toEqual([{}]);
    expect(state.sourcesTypes).toEqual([]);
  });

  it('uses a native choice dialog for multiple screens and never falls back to primary on cancel', async () => {
    const { session, handlers } = fakeSession();
    const frame = fakeFrame(ours);
    allowMedia(session, (c) => c === ours, { consent: { screen: async () => true } });

    state.sources = [];
    expect(await askDisplay(handlers, { frame })).toEqual([{}]);
    expect(state.shown).toEqual([]);

    state.sources = [SCREEN_1];
    expect(await askDisplay(handlers, { frame })).toEqual([{ video: SCREEN_1 }]);
    expect(state.thumbnailSizes.length).toBeGreaterThan(0);
    expect(state.thumbnailSizes.every((size) => size.width === 0 && size.height === 0)).toBe(true);

    state.sources = [SCREEN_1, SCREEN_2];
    state.choice = 1;
    expect(await askDisplay(handlers, { frame })).toEqual([{ video: SCREEN_2 }]);
    expect(state.shown.at(-1)?.buttons).toEqual([SCREEN_1.name, SCREEN_2.name, 'Cancel']);

    state.choice = 2;
    expect(await askDisplay(handlers, { frame })).toEqual([{}]);
    state.choice = -1;
    expect(await askDisplay(handlers, { frame })).toEqual([{}]);
    expect(await pickDisplaySource([], null)).toBeNull();
  });

  it('runs a caller screen veto before source enumeration and uses custom picker for screens and windows', async () => {
    const { session, handlers } = fakeSession();
    const frame = fakeFrame(ours);
    const order: string[] = [];
    state.sources = [SCREEN_1, { id: 'window:1', name: 'Browser' } as DesktopCapturerSource];
    allowMedia(session, (c) => c === ours, {
      consent: { screen: async () => { order.push('screen'); return false; } },
      pickSource: async () => { order.push('pick'); return SCREEN_1; },
    });
    expect(await askDisplay(handlers, { frame })).toEqual([{}]);
    expect(order).toEqual(['screen']);
    expect(state.sourcesTypes).toEqual([]);

    allowMedia(session, (c) => c === ours, {
      consent: { screen: async () => { order.push('screen2'); return true; } },
      pickSource: async (sources) => { order.push(`pick:${sources.length}`); return sources[1]!; },
    });
    expect(await askDisplay(handlers, { frame })).toEqual([{ video: state.sources[1] }]);
    expect(order).toEqual(['screen', 'screen2', 'pick:2']);
    expect(state.thumbnailSizes).toEqual([]);
    expect(state.sourcesTypes.at(-1)).toEqual(['screen', 'window']);
  });
});

describe('grant boundaries and document lifetime', () => {
  it('denies a pending media grant after a same-URL main-frame reload', async () => {
    const { session, handlers } = fakeSession();
    const reloading = emitterContents(9);
    let resolveMic!: (value: boolean) => void;
    allowMedia(session, (c) => c === reloading, {
      consent: { microphone: () => new Promise<boolean>((r) => { resolveMic = r; }) },
    });
    const pending = askPermission(handlers, reloading, 'media', { mediaTypes: ['audio'] });
    await flush();
    reloading.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    resolveMic(true);
    expect(await pending).toBe(false);
  });

  it('invalidates pending media consent on the positional Electron 38 navigation signature', async () => {
    const { session, handlers } = fakeSession();
    const reloading = emitterContents(10);
    let resolveMic!: (value: boolean) => void;
    allowMedia(session, (c) => c === reloading, {
      consent: { microphone: () => new Promise<boolean>((r) => { resolveMic = r; }) },
    });
    const pending = askPermission(handlers, reloading, 'media', { mediaTypes: ['audio'] });
    await flush();
    reloading.emit('did-start-navigation', {}, 'http://localhost:5173/', false, true);
    resolveMic(true);
    expect(await pending).toBe(false);
  });

  it('invalidates pending media consent on a committed same-URL navigation', async () => {
    const { session, handlers } = fakeSession();
    const reloading = emitterContents(11);
    let resolveMic!: (value: boolean) => void;
    allowMedia(session, (c) => c === reloading, {
      consent: { microphone: () => new Promise<boolean>((r) => { resolveMic = r; }) },
    });
    const pending = askPermission(handlers, reloading, 'media', { mediaTypes: ['audio'] });
    await flush();
    reloading.emit('did-navigate', {}, 'http://localhost:5173/');
    resolveMic(true);
    expect(await pending).toBe(false);
  });

  it('denies a grant when authorization synchronously invalidates the document', async () => {
    const { session, handlers } = fakeSession();
    const reloading = emitterContents(12);
    allowMedia(session, (c) => {
      if (c === reloading) reloading.emit('did-navigate', {}, 'http://localhost:5173/');
      return c === reloading;
    }, { consent: { microphone: async () => true } });
    expect(await askPermission(handlers, reloading, 'media', { mediaTypes: ['audio'] })).toBe(false);
  });

  it('settles display capture as denied when a consent getter throws', async () => {
    const { session, handlers } = fakeSession();
    const frame = fakeFrame(ours);
    state.sources = [SCREEN_1];
    const consent = {};
    Object.defineProperty(consent, 'screen', { get() { throw new Error('getter'); } });
    allowMedia(session, (c) => c === ours, { consent: consent as never });
    expect(await askDisplay(handlers, { frame })).toEqual([{}]);
  });

  it('observes a rejected async ownership predicate without granting', async () => {
    const { session, handlers } = fakeSession();
    const unhandled: unknown[] = [];
    const listener = (err: unknown) => { unhandled.push(err); };
    process.on('unhandledRejection', listener);
    try {
      allowMedia(session, (() => Promise.reject(new Error('async owns'))) as unknown as (c: WebContents | null) => boolean, {
        consent: { microphone: async () => true },
      });
      expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(false);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('leaves session installable after a failed handler registration', async () => {
    let fail = true;
    const handlers: { check?: Check; request?: Request; display?: Display } = {};
    const session = {
      setPermissionCheckHandler: (h: Check) => { handlers.check = h; },
      setPermissionRequestHandler: (h: Request) => { if (fail) throw new Error('request setter'); handlers.request = h; },
      setDisplayMediaRequestHandler: (h: Display) => { handlers.display = h; },
    } as unknown as Session;
    expect(() => allowMedia(session, (c) => c === ours, { consent: { microphone: async () => true } })).toThrow(/request setter/);
    fail = false;
    allowMedia(session, (c) => c === ours, { consent: { microphone: async () => true } });
    expect(await askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] })).toBe(true);
  });
});

describe('policy revocation while consent or picker is pending', () => {
  it('denies a pending media grant after allowMicrophone replaces the policy', async () => {
    const { session, handlers } = fakeSession();
    let resolveMic!: (value: boolean) => void;
    allowMedia(session, (c) => c === ours, {
      consent: { microphone: () => new Promise<boolean>((r) => { resolveMic = r; }) },
    });
    const pending = askPermission(handlers, ours, 'media', { mediaTypes: ['audio'] });
    await flush();
    allowMicrophone(session, (c) => c === ours, async () => true);
    resolveMic(true);
    expect(await pending).toBe(false);
  });

  it('denies a pending picker grant after allowMicrophone replaces the policy', async () => {
    const { session, handlers } = fakeSession();
    const frame = fakeFrame(ours);
    let resolvePicker!: (value: DesktopCapturerSource | null) => void;
    state.sources = [SCREEN_1];
    allowMedia(session, (c) => c === ours, {
      consent: { screen: async () => true },
      pickSource: () => new Promise<DesktopCapturerSource | null>((r) => { resolvePicker = r; }),
    });
    const pending = askDisplay(handlers, { frame });
    await flush();
    allowMicrophone(session, (c) => c === ours, async () => true);
    resolvePicker(SCREEN_1);
    expect(await pending).toEqual([{}]);
  });
});
