/**
 * Audio-only microphone compatibility surface: owns the dev-launch microphone
 * prompt and its config-event parsing, and delegates session policy to
 * `media.ts` and OS consent to `consent.ts`.
 *
 * @category Desktop
 */
import type { Session, WebContents } from 'electron';
import { microphoneConsent, setDevelopmentMode } from './consent';
import { installMediaPolicy } from './media';

export { microphoneConsent };

/** In a dev boot, ask for the microphone once when the engine says the harness dictates.
 *  Camera and screen stay on-demand and never prompt at launch. */
function loadedConfig(ev: unknown): { dev: boolean; dictates: boolean } | null {
  if (typeof ev !== 'object' || ev === null) return null;
  const { type, config, dev } = ev as { type?: unknown; config?: { model?: { transcription?: unknown } }; dev?: unknown };
  if (type !== 'config:loaded') return null;
  return { dev: dev === true, dictates: config?.model?.transcription !== undefined };
}

let askedAtLaunch = false;

export function prepareMicrophone(ev: unknown, contents: () => WebContents | null): void {
  const loaded = loadedConfig(ev);
  if (!loaded) return;
  setDevelopmentMode(loaded.dev);
  if (!loaded.dev || askedAtLaunch || !loaded.dictates) return;
  askedAtLaunch = true;
  void microphoneConsent(contents()).catch(() => undefined);
}

/** Grant audio capture to windows `owns` vouches for, after consent, and deny every other request.
 *  This preserves the legacy contents-only contract; camera and display capture stay disabled. */
export function allowMicrophone(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  consent: (contents: WebContents | null) => Promise<boolean> = microphoneConsent,
): void {
  installMediaPolicy(
    ses,
    (contents) => contents !== null && owns(contents),
    {
      video: false,
      display: false,
      consent: { microphone: consent },
      requireMainFrame: false,
    },
    'direct',
  );
}
