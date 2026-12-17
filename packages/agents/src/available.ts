import { uniqueAttachments } from '@lloyal-labs/media';
import type { Attachment } from '@lloyal-labs/media';

/**
 * The assets available to a run: roots any tool call in it may read, and nothing projected. A pool holds one for as
 * long as it runs, so a root stays available after the agent that admitted it is pruned. Every root joins it the same
 * way, once, by its digest: the roots the host stages the pool with, a root a tool result admits, and a root the host
 * stages while the run runs.
 *
 * @category Agents
 */
export interface AvailableAssets {
  /** Make roots available: each joins once, by its digest, in the order it came. */
  admit(roots: readonly Attachment[]): void;
  /** What is available now, in the order it joined: what a tool call is handed. */
  snapshot(): readonly Attachment[];
}

/** The assets available to a run, starting from what the host stages it with. */
export function availableAssets(staged: readonly Attachment[] = []): AvailableAssets {
  let roots: Attachment[] = [];
  const assets: AvailableAssets = {
    admit(more) {
      roots = uniqueAttachments([...roots, ...more]);
    },
    snapshot: () => [...roots],
  };
  assets.admit(staged);
  return assets;
}
