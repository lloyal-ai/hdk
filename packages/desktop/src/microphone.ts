/**
 * Compatibility facade for audio-only microphone permission handling. Shared
 * TCC consent lives in `consent.ts`; the unified session policy lives in
 * `media.ts`.
 *
 * @category Desktop
 */
import type { Session, WebContents } from 'electron';
import { microphoneConsent, prepareMicrophone } from './consent';
import { installMediaPolicy } from './media';

export { microphoneConsent, prepareMicrophone };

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
