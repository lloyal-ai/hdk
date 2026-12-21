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

function normalizeRequest(
  url: string | undefined,
  isMainFrame: boolean | undefined,
  ...rawOrigins: (string | undefined)[]
): MediaRequest {
  const origins: string[] = [];
  for (const raw of rawOrigins) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const value = networkOrigin(trimmed) ?? trimmed;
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
  sessions.set(ses, state);

  const isCurrent = (): boolean => sessions.get(ses)?.generation === generation;

  const resolvePolicy = (contents: WebContents | null): MediaPolicy | undefined => {
    try {
      const resolved = typeof policySource === 'function' ? policySource(contents) : policySource;
      if (resolved && typeof (resolved as { then?: unknown }).then === 'function') return undefined;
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
    let allowed = false;
    try { allowed = allows(contents, req) === true; } catch { allowed = false; }
    if (!allowed) return undefined;
    if (!isCurrent() || contentsGone(contents)) return undefined;
    return entry;
  };

  ses.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const req = normalizeRequest(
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
    return entry.display && (permission as string) === 'display-capture';
  });

  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    let answered = false;
    const settle = (granted: boolean): void => {
      if (answered) return;
      answered = true;
      try { callback(granted); } catch { /* renderer/frame went away */ }
    };
    const d = details as {
      requestingUrl?: string;
      isMainFrame?: boolean;
      securityOrigin?: string;
      mediaTypes?: string[];
    };
    const req = normalizeRequest(d?.requestingUrl, d?.isMainFrame, d?.securityOrigin);
    const initial = authorize(contents, req);
    if (!initial) { settle(false); return; }

    if (permission === 'media') {
      const types = new Set(d?.mediaTypes ?? []);
      if (types.size === 0) { settle(false); return; }
      for (const type of types) {
        if (type !== 'audio' && !(initial.video && type === 'video')) { settle(false); return; }
      }
      (async () => {
        const forMic = authorize(contents, req);
        if (!forMic) return false;
        if (types.has('audio') && (await (forMic.consent?.microphone ?? microphoneConsent)(contents)) !== true) return false;
        const forCam = authorize(contents, req);
        if (!forCam) return false;
        if (types.has('video') && (await (forCam.consent?.camera ?? cameraConsent)(contents)) !== true) return false;
        return authorize(contents, req) !== undefined;
      })().then((granted) => settle(granted === true), () => settle(false));
      return;
    }

    if (permission === 'display-capture' && initial.display) {
      // The display-media handler owns screen consent and the picker; this permission only
      // authorizes the owned main frame to reach it.
      settle(authorize(contents, req) !== undefined);
      return;
    }

    settle(false);
  });

  if (typeof ses.setDisplayMediaRequestHandler !== 'function') return;
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      let answered = false;
      const settle = (streams: Streams): void => {
        if (answered) return;
        answered = true;
        try { callback(streams); } catch { /* frame went away between check and callback */ }
      };

      const initialSubject = displaySubject(request);
      if (!initialSubject) { settle({}); return; }
      const { contents } = initialSubject;
      const current = (): MediaRequest | null => {
        if (frameGone(request, contents)) return null;
        const subject = displaySubject(request);
        return subject && subject.contents === contents ? subject.req : null;
      };

      const initial = authorize(contents, initialSubject.req);
      if (!initial) { settle({}); return; }
      try {
        if (!request.userGesture || !request.videoRequested || request.audioRequested) { settle({}); return; }
      } catch {
        settle({});
        return;
      }

      const customScreen = initial.consent?.screen;
      const customPicker = initial.pickSource;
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
          sources = await electron.desktopCapturer.getSources({ types });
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
        if (!chosen || !req || !authorize(contents, req)) { settle({}); return; }
        settle({ video: chosen });
      })().catch(() => settle({}));
    },
    { useSystemPicker: false },
  );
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
