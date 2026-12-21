/**
 * Compatibility facade for audio-only microphone permission handling.
 *
 * Shared TCC state, refusal dialogs, and unified microphone/camera/screen
 * permissions live in `./media`.
 *
 * @category Desktop
 */
import type { Session, WebContents } from 'electron';
import { installMediaPermissions, microphoneConsent, prepareMicrophone } from './media';

export { microphoneConsent, prepareMicrophone };

/** Grant audio capture to windows `owns` vouches for (denying explicit subframes where
 *  `isMainFrame === false`), after consent, and deny every other request. */
export function allowMicrophone(
  ses: Session,
  owns: (contents: WebContents | null) => boolean,
  consent: (contents: WebContents | null) => Promise<boolean> = microphoneConsent,
): void {
  installMediaPermissions(
    ses,
    // Electron always sets `isMainFrame` to a boolean at runtime (`false` for iframes); checking
    // `!== false` denies subframes while staying compatible with legacy unit mocks that omit `isMainFrame`.
    (contents, request) => request.isMainFrame !== false && owns(contents) === true,
    {
      video: false,
      display: false,
      consent: { microphone: consent },
    },
  );
}
