/**
 * Desktop media permissions: microphone, camera and video-only screen capture
 * for authorized app windows. OS consent and dialogs live in `consent.ts`;
 * page-origin policy lives in `window.ts`; this module owns the Electron
 * session handlers and the fail-closed grant gate.
 *
 * @category Desktop
 */
import * as electron from 'electron';
import type {
  DesktopCapturerSource,
  DisplayMediaRequestHandlerHandlerRequest,
  Session,
  Streams,
  WebContents,
} from 'electron';
import { cameraConsent, microphoneConsent, screenConsent, showDialog } from './consent';
import type { MediaConsent } from './consent';
import { networkOrigin } from './origin';

export { cameraConsent, microphoneConsent, screenConsent } from './consent';
export type { MediaConsent } from './consent';

export type DisplaySourcePicker = (
  sources: DesktopCapturerSource[],
  contents: WebContents | null,
) => Promise<DesktopCapturerSource | null>;

export interface AllowMediaOpts {
  consent?: MediaConsent;
  pickSource?: DisplaySourcePicker;
}

/** Normalized request metadata passed to a policy's ownership predicate. */
export interface MediaRequest {
  readonly url?: string;
  readonly origins: readonly string[];
  readonly isMainFrame: boolean;
}

/** Per-contents policy entry resolved at each grant boundary. */
export interface MediaPolicy {
  readonly video: boolean;
  readonly display: boolean;
  readonly consent?: MediaConsent;
  readonly pickSource?: DisplaySourcePicker;
  /** Defaults to true. `allowMicrophone` keeps its legacy contents-only contract. */
  readonly requireMainFrame?: boolean;
}

type PolicySource = MediaPolicy | ((contents: WebContents | null) => MediaPolicy | undefined);
type SessionOwner = 'direct' | 'window';

interface SessionState {
  readonly generation: number;
  readonly owner: SessionOwner;
}

const sessions = new WeakMap<Session, SessionState>();

function observeIfThenable(value: unknown): void {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return;
  try {
    if (typeof (value as { then?: unknown }).then !== 'function') return;
    Promise.resolve(value as PromiseLike<unknown>).catch(() => undefined);
  } catch { /* non-standard thenable */ }
}

function normalizeRequest(
  url: string | undefined,
  isMainFrame: boolean | undefined,
  ...rawOrigins: (string | null | undefined)[]
): MediaRequest {
  const origins: string[] = [];
  for (const raw of rawOrigins) {
    if (raw == null) continue;
    const trimmed = raw.trim();
    // An explicit blank origin is Chromium's opaque-origin serialization; never drop it.
    const value = trimmed === '' ? 'null' : (networkOrigin(trimmed) ?? trimmed);
    if (!origins.includes(value)) origins.push(value);
  }
  return {
    url: url?.trim() || undefined,
    origins,
    isMainFrame: isMainFrame === true,
  };
}

function contentsGone(contents: WebContents | null): boolean {
  if (!contents) return true;
  try {
    return typeof contents.isDestroyed === 'function' && contents.isDestroyed();
  } catch {
    return true;
  }
}

function frameGone(request: DisplayMediaRequestHandlerHandlerRequest, contents: WebContents | null): boolean {
  try {
    const frame = request.frame;
    if (!frame || frame.detached) return true;
    const check = (frame as unknown as { isDestroyed?: () => boolean }).isDestroyed;
    if (typeof check === 'function' && check.call(frame)) return true;
  } catch {
    return true;
  }
  return contentsGone(contents);
}

/** Default fallback picker: zero sources deny; one source is used directly; multiple sources
 *  show a native choice dialog and cancel returns null. It never falls back to the primary screen. */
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

function displaySubject(request: DisplayMediaRequestHandlerHandlerRequest): {
  contents: WebContents;
  req: MediaRequest;
} | null {
  try {
    const frame = request.frame;
    if (!frame || frame.detached) return null;
    const check = (frame as unknown as { isDestroyed?: () => boolean }).isDestroyed;
    if (typeof check === 'function' && check.call(frame)) return null;
    if (typeof electron.webContents?.fromFrame !== 'function') return null;
    const contents = electron.webContents.fromFrame(frame);
    if (!contents || contentsGone(contents)) return null;
    const isMainFrame = 'parent' in frame ? frame.parent === null : false;
    return {
      contents,
      req: normalizeRequest(frame.url, isMainFrame, request.securityOrigin, frame.origin),
    };
  } catch {
    return null;
  }
}

type CheckHandler = Parameters<Session['setPermissionCheckHandler']>[0];
type RequestHandler = Parameters<Session['setPermissionRequestHandler']>[0];
type DisplayHandler = (request: DisplayMediaRequestHandlerHandlerRequest, callback: (streams: Streams) => void) => void;

interface InstalledHandlers {
  readonly check: CheckHandler;
  readonly request: RequestHandler;
  readonly display: DisplayHandler | undefined;
  readonly displayOpts: { useSystemPicker: false } | undefined;
}

interface DocumentBinding {
  readonly live: () => boolean;
  readonly dispose: () => void;
}

const managed = new WeakMap<Session, InstalledHandlers>();

function bindDocument(contents: WebContents): DocumentBinding {
  let live = true;
  const onNavigate = (...args: unknown[]) => {
    const details = args[0] as { isMainFrame?: unknown; isSameDocument?: unknown } | undefined;
    const isMainFrame = typeof details?.isMainFrame === 'boolean'
      ? details.isMainFrame
      : typeof args[3] === 'boolean' ? args[3] : undefined;
    const isSameDocument = typeof details?.isSameDocument === 'boolean'
      ? details.isSameDocument
      : typeof args[2] === 'boolean' ? args[2] : undefined;
    if (isMainFrame === true && isSameDocument === false) live = false;
  };
  const onGone = () => { live = false; };
  const emitter = contents as unknown as { on?: Function; removeListener?: Function };
  if (typeof emitter.on === 'function' && typeof emitter.removeListener === 'function') {
    try {
      emitter.on.call(contents, 'did-start-navigation', onNavigate);
      emitter.on.call(contents, 'did-navigate', onGone);
      emitter.on.call(contents, 'render-process-gone', onGone);
      emitter.on.call(contents, 'destroyed', onGone);
    } catch {
      live = false;
    }
  }
  return {
    live: () => live,
    dispose: () => {
      live = false;
      if (typeof emitter.removeListener === 'function') {
        try {
          emitter.removeListener.call(contents, 'did-start-navigation', onNavigate);
          emitter.removeListener.call(contents, 'did-navigate', onGone);
          emitter.removeListener.call(contents, 'render-process-gone', onGone);
          emitter.removeListener.call(contents, 'destroyed', onGone);
        } catch { /* contents already gone */ }
      }
    },
  };
}

/**
 * Install one unified media policy on a session. The policy source may resolve
 * per-window entries; every grant boundary rechecks generation, liveness,
 * main-frame status and ownership, and every Electron callback is settled once.
 */
export function installMediaPolicy(
  ses: Session,
  allows: (contents: WebContents | null, request: MediaRequest) => boolean,
  policySource: PolicySource,
  owner: SessionOwner = 'direct',
): void {
  const previous = sessions.get(ses);
  if (previous && previous.owner !== owner) {
    throw new Error(`Cannot mix ${owner} media permissions with an existing ${previous.owner} policy on one session`);
  }
  // Sibling windows share one window-owned dispatcher; only direct policies are replaced.
  if (previous?.owner === 'window' && owner === 'window') return;
  const generation = (previous?.generation ?? 0) + 1;
  const state: SessionState = { generation, owner };
  const isCurrent = (): boolean => sessions.get(ses)?.generation === generation;

  const resolvePolicy = (contents: WebContents | null): MediaPolicy | undefined => {
    try {
      const resolved = typeof policySource === 'function' ? policySource(contents) : policySource;
      if (resolved && typeof (resolved as { then?: unknown }).then === 'function') {
        observeIfThenable(resolved);
        return undefined;
      }
      return resolved;
    } catch {
      return undefined;
    }
  };

  const authorize = (contents: WebContents | null, req: MediaRequest): MediaPolicy | undefined => {
    if (!isCurrent() || contentsGone(contents)) return undefined;
    const entry = resolvePolicy(contents);
    if (!entry) return undefined;
    if (entry.requireMainFrame !== false && req.isMainFrame !== true) return undefined;
    let allowed: unknown = false;
    try { allowed = allows(contents, req); } catch { allowed = false; }
    if (allowed !== true) {
      observeIfThenable(allowed);
      return undefined;
    }
    if (!isCurrent() || contentsGone(contents)) return undefined;
    return entry;
  };

  /** Audio and video media requests only; a request with no media type is not a media grant. */
  const allowsMedia = (entry: MediaPolicy, request: { mediaType?: unknown; mediaTypes?: readonly string[] }): boolean => {
    const types = new Set<string>();
    if (typeof request.mediaType === 'string') types.add(request.mediaType);
    for (const type of request.mediaTypes ?? []) types.add(type);
    if (types.size === 0) return false;
    return [...types].every((type) => type === 'audio' || (entry.video && type === 'video'));
  };

  /** Electron's getDisplayMedia asks `media` with no type before the display handler; recognize it as a display request. */
  const isDisplayRequest = (permission: string, details: { mediaType?: unknown; mediaTypes?: readonly string[] }): boolean =>
    permission === 'display-capture'
    || (permission === 'media' && details.mediaType === undefined && (details.mediaTypes?.length ?? 0) === 0);

  const checkHandler: CheckHandler = (contents, permission, requestingOrigin, details) => {
    const req = normalizeRequest(
      details?.requestingUrl,
      typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : undefined,
      details?.securityOrigin,
      requestingOrigin,
    );
    const entry = authorize(contents, req);
    if (!entry) return false;
    if (isDisplayRequest(permission, { ...(details?.mediaType !== undefined ? { mediaType: details.mediaType } : {}) })) return entry.display === true;
    if (permission === 'media') return allowsMedia(entry, { ...(details?.mediaType !== undefined ? { mediaType: details.mediaType } : {}) });
    return false;
  };

  const requestHandler: RequestHandler = (contents, permission, callback, details) => {
    let answered = false;
    const bound = bindDocument(contents);
    const settle = (granted: boolean): void => {
      if (answered) return;
      answered = true;
      bound.dispose();
      try { callback(granted); } catch { /* renderer/frame went away */ }
    };
    const d = details as {
      requestingUrl?: string;
      isMainFrame?: boolean;
      securityOrigin?: string;
      mediaTypes?: string[];
    };
    const req = normalizeRequest(d?.requestingUrl, d?.isMainFrame, d?.securityOrigin);
    const canGrant = (): MediaPolicy | undefined => {
      if (!bound.live()) return undefined;
      const entry = authorize(contents, req);
      return entry && bound.live() ? entry : undefined;
    };
    const initial = canGrant();
    if (!initial) { settle(false); return; }

    if (isDisplayRequest(permission, d ?? {})) {
      const current = canGrant();
      settle(current !== undefined && current.display === true);
      return;
    }

    if (permission === 'media') {
      const types = new Set(d?.mediaTypes ?? []);
      if (!allowsMedia(initial, { mediaTypes: [...types] })) { settle(false); return; }
      (async () => {
        const forMic = canGrant();
        if (!forMic) return false;
        if (types.has('audio') && (await (forMic.consent?.microphone ?? microphoneConsent)(contents)) !== true) return false;
        const forCam = canGrant();
        if (!forCam) return false;
        if (types.has('video') && (await (forCam.consent?.camera ?? cameraConsent)(contents)) !== true) return false;
        return canGrant() !== undefined;
      })().then(
        (granted) => settle(granted === true && canGrant() !== undefined),
        () => settle(false),
      );
      return;
    }

    settle(false);
  };

  const displayHandler: DisplayHandler | undefined = typeof ses.setDisplayMediaRequestHandler === 'function'
    ? (request, callback) => {
        let answered = false;
        let bound: DocumentBinding | undefined;
        const settle = (streams: Streams): void => {
          if (answered) return;
          answered = true;
          bound?.dispose();
          try { callback(streams); } catch { /* frame went away between check and callback */ }
        };

        const initialSubject = displaySubject(request);
        if (!initialSubject) { settle({}); return; }
        const { contents } = initialSubject;
        bound = bindDocument(contents);
        const current = (): MediaRequest | null => {
          if (!bound?.live() || frameGone(request, contents)) return null;
          const subject = displaySubject(request);
          return subject && subject.contents === contents ? subject.req : null;
        };

        const initial = authorize(contents, initialSubject.req);
        if (!initial || initial.display !== true) { settle({}); return; }
        try {
          if (!request.userGesture || !request.videoRequested || request.audioRequested) { settle({}); return; }
        } catch {
          settle({});
          return;
        }

        let customScreen: MediaConsent['screen'];
        let customPicker: DisplaySourcePicker | undefined;
        try {
          customScreen = initial.consent?.screen;
          customPicker = initial.pickSource;
        } catch {
          settle({});
          return;
        }
        const pickSource = customPicker ?? pickDisplaySource;
        const types: ('screen' | 'window')[] = customPicker ? ['screen', 'window'] : ['screen'];

        (async () => {
          // Caller-supplied screen veto runs before source enumeration; built-in macOS consent runs
          // after getSources so a fresh install registers in Screen Recording before a refusal dialog.
          if (customScreen) {
            if ((await customScreen(contents)) !== true) { settle({}); return; }
            const req = current();
            if (!req || !authorize(contents, req)) { settle({}); return; }
          }

          let sources: DesktopCapturerSource[];
          try {
            sources = await electron.desktopCapturer.getSources({ types, ...(customPicker ? {} : { thumbnailSize: { width: 0, height: 0 } }) });
          } catch {
            if (!customScreen) await screenConsent(contents).catch(() => false);
            settle({});
            return;
          }
          let req = current();
          if (!req || !authorize(contents, req)) { settle({}); return; }

          if (!customScreen) {
            if ((await screenConsent(contents)) !== true) { settle({}); return; }
            req = current();
            if (!req || !authorize(contents, req)) { settle({}); return; }
          }

          if (!Array.isArray(sources) || sources.length === 0) { settle({}); return; }
          const chosen = await pickSource(sources, contents);
          req = current();
          if (!chosen || !req) { settle({}); return; }
          const entry = authorize(contents, req);
          if (!entry || entry.display !== true || !bound?.live()) { settle({}); return; }
          settle({ video: chosen });
        })().catch(() => settle({}));
      }
    : undefined;
  const displayOpts: { useSystemPicker: false } | undefined = displayHandler ? { useSystemPicker: false } : undefined;

  const previousManaged = managed.get(ses);
  let installedCheck = false;
  let installedRequest = false;
  let installedDisplay = false;
  try {
    ses.setPermissionCheckHandler(checkHandler);
    installedCheck = true;
    ses.setPermissionRequestHandler(requestHandler);
    installedRequest = true;
    if (displayHandler) {
      ses.setDisplayMediaRequestHandler(displayHandler, displayOpts);
      installedDisplay = true;
    }
    sessions.set(ses, state);
    managed.set(ses, { check: checkHandler, request: requestHandler, display: displayHandler, displayOpts });
  } catch (err) {
    if (previousManaged) {
      if (installedCheck) try { ses.setPermissionCheckHandler(previousManaged.check); } catch { /* keep fail-closed */ }
      if (installedRequest) try { ses.setPermissionRequestHandler(previousManaged.request); } catch { /* keep fail-closed */ }
      if (installedDisplay && previousManaged.display) {
        try { ses.setDisplayMediaRequestHandler(previousManaged.display, previousManaged.displayOpts); } catch { /* keep fail-closed */ }
      }
    }
    throw err;
  }
}

/** Grant microphone, camera and video-only screen capture to main-frame requests
 *  for windows `owns` vouches for, after per-surface OS consent. */
export function allowMedia(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  opts: AllowMediaOpts = {},
): void {
  installMediaPolicy(
    ses,
    (contents) => contents !== null && owns(contents),
    {
      video: true,
      display: true,
      consent: opts.consent,
      pickSource: opts.pickSource,
      requireMainFrame: true,
    },
    'direct',
  );
}
