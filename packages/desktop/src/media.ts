/**
 * Media and display capture, for the app's own windows and nothing else.
 *
 * Chromium asks the session, the session asks the operating system for each
 * TCC surface separately (microphone, camera, screen recording), and a refusal
 * reaches the renderer as a refusal rather than a silent hang. Display audio
 * and foreign windows stay denied.
 *
 * Packaging note: shipped macOS builds must declare `NSCameraUsageDescription`
 * and `NSScreenCaptureUsageDescription` (alongside `NSMicrophoneUsageDescription`)
 * in their Info.plist; mocked unit tests verify the session policy, not real
 * macOS TCC prompts or the native ScreenCaptureKit picker.
 *
 * @category Desktop
 */
import { BrowserWindow, desktopCapturer, dialog, shell, systemPreferences, webContents } from 'electron';
import type {
  DesktopCapturerSource,
  DisplayMediaRequestHandlerHandlerRequest,
  MessageBoxOptions,
  Session,
  WebContents,
} from 'electron';

/** The boot's `LLOYAL_DEV` signal, as `config:loaded.dev` carries it: the same gate dev-tools loads behind. */
let dev = false;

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
  if (response === 0) void shell.openExternal(surface.settingsUrl);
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
  // macOS has no `askForMediaAccess('screen')`; return true so the OS system picker or
  // `desktopCapturer.getSources` prompts when screen status is `not-determined` or `unknown`.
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

/** The operating system's answer for Screen Recording. Standing refusal: explains where to allow it; undecided lets the OS picker prompt. */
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

/** Default fallback picker when the native macOS 15+ system picker is unavailable:
 *  one source is returned directly; multiple sources show a native choice dialog without ever
 *  silently picking a primary screen; cancelling returns `null`. */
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

function isFrameGone(request: DisplayMediaRequestHandlerHandlerRequest, contents: WebContents | null): boolean {
  const frame = request.frame;
  if (!frame || frame.detached) return true;
  return contents !== null && typeof contents.isDestroyed === 'function' && contents.isDestroyed();
}

interface PermissionPolicy {
  readonly video: boolean;
  readonly display: boolean;
  readonly consent?: MediaConsent;
  readonly pickSource?: DisplaySourcePicker;
}

/** Single session permission-wiring primitive composed by both `allowMedia` and `allowMicrophone`. */
export function installMediaPermissions(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  policy: PermissionPolicy,
): void {
  const mic = policy.consent?.microphone ?? microphoneConsent;
  const cam = policy.consent?.camera ?? cameraConsent;
  const screen = policy.consent?.screen ?? screenConsent;
  const customPicker = policy.pickSource;
  const pickSource = customPicker ?? pickDisplaySource;
  const useSystemPicker = process.platform === 'darwin' && customPicker === undefined;

  ses.setPermissionCheckHandler((contents, permission, _origin, details) => {
    if (!owns(contents)) return false;
    if (permission === 'media') {
      return details?.mediaType === 'audio' || (policy.video && details?.mediaType === 'video');
    }
    if (policy.display && permission === 'display-capture') return true;
    return false;
  });

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (!owns(contents)) { callback(false); return; }

    if (permission === 'media') {
      const types = new Set(details && 'mediaTypes' in details ? (details.mediaTypes ?? []) : []);
      if (types.size === 0) { callback(false); return; }
      for (const t of types) {
        if (t !== 'audio' && !(policy.video && t === 'video')) { callback(false); return; }
      }
      (async () => {
        if (types.has('audio') && !(await mic(contents))) return false;
        if (types.has('video') && !(await cam(contents))) return false;
        return true;
      })().then(callback, () => callback(false));
      return;
    }

    // For `display-capture`, Electron passes `PermissionRequest` (no `mediaTypes`). On macOS 15+
    // with `useSystemPicker: true`, ScreenCaptureKit manages per-session consent inside the native
    // picker even when legacy `getMediaAccessStatus('screen')` is `denied`, so we gate ownership
    // here without blocking the OS picker on legacy TCC.
    if (policy.display && permission === 'display-capture') {
      callback(true);
      return;
    }

    callback(false);
  });

  if (!policy.display) return;

  // On macOS 15+ without a custom picker, `useSystemPicker: true` delegates to ScreenCaptureKit's
  // native picker and bypasses this JS handler (ownership is gated by the permission handlers above).
  // On macOS <15, Linux, Windows, or when `opts.pickSource` is provided, this handler enforces
  // ownership, userGesture, video-only (refusing `audioRequested`), screen TCC consent, and picking.
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      let settled = false;
      const frame = request.frame;
      if (!frame || frame.detached) return;
      let contents: WebContents | null = null;
      try { contents = webContents.fromFrame(frame) ?? null; } catch { return; }

      const respond = (streams: { video: DesktopCapturerSource } | null): void => {
        if (settled || isFrameGone(request, contents)) return;
        settled = true;
        try { callback(streams); } catch { /* frame navigated or destroyed between check and callback */ }
      };

      if (isFrameGone(request, contents)) return;
      if (!owns(contents) || !request.userGesture || !request.videoRequested || request.audioRequested) {
        respond(null);
        return;
      }

      // Built-in dialog fallback lists displays (`['screen']`) so dozens of background windows never
      // overflow a native alert; a caller-supplied `pickSource` receives screens and windows alike.
      const types: ('screen' | 'window')[] = customPicker ? ['screen', 'window'] : ['screen'];
      (async () => {
        // Call `getSources` before `screen(contents)` so on a fresh macOS <15 install macOS registers
        // the app in System Settings → Screen Recording before any standing-refusal dialog points there.
        let sources: DesktopCapturerSource[];
        try {
          sources = await desktopCapturer.getSources({ types });
        } catch {
          if (!isFrameGone(request, contents)) await screen(contents).catch(() => false);
          respond(null);
          return;
        }
        if (isFrameGone(request, contents)) return;
        if (!(await screen(contents))) { respond(null); return; }
        if (isFrameGone(request, contents)) return;
        if (sources.length === 0) { respond(null); return; }
        const chosen = await pickSource(sources, contents);
        respond(chosen ? { video: chosen } : null);
      })().catch(() => respond(null));
    },
    { useSystemPicker },
  );
}

/** Grant microphone, camera, and video-only screen capture to the windows `owns` vouches for,
 *  after per-surface OS consent, and deny display audio, foreign windows, and every other permission. */
export function allowMedia(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  opts: AllowMediaOpts = {},
): void {
  installMediaPermissions(ses, owns, {
    video: true,
    display: true,
    consent: opts.consent,
    pickSource: opts.pickSource,
  });
}
