import { Source } from '@lloyal-labs/rig';
import type { Tool } from '@lloyal-labs/lloyal-agents';

/**
 * The conversation's source: its four tools, and nothing to research. Its table of contents is empty, so it takes
 * part in no run's research by the rule every source follows: a planner never routes to it, and a sub-agent is
 * never told of it. A harness that holds a call takes it by name.
 */
export class ConversationSource extends Source {
  /** @inheritDoc */
  readonly name = 'conversation';
  private readonly _tools: Tool[];

  constructor(tools: Tool[]) {
    super();
    this._tools = tools;
  }

  /** @inheritDoc */
  get tools(): Tool[] {
    return this._tools;
  }

  /** Nothing to read for any run. */
  override promptData(): { toc: string } {
    return { toc: '' };
  }
}
