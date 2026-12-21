/**
 * Media and display capture, for the windows and origins the host vouches for.
 *
 * Chromium asks the session, the caller's authorization predicate vouches for
 * the requesting window and normalized request origin, and the session asks the
 * operating system for each TCC surface separately (microphone, camera, screen
 * recording) so a refusal reaches the renderer as a refusal rather than a silent
 * hang. Display audio and unauthorized requests stay denied.
 *
 * Packaging note: shipped macOS builds must declare `NSCameraUsageDescription`
 * and `NSScreenCaptureUsageDescription` (alongside `NSMicrophoneUsageDescription`)
 * in their Info.plist; mocked unit tests verify the session policy, not real
 * macOS TCC prompts or real OS capture streams.
 *
 * @category Desktop
 */
import { BrowserWindow, desktopCapturer, dialog, shell, systemPreferences, webContents } from 'electron';
import type {
  DesktopCapturerSource,
  DisplayMediaRequestHandlerHandlerRequest,
  MessageBoxOptions,
  Session,
  Streams,
  WebContents,
  WebFrameMain,
} from 'electron';

/** The boot's `LLOYAL_DEV` signal, as `config:loaded.dev` carries it: the same gate dev-tools loads behind. */
let dev = false;

/** Per-session policy generation counter; replacing a session's policy invalidates any in-flight grants. */
const generations = new WeakMap<Session, number>();

type MediaKind = 'microphone' | 'camera' | 'screen';

interface MediaSurface {
  readonly message: string;
  readonly pane: string;
  readonly settingsUrl: string;
}

/** Where macOS keeps each decision once given; the one place a "no" can become a "yes". */
const SURFACES: Record<MediaKind, MediaSurface> = {
  microphone: {
    message: 'Microphone access is off for this app',
    pane: 'Microphone',
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  },
  camera: {
    message: 'Camera access is off for this app',
    pane: 'Camera',
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
  },
  screen: {
    message: 'Screen Recording is off for this app',
    pane: 'Screen Recording',
    settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  },
};

/** How the common terminals name themselves in the environment they hand their children. */
const TERMINALS: Record<string, string> = {
  Apple_Terminal: 'Terminal', 'iTerm.app': 'iTerm', vscode: 'Visual Studio Code', WarpTerminal: 'Warp',
  Hyper: 'Hyper', WezTerm: 'WezTerm', Alacritty: 'Alacritty', ghostty: 'Ghostty', kitty: 'kitty',
};

/** A process started from a terminal is the terminal in the eyes of macOS; it has no entry of its own.
 *  Allowing the terminal makes macOS relaunch it, which takes this app down with it, so the note says
 *  what to run afterwards: the npm script that started us, when npm tells us its name. */
function developmentNote(): string {
  const terminal = TERMINALS[process.env.TERM_PROGRAM ?? ''] ?? 'the terminal it was started from';
  const script = process.env.npm_lifecycle_event;
  const again = script ? `npm run ${script}` : 'the dev command';
  return `Started from a terminal, this app is listed there as ${terminal}. Allow ${terminal}, let macOS quit and reopen it, which stops this app, then run ${again} again.`;
}

function ownerWindow(contents: WebContents | null): BrowserWindow | null {
  if (!contents || (typeof contents.isDestroyed === 'function' && contents.isDestroyed())) return null;
  const owner = BrowserWindow.fromWebContents(contents);
  if (!owner || (typeof owner.isDestroyed === 'function' && owner.isDestroyed())) return null;
  return owner;
}

function showDialog(contents: WebContents | null, options: MessageBoxOptions) {
  const owner = ownerWindow(contents);
  return owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options);
}

async function explainRefusal(kind: MediaKind, contents: WebContents | null): Promise<void> {
  const surface = SURFACES[kind];
  const { response } = await showDialog(contents, {
    type: 'warning',
    message: surface.message,
    detail: [
      `Allow it in System Settings, under Privacy & Security, then ${surface.pane}, and try again.`,
      ...(dev ? [developmentNote()] : []),
    ].join('\n\n'),
    buttons: ['Open System Settings', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) {
    try { await shell.openExternal(surface.settingsUrl); } catch { /* ignore System Settings launch failure */ }
  }
}

/** Shared macOS TCC check across microphone, camera, and screen recording. */
async function mediaConsent(kind: MediaKind, contents: WebContents | null): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  const status = systemPreferences.getMediaAccessStatus(kind);
  if (status === 'granted') return true;
  if (status === 'denied' || status === 'restricted') {
    await explainRefusal(kind, contents);
    return false;
  }
  // macOS has no `askForMediaAccess('screen')`; return true so `desktopCapturer.getSources`
  // prompts when screen status is `not-determined` or `unknown`.
  if (kind === 'screen') return true;
  return systemPreferences.askForMediaAccess(kind);
}

/** The operating system's answer for microphone access. Undecided: prompts. Standing refusal: explains where to allow it. */
export function microphoneConsent(contents: WebContents | null): Promise<boolean> {
  return mediaConsent('microphone', contents);
}

/** The operating system's answer for camera access. Undecided: prompts. Standing refusal: explains where to allow it. */
export function cameraConsent(contents: WebContents | null): Promise<boolean> {
  return mediaConsent('camera', contents);
}

/** The operating system's answer for Screen Recording. Standing refusal: explains where to allow it; undecided lets the OS prompt. */
export function screenConsent(contents: WebContents | null): Promise<boolean> {
  return mediaConsent('screen', contents);
}

/** The first frame on the wire: the resolved config, and whether this is a dev boot. */
function loadedConfig(ev: unknown): { dev: boolean; dictates: boolean } | null {
  if (typeof ev !== 'object' || ev === null) return null;
  const { type, config, dev } = ev as { type?: unknown; config?: { model?: { transcription?: unknown } }; dev?: unknown };
  if (type !== 'config:loaded') return null;
  return { dev: dev === true, dictates: config?.model?.transcription !== undefined };
}

let askedAtLaunch = false;

/** In a dev boot, ask for the microphone as soon as the engine says the harness dictates, before the
 *  models load: an undecided system prompts at once, and a recorded refusal is explained while a relaunch
 *  is still cheap. Camera and screen stay on-demand and never prompt at launch. Feed every forwarded
 *  frame's event; it acts once per process and only on the config frame. */
export function prepareMicrophone(ev: unknown, contents: () => WebContents | null): void {
  const loaded = loadedConfig(ev);
  if (!loaded) return;
  dev = loaded.dev;
  if (!dev || askedAtLaunch || !loaded.dictates) return;
  askedAtLaunch = true;
  void microphoneConsent(contents()).catch(() => undefined);
}

/** Normalized requesting URL, origin signals, and main-frame indicator across all three Electron handlers. */
export interface MediaRequestOrigin {
  readonly url?: string;
  readonly origins: readonly string[];
  readonly isMainFrame?: boolean;
}

export interface MediaConsent {
  microphone?: (contents: WebContents | null) => Promise<boolean>;
  camera?: (contents: WebContents | null) => Promise<boolean>;
  screen?: (contents: WebContents | null) => Promise<boolean>;
}

export type DisplaySourcePicker = (
  sources: DesktopCapturerSource[],
  contents: WebContents | null,
) => Promise<DesktopCapturerSource | null>;

export interface AllowMediaOpts {
  consent?: MediaConsent;
  pickSource?: DisplaySourcePicker;
}

/** Default fallback picker when multiple displays exist:
 *  zero sources returns `null`; one source is returned directly; multiple sources show a native
 *  choice dialog without ever silently picking a primary screen; cancelling returns `null`. */
export async function pickDisplaySource(
  sources: DesktopCapturerSource[],
  contents: WebContents | null,
): Promise<DesktopCapturerSource | null> {
  if (sources.length === 0) return null;
  if (sources.length === 1) return sources[0]!;
  const labels = sources.map((source) => source.name.trim() || source.id);
  const { response } = await showDialog(contents, {
    type: 'question',
    message: 'Choose a screen to share',
    buttons: [...labels, 'Cancel'],
    defaultId: 0,
    cancelId: sources.length,
  });
  return response >= 0 && response < sources.length ? sources[response]! : null;
}

function normalizeRequestOrigin(
  url: string | undefined,
  isMainFrame: boolean | undefined,
  ...rawOrigins: (string | undefined)[]
): MediaRequestOrigin {
  const cleanUrl = url?.trim() || undefined;
  const origins: string[] = [];
  for (const raw of rawOrigins) {
    const trimmed = raw?.trim();
    if (trimmed && !origins.includes(trimmed)) origins.push(trimmed);
  }
  return isMainFrame === undefined ? { url: cleanUrl, origins } : { url: cleanUrl, origins, isMainFrame };
}

function isFrameGone(request: DisplayMediaRequestHandlerHandlerRequest, contents: WebContents | null): boolean {
  try {
    const frame = request.frame as (WebFrameMain & { isDestroyed?: () => boolean }) | null;
    if (!frame || frame.detached || (typeof frame.isDestroyed === 'function' && frame.isDestroyed())) return true;
  } catch {
    return true;
  }
  try {
    return contents !== null && typeof contents.isDestroyed === 'function' && contents.isDestroyed();
  } catch {
    return true;
  }
}

function resolveLiveFrame(
  request: DisplayMediaRequestHandlerHandlerRequest,
): { frame: WebFrameMain; contents: WebContents | null } | null {
  if (isFrameGone(request, null)) return null;
  const frame = request.frame!;
  let contents: WebContents | null = null;
  if (typeof webContents?.fromFrame === 'function') {
    try { contents = webContents.fromFrame(frame) ?? null; } catch { return null; }
  }
  if (isFrameGone(request, contents)) return null;
  return { frame, contents };
}

function readLiveFrameOrigin(
  request: DisplayMediaRequestHandlerHandlerRequest,
  frame: WebFrameMain,
): MediaRequestOrigin | null {
  try {
    const url = frame.url || undefined;
    const frameOrigin = frame.origin || undefined;
    const isMainFrame = 'parent' in frame ? frame.parent === null : undefined;
    return normalizeRequestOrigin(url, isMainFrame, request.securityOrigin, frameOrigin);
  } catch {
    return null;
  }
}

/** Per-contents media capability and hook entry resolved at each grant boundary. */
export interface MediaPolicyEntry {
  readonly video: boolean;
  readonly display: boolean;
  readonly consent?: MediaConsent;
  readonly pickSource?: DisplaySourcePicker;
}

export type PermissionPolicySource =
  | MediaPolicyEntry
  | ((contents: WebContents | null) => MediaPolicyEntry | undefined);

/** Single session permission-wiring primitive composed by `allowMedia`, `allowMicrophone`, and `createWindow`. */
export function installMediaPermissions(
  ses: Session,
  allows: (contents: WebContents | null, request: MediaRequestOrigin) => boolean,
  policySource: PermissionPolicySource,
): void {
  const generation = (generations.get(ses) ?? 0) + 1;
  generations.set(ses, generation);
  const isCurrent = (): boolean => generations.get(ses) === generation;

  const resolvePolicy = (contents: WebContents | null): MediaPolicyEntry | undefined => {
    try {
      return typeof policySource === 'function' ? policySource(contents) : policySource;
    } catch {
      return undefined;
    }
  };

  const safeAllows = (contents: WebContents | null, req: MediaRequestOrigin): boolean => {
    try {
      return Boolean(allows(contents, req));
    } catch {
      return false;
    }
  };

  const authorize = (contents: WebContents | null, req: MediaRequestOrigin): MediaPolicyEntry | undefined => {
    if (!isCurrent()) return undefined;
    const entry = resolvePolicy(contents);
    if (!entry || !safeAllows(contents, req)) return undefined;
    return entry;
  };

  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const req = normalizeRequestOrigin(
      details?.requestingUrl,
      typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : undefined,
      details?.securityOrigin,
      requestingOrigin,
    );
    const entry = authorize(contents, req);
    if (!entry) return false;
    if (permission === 'media') {
      return details?.mediaType === 'audio' || (entry.video && details?.mediaType === 'video');
    }
    if (entry.display && (permission as string) === 'display-capture') return true;
    return false;
  });

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const req = normalizeRequestOrigin(
      details && 'requestingUrl' in details ? details.requestingUrl : undefined,
      details && 'isMainFrame' in details && typeof details.isMainFrame === 'boolean' ? details.isMainFrame : undefined,
      details && 'securityOrigin' in details ? details.securityOrigin : undefined,
    );
    const initial = authorize(contents, req);
    if (!initial) { callback(false); return; }

    if (permission === 'media') {
      const types = new Set(details && 'mediaTypes' in details ? (details.mediaTypes ?? []) : []);
      if (types.size === 0) { callback(false); return; }
      for (const t of types) {
        if (t !== 'audio' && !(initial.video && t === 'video')) { callback(false); return; }
      }
      const canGrantMedia = (): MediaPolicyEntry | undefined => {
        const entry = authorize(contents, req);
        if (!entry) return undefined;
        if (types.has('video') && !entry.video) return undefined;
        return entry;
      };
      (async () => {
        const forMic = canGrantMedia();
        if (!forMic) return false;
        if (types.has('audio') && !(await (forMic.consent?.microphone ?? microphoneConsent)(contents))) return false;
        const forCam = canGrantMedia();
        if (!forCam) return false;
        if (types.has('video') && !(await (forCam.consent?.camera ?? cameraConsent)(contents))) return false;
        return true;
      })().then(
        (granted) => callback(granted && canGrantMedia() !== undefined),
        () => callback(false),
      );
      return;
    }

    if (initial.display && permission === 'display-capture') {
      const canGrantDisplay = (): MediaPolicyEntry | undefined => {
        const entry = authorize(contents, req);
        return entry?.display ? entry : undefined;
      };
      Promise.resolve()
        .then(() => {
          const entry = canGrantDisplay();
          if (!entry) return false;
          return (entry.consent?.screen ?? screenConsent)(contents);
        })
        .then(
          (granted) => callback(granted && canGrantDisplay() !== undefined),
          () => callback(false),
        );
      return;
    }

    callback(false);
  });

  // Always replace any prior display-media handler on the session; keeping `useSystemPicker: false`
  // ensures authorization, `userGesture`, `audioRequested` refusal, and screen consent run on every path.
  if (typeof ses.setDisplayMediaRequestHandler !== 'function') return;
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      const live = resolveLiveFrame(request);
      if (!live) return;
      const { frame, contents } = live;

      const canGrantDisplay = (): MediaPolicyEntry | undefined => {
        if (!isCurrent() || isFrameGone(request, contents)) return undefined;
        try {
          if (!request.userGesture || !request.videoRequested || request.audioRequested) return undefined;
        } catch {
          return undefined;
        }
        const reqOrigin = readLiveFrameOrigin(request, frame);
        if (!reqOrigin) return undefined;
        const entry = authorize(contents, reqOrigin);
        return entry?.display ? entry : undefined;
      };

      let settled = false;
      // Empty `Streams` denies display capture without relying on nullable callback overloads.
      const respond = (streams: Streams): void => {
        if (settled || isFrameGone(request, contents)) return;
        settled = true;
        const grantingVideo = streams.video !== undefined;
        const finalStreams = grantingVideo && canGrantDisplay() !== undefined ? streams : {};
        try { callback(finalStreams); } catch { /* frame navigated or destroyed between check and callback */ }
      };

      const initial = canGrantDisplay();
      if (!initial) {
        respond({});
        return;
      }

      const customScreen = initial.consent?.screen;
      const customPicker = initial.pickSource;
      const pickSource = customPicker ?? pickDisplaySource;
      // Built-in dialog fallback lists displays (`['screen']`) so dozens of background windows never
      // overflow a native alert; a caller-supplied `pickSource` receives screens and windows alike.
      const types: ('screen' | 'window')[] = customPicker ? ['screen', 'window'] : ['screen'];

      (async () => {
        // Ordering invariant:
        // - Caller-supplied `consent.screen` vetoes run BEFORE `getSources` (avoiding capture work / Wayland picker).
        // - Built-in macOS `screenConsent` runs AFTER `getSources` so fresh installs register in Screen Recording.
        if (customScreen) {
          if (!(await customScreen(contents))) { respond({}); return; }
          if (!canGrantDisplay()) { respond({}); return; }
        }

        let sources: DesktopCapturerSource[];
        try {
          sources = await desktopCapturer.getSources({ types });
        } catch {
          if (!customScreen && canGrantDisplay()) await screenConsent(contents).catch(() => false);
          respond({});
          return;
        }
        if (!canGrantDisplay()) { respond({}); return; }

        if (!customScreen) {
          if (!(await screenConsent(contents))) { respond({}); return; }
          if (!canGrantDisplay()) { respond({}); return; }
        }

        if (sources.length === 0) { respond({}); return; }
        const chosen = await pickSource(sources, contents);
        respond(chosen ? { video: chosen } : {});
      })().catch(() => respond({}));
    },
    { useSystemPicker: false },
  );
}

/** Grant microphone, camera, and video-only screen capture to requests `allows` vouches for,
 *  after per-surface OS consent, and deny display audio and every other permission. */
export function allowMedia(
  ses: Session,
  allows: (contents: WebContents | null, request: MediaRequestOrigin) => boolean,
  opts: AllowMediaOpts = {},
): void {
  installMediaPermissions(ses, allows, {
    video: true,
    display: true,
    consent: opts.consent,
    pickSource: opts.pickSource,
  });
}
