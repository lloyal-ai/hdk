import type { MediaEvictionSpan } from '@lloyal-labs/sdk';

/** One admitted observation key and the ledger spans its own input landed. */
export interface ClosedTurnMedia {
  key: string;
  spans: readonly MediaEvictionSpan[];
}
