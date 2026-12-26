import type { Operation } from 'effection';
import type { Attachment } from '@lloyal-labs/media';

/** One line of text read from an image, with the recogniser's confidence. */
export interface OcrLine {
  readonly text: string;
  /** Mean confidence of the line, 0 to 1. */
  readonly score: number;
}

/** What OCR read from one image: the lines in reading order and their joined text. */
export interface OcrReading {
  readonly text: string;
  readonly lines: readonly OcrLine[];
}

/**
 * The OCR service: text read from a still image, for a screen or document the model also sees as pixels.
 * The caller decides how much of the reading reaches the model; the service only reads the image.
 *
 * @category Rig
 */
export interface Ocr {
  /** Read one admitted JPEG or PNG image root. */
  read(image: Attachment): Operation<OcrReading>;
}
