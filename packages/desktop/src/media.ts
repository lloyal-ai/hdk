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
  DisplayMediaRequestHandlerOpts,
  MessageBoxOptions,
  Session,
  Streams,
  WebContents,
  WebFrameMain,
} from 'electron';
import { canonicalOrigin } from './origin';

/** The boot's `LLOYAL_DEV` signal, as `config:loaded.dev` carries it: the same gate dev-tools loads behind. */
let dev = false;

export type SessionPolicyOwner = 'direct' | 'window';

type CheckHandler = Parameters<Session['setPermissionCheckHandler']>[0];
type RequestHandler = Parameters<Session['setPermissionRequestHandler']>[0];
type DisplayHandler = Parameters<Session['setDisplayMediaRequestHandler']>[0];

interface InstalledHandlers {
  readonly check: CheckHandler;
  readonly request: RequestHandler;
  readonly display?: DisplayHandler;
  readonly displayOpts?: DisplayMediaRequestHandlerOpts;
}

/** Single source of truth for per-session dispatcher ownership, policy generation, and installed handlers. */
const sessions = new WeakMap<Session, { generation: number; owner: SessionPolicyOwner; handlers: InstalledHandlers }>();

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

function isContentsGone(contents: WebContents | null): boolean {
  if (!contents) return false;
  try {
    return typeof contents.isDestroyed === 'function' && contents.isDestroyed();
  } catch {
    return true;
  }
}

function isWebFrameDead(frame: WebFrameMain | null | undefined): boolean {
  if (!frame) return true;
  try {
    const f = frame as WebFrameMain & { isDestroyed?: () => boolean };
    return f.detached || (typeof f.isDestroyed === 'function' && f.isDestroyed());
  } catch {
    return true;
  }
}

export function safeContentsUrl(contents: WebContents | null): string | undefined {
  if (!contents || isContentsGone(contents)) return undefined;
  try {
    return typeof contents.getURL === 'function' ? contents.getURL() : undefined;
  } catch {
    return undefined;
  }
}

/** Attach a no-op rejection observer to any Promise/thenable returned by a synchronous hook so a
 *  rejected async predicate never triggers an unhandledRejection in the Electron main process.
 *  Returns `true` when `value` is a thenable (or has a hostile `then` getter) so callers can reject it. */
function observeIfThenable(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    const then = (value as { then?: unknown }).then;
    if (typeof then !== 'function') return false;
    then.call(value, () => undefined, () => undefined);
    return true;
  } catch {
    return true;
  }
}

function ownerWindow(contents: WebContents | null): BrowserWindow | null {
  if (!contents || isContentsGone(contents)) return null;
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
  let target: WebContents | null;
  try { target = contents(); } catch { return; }
  void microphoneConsent(target).catch(() => undefined);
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
  const labels = sources.map((source) => (typeof source.name === 'string' ? source.name.trim() : '') || source.id);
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
  url: unknown,
  isMainFrame: boolean | undefined,
  ...rawOrigins: unknown[]
): MediaRequestOrigin {
  const cleanUrl = typeof url === 'string' ? url.trim() || undefined : undefined;
  const origins: string[] = [];
  for (const raw of rawOrigins) {
    if (typeof raw !== 'string') continue;
    // Preserve an explicitly empty/whitespace origin string as opaque `'null'` (Chromium serializes
    // opaque origins to `""` in permission check details) rather than silently dropping it.
    const normalized = raw.trim() || 'null';
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  return isMainFrame === undefined ? { url: cleanUrl, origins } : { url: cleanUrl, origins, isMainFrame };
}

function sameRequestOrigin(a: MediaRequestOrigin, b: MediaRequestOrigin): boolean {
  return (
    a.url === b.url &&
    a.isMainFrame === b.isMainFrame &&
    a.origins.length === b.origins.length &&
    a.origins.every((origin, i) => origin === b.origins[i])
  );
}

function isFrameGone(request: DisplayMediaRequestHandlerHandlerRequest, contents: WebContents | null): boolean {
  try {
    if (isWebFrameDead(request.frame)) return true;
  } catch {
    return true;
  }
  return isContentsGone(contents);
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
    const frameOrigin = frame.origin;
    const isMainFrame = 'parent' in frame ? frame.parent === null : undefined;
    return normalizeRequestOrigin(url, isMainFrame, request.securityOrigin, frameOrigin);
  } catch {
    return null;
  }
}

interface DocumentBindingSource {
  readonly contents: WebContents | null;
  readonly mainFrame?: WebFrameMain;
  readonly frame?: WebFrameMain;
  readonly checkLive?: () => boolean;
  readonly readOrigin: () => MediaRequestOrigin | null;
}

/** Single document-binding primitive shared by permission-request and display-media handlers:
 *  captures the initiating document's top-level URL, frame URL/origin, and request metadata at entry
 *  and returns a live reader that fails closed if the contents closes, the frame detaches or leaves
 *  the subtree, or the document navigates before a grant settles. */
function bindDocument(source: DocumentBindingSource): (() => MediaRequestOrigin | null) | null {
  const { contents, mainFrame, frame, checkLive, readOrigin } = source;
  if (isContentsGone(contents)) return null;
  if (mainFrame && isWebFrameDead(mainFrame)) return null;
  if (frame && isWebFrameDead(frame)) return null;
  if (checkLive && !checkLive()) return null;

  const initialTopUrl = safeContentsUrl(contents);
  const initialOrigin = readOrigin();
  if (!initialOrigin) return null;

  let initialFrameUrl: string | undefined;
  let initialFrameOrigin: string | undefined;
  if (frame) {
    try {
      initialFrameUrl = frame.url;
      initialFrameOrigin = frame.origin;
    } catch {
      return null;
    }
  }

  return () => {
    if (isContentsGone(contents)) return null;
    if (mainFrame && isWebFrameDead(mainFrame)) return null;
    if (frame && isWebFrameDead(frame)) return null;
    if (checkLive && !checkLive()) return null;
    if (initialTopUrl !== undefined && safeContentsUrl(contents) !== initialTopUrl) return null;
    if (frame) {
      try {
        if (mainFrame && frame !== mainFrame) {
          if (!Array.isArray(mainFrame.framesInSubtree) || !mainFrame.framesInSubtree.includes(frame)) return null;
        }
        if (frame.url !== initialFrameUrl || frame.origin !== initialFrameOrigin) return null;
      } catch {
        return null;
      }
    }
    const liveOrigin = readOrigin();
    if (!liveOrigin || !sameRequestOrigin(liveOrigin, initialOrigin)) return null;
    return liveOrigin;
  };
}

/** Resolve the initiating `WebFrameMain` for a `setPermissionRequestHandler` call (subframes must
 *  uniquely match one live entry in `contents.mainFrame.framesInSubtree`) and bind via `bindDocument`. */
function bindPermissionRequestDocument(
  contents: WebContents,
  initialReq: MediaRequestOrigin,
): (() => MediaRequestOrigin | null) | null {
  let mainFrame: WebFrameMain | undefined;
  try {
    mainFrame = (contents as { mainFrame?: WebFrameMain }).mainFrame;
  } catch {
    return null;
  }

  if (initialReq.isMainFrame === false) {
    if (!mainFrame || isWebFrameDead(mainFrame)) return null;
    let tree: WebFrameMain[];
    try {
      tree = mainFrame.framesInSubtree;
    } catch {
      return null;
    }
    if (!Array.isArray(tree)) return null;
    const canonicalReqOrigins = initialReq.origins.map(canonicalOrigin);
    const matches = tree.filter((candidate) => {
      if (candidate === mainFrame || isWebFrameDead(candidate)) return false;
      try {
        if (candidate.parent === null) return false;
        if (initialReq.url && candidate.url !== initialReq.url) return false;
        if (canonicalReqOrigins.length > 0) {
          if (!candidate.origin || !canonicalReqOrigins.includes(canonicalOrigin(candidate.origin))) return false;
        }
        return Boolean(initialReq.url || canonicalReqOrigins.length > 0);
      } catch {
        return false;
      }
    });
    if (matches.length !== 1) return null;
    const subframe = matches[0]!;
    return bindDocument({
      contents,
      mainFrame,
      frame: subframe,
      readOrigin: () => {
        try {
          return normalizeRequestOrigin(subframe.url || undefined, false, subframe.origin, ...initialReq.origins);
        } catch {
          return null;
        }
      },
    });
  }

  return bindDocument({
    contents,
    mainFrame,
    frame: mainFrame,
    readOrigin: () => {
      if (!mainFrame) return initialReq;
      try {
        return normalizeRequestOrigin(
          initialReq.url ?? (mainFrame.url || undefined),
          initialReq.isMainFrame,
          ...initialReq.origins,
          mainFrame.origin,
        );
      } catch {
        return null;
      }
    },
  });
}

function applyHandlers(ses: Session, handlers: InstalledHandlers): void {
  ses.setPermissionCheckHandler(handlers.check);
  ses.setPermissionRequestHandler(handlers.request);
  if (typeof ses.setDisplayMediaRequestHandler === 'function' && handlers.display) {
    ses.setDisplayMediaRequestHandler(handlers.display, handlers.displayOpts);
  }
}

function clearHandlers(ses: Session): void {
  try { ses.setPermissionCheckHandler(null); } catch { /* ignore */ }
  try { ses.setPermissionRequestHandler(null); } catch { /* ignore */ }
  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    try { ses.setDisplayMediaRequestHandler(null); } catch { /* ignore */ }
  }
}

/** Per-contents media capability and hook entry resolved at each grant boundary. */
export interface MediaPolicyEntry extends AllowMediaOpts {
  readonly video: boolean;
  readonly display: boolean;
}

export type PermissionPolicySource =
  | MediaPolicyEntry
  | ((contents: WebContents | null) => MediaPolicyEntry | undefined);

/** Single session permission-wiring primitive composed by `allowMedia`, `allowMicrophone`, and `createWindow`.
 *  Rejects mixing direct (`allowMedia`/`allowMicrophone`) and window-managed (`createWindow`) dispatchers
 *  on the same session so per-window options can never be silently overwritten or ignored. */
export function installMediaPermissions(
  ses: Session,
  allows: (contents: WebContents | null, request: MediaRequestOrigin) => boolean,
  policySource: PermissionPolicySource,
  owner: SessionPolicyOwner = 'direct',
): void {
  const existing = sessions.get(ses);
  if (existing && existing.owner !== owner) {
    throw new Error(
      owner === 'window'
        ? 'Session media permissions are already managed directly by allowMedia/allowMicrophone; pass CreateWindowOpts.media or use a separate session partition.'
        : 'Session media permissions are managed by createWindow; pass CreateWindowOpts.media or use a separate session partition.',
    );
  }
  // Window-managed sessions install one shared dispatcher once; per-window options resolve via `policySource`.
  if (existing && owner === 'window') return;

  const generation = (existing?.generation ?? 0) + 1;
  const isCurrent = (): boolean => sessions.get(ses)?.generation === generation;

  const resolvePolicy = (contents: WebContents | null): MediaPolicyEntry | undefined => {
    try {
      const entry = typeof policySource === 'function' ? policySource(contents) : policySource;
      if (observeIfThenable(entry)) return undefined;
      return entry && typeof entry === 'object' ? entry : undefined;
    } catch {
      return undefined;
    }
  };

  // Require literal `true` and observe rejected Promise results so accidentally async predicates
  // fail closed without producing unhandled rejections in Electron's main process.
  const safeAllows = (contents: WebContents | null, req: MediaRequestOrigin): boolean => {
    try {
      const result: unknown = allows(contents, req);
      observeIfThenable(result);
      return result === true;
    } catch {
      return false;
    }
  };

  // Recheck generation and contents liveness both before AND after host callbacks, in case `allows`
  // or `policySource` synchronously replaces the session policy or destroys the requesting WebContents.
  const authorize = (contents: WebContents | null, req: MediaRequestOrigin): MediaPolicyEntry | undefined => {
    if (!isCurrent() || isContentsGone(contents)) return undefined;
    const entry = resolvePolicy(contents);
    if (!entry || !isCurrent() || isContentsGone(contents)) return undefined;
    if (!safeAllows(contents, req)) return undefined;
    if (!isCurrent() || isContentsGone(contents)) return undefined;
    return entry;
  };

  const check: CheckHandler = (contents, permission, requestingOrigin, details) => {
    const req = normalizeRequestOrigin(
      details?.requestingUrl,
      typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : undefined,
      details?.securityOrigin,
      requestingOrigin,
    );
    const entry = authorize(contents, req);
    if (!entry) return false;
    if (permission === 'media') {
      return details?.mediaType === 'audio' || (entry.video === true && details?.mediaType === 'video');
    }
    if (entry.display === true && (permission as string) === 'display-capture') return true;
    return false;
  };

  const requestHandler: RequestHandler = (contents, permission, callback, details) => {
    let settled = false;
    const answer = (granted: boolean): void => {
      if (settled) return;
      settled = true;
      try { callback(granted); } catch { /* ignore disposed renderer callback errors */ }
    };

    const req = normalizeRequestOrigin(
      details && 'requestingUrl' in details ? details.requestingUrl : undefined,
      details && 'isMainFrame' in details && typeof details.isMainFrame === 'boolean' ? details.isMainFrame : undefined,
      details && 'securityOrigin' in details ? details.securityOrigin : undefined,
    );
    const readDocument = bindPermissionRequestDocument(contents, req);
    if (!readDocument) { answer(false); return; }

    const resolveAuthorized = (): MediaPolicyEntry | undefined => {
      const liveReq = readDocument();
      if (!liveReq) return undefined;
      const entry = authorize(contents, liveReq);
      if (!entry || !readDocument()) return undefined;
      return entry;
    };

    const initial = resolveAuthorized();
    if (!initial) { answer(false); return; }

    if (permission === 'media') {
      const rawTypes = details && 'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
      const types = new Set(rawTypes);
      if (types.size === 0) { answer(false); return; }
      for (const t of types) {
        if (t !== 'audio' && !(initial.video === true && t === 'video')) { answer(false); return; }
      }
      const canGrantMedia = (): MediaPolicyEntry | undefined => {
        const entry = resolveAuthorized();
        if (!entry) return undefined;
        if (types.has('video') && entry.video !== true) return undefined;
        return entry;
      };
      (async () => {
        if (types.has('audio')) {
          const forMic = canGrantMedia();
          if (!forMic) return false;
          if ((await (forMic.consent?.microphone ?? microphoneConsent)(contents)) !== true) return false;
        }
        if (types.has('video')) {
          const forCam = canGrantMedia();
          if (!forCam) return false;
          if ((await (forCam.consent?.camera ?? cameraConsent)(contents)) !== true) return false;
        }
        return true;
      })().then(
        (granted) => answer(granted === true && canGrantMedia() !== undefined),
        () => answer(false),
      );
      return;
    }

    if (initial.display === true && permission === 'display-capture') {
      const canGrantDisplay = (): MediaPolicyEntry | undefined => {
        const entry = resolveAuthorized();
        return entry?.display === true ? entry : undefined;
      };
      Promise.resolve()
        .then(() => {
          const entry = canGrantDisplay();
          if (!entry) return false;
          return (entry.consent?.screen ?? screenConsent)(contents);
        })
        .then(
          (granted) => answer(granted === true && canGrantDisplay() !== undefined),
          () => answer(false),
        );
      return;
    }

    answer(false);
  };

  // Always replace any prior display-media handler on the session; keeping `useSystemPicker: false`
  // ensures authorization, `userGesture`, `audioRequested` refusal, and screen consent run on every path.
  const display: DisplayHandler | undefined = typeof ses.setDisplayMediaRequestHandler === 'function'
    ? (request, callback) => {
        const live = resolveLiveFrame(request);
        if (!live) return;
        const { frame, contents } = live;

        const readDocument = bindDocument({
          contents,
          frame,
          checkLive: () => !isFrameGone(request, contents),
          readOrigin: () => readLiveFrameOrigin(request, frame),
        });

        const canGrantDisplay = (): MediaPolicyEntry | undefined => {
          if (!readDocument || !isCurrent()) return undefined;
          try {
            if (!request.userGesture || !request.videoRequested || request.audioRequested) return undefined;
          } catch {
            return undefined;
          }
          const liveReq = readDocument();
          if (!liveReq) return undefined;
          const entry = authorize(contents, liveReq);
          if (!entry || entry.display !== true || !readDocument()) return undefined;
          return entry;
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
            if ((await customScreen(contents)) !== true) { respond({}); return; }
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
            if ((await screenConsent(contents)) !== true) { respond({}); return; }
            if (!canGrantDisplay()) { respond({}); return; }
          }

          if (!Array.isArray(sources) || sources.length === 0) { respond({}); return; }
          const chosen = await pickSource(sources, contents);
          respond(chosen && typeof chosen === 'object' ? { video: chosen } : {});
        })().catch(() => respond({}));
      }
    : undefined;

  const nextHandlers: InstalledHandlers = {
    check,
    request: requestHandler,
    display,
    displayOpts: display ? { useSystemPicker: false } : undefined,
  };

  try {
    applyHandlers(ses, nextHandlers);
  } catch (err) {
    // Roll back to previously installed handlers (or clear partial first-install handlers)
    // so a setter throw never leaves a session in a half-installed state.
    if (existing) {
      try { applyHandlers(ses, existing.handlers); } catch { /* best-effort rollback */ }
    } else {
      clearHandlers(ses);
    }
    throw err;
  }
  sessions.set(ses, { generation, owner, handlers: nextHandlers });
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
    ...opts,
  });
}
