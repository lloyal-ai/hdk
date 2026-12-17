import { createContext } from 'effection';
import type { Operation } from 'effection';
import type { Agent } from '@lloyal-labs/lloyal-agents';

/**
 * The work a call hands out, as the conversation's tools reach it. The harness that holds the call provides it in
 * the scope its pool runs in, and keeps the record of each task: the number the agent knows it by, where it stands,
 * and what came of it. The tools only ask.
 *
 * Work is started and ended beside the pool's loop, which goes on meanwhile: what `start` and `end` want of the model
 * they ask of the pool, as a spawn, a cancel or a keep its loop carries out, and never of the model itself.
 */
export interface Tasks {
  /** Start a sub-agent on `task`, for `source`, one of the protocols the agent was told of, asked by `caller`: null
   *  once it is seated, or the sentence that says why it could not be. */
  start(task: string, source: string | undefined, caller: Agent | undefined): Operation<string | null>;
  /** How the tasks numbered are getting on, every task when none is numbered: what the agent reads back. */
  progress(numbers: readonly number[]): unknown;
  /** Change a task under way: null once its sub-agent will read the change at its next step, or why it could not. */
  change(n: number, change: string): Operation<string | null>;
  /** End a task, its sub-agent handing in what it found when `keep`, else dropping it: whether there was one. */
  end(n: number, keep: boolean): Operation<boolean>;
}

/** Where the conversation's tools find the call's tasks: provided by the harness in the scope its pool runs in. */
export const Tasks = createContext<Tasks>('lloyal.conversation.tasks');
