/**
 * The conversation's four tools, one noun and four verbs: start work, ask after it, change it, end it. Each asks
 * the call's {@link Tasks} and addresses a task by the number the agent was told it by. Each takes a list, since a
 * turn makes one call. A tool that throws discards its caller, so every failure here is a sentence the model reads.
 */
import type { Operation } from 'effection';
import { CallingAgent, Tool } from '@lloyal-labs/lloyal-agents';
import type { JsonSchema } from '@lloyal-labs/lloyal-agents';
import { Tasks } from './tasks';

/** Said where the tools run with no call's tasks in scope. */
const NO_CALL = { error: 'There is no call here to hand work to.' };

/** A task's number as a call wrote it: a whole number, or one written out in digits as a string. Nothing else names
 *  a task, however `Number` would read it (`true`, `null`, `''`, `'0x10'`). */
const numberOf = (value: unknown): number | undefined => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(n) ? n : undefined;
};

/** The numbers a call names, each read as {@link numberOf} reads it. */
const numbersIn = (value: unknown): number[] =>
  (Array.isArray(value) ? value : []).map(numberOf).filter((n): n is number => n !== undefined);

/** Start work: a sub-agent for each task, for the source it names. The call returns once each is seated, or says
 *  which could not be and why; what each finds is told to the agent later. Fan-out, so the pool's loop goes on while
 *  they are seated. Its arguments are prose, so its grammar is sampled first. */
export class CreateTasks extends Tool<{ tasks?: unknown }> {
  readonly name = 'create_task';
  readonly description = 'Start sub-agents, one for each task, who can use the sources you were told of. It returns at once: go on talking, and you will be told what each one found. It always starts new ones: to change work under way, update it.';
  readonly parameters: JsonSchema = {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'The task said in full: whoever takes it has not heard the last thing that was said.' },
            source: { type: 'string', description: 'Which of the sources you were told of the task is for.' },
          },
          required: ['task', 'source'],
        },
      },
    },
    required: ['tasks'],
  };
  readonly fanout = true;
  readonly grammarOrder = 'sampleFirst' as const;
  *execute(args: { tasks?: unknown }): Operation<unknown> {
    const tasks = yield* Tasks.get();
    if (!tasks) return NO_CALL;
    const asked = (Array.isArray(args.tasks) ? args.tasks : []).map((item) => {
      const { task, source } = (typeof item === 'object' && item !== null ? item : { task: item }) as { task?: unknown; source?: unknown };
      return { task: String(task ?? '').trim(), source: typeof source === 'string' ? source : undefined };
    }).filter(({ task }) => task !== '');
    if (asked.length === 0) return { error: 'Say what the task is.' };
    const caller = yield* CallingAgent.get();
    const refused: { task: string; why: string }[] = [];
    for (const { task, source } of asked) {
      const why = yield* tasks.start(task, source, caller);
      if (why !== null) refused.push({ task, why });
    }
    return refused.length === 0 ? { started: asked.length } : { started: asked.length - refused.length, notStarted: refused };
  }
}

/** Ask after work: how each sub-agent is getting on, from the call's own record. Nothing is asked of a sub-agent. */
export class ReadTasks extends Tool<{ tasks?: unknown }> {
  readonly name = 'read_tasks';
  readonly description = 'How sub-agents are getting on: for each, its task, how long it has been at work, each search and page so far, and what it found if it is done. Call it when you are asked how something is going. It starts nothing and stops nothing.';
  readonly parameters: JsonSchema = {
    type: 'object',
    properties: { tasks: { type: 'array', items: { type: 'integer' }, description: 'The numbers of the sub-agents to ask about. Leave it out to hear of all of them.' } },
  };
  *execute(args: { tasks?: unknown }): Operation<unknown> {
    const tasks = yield* Tasks.get();
    return tasks ? tasks.progress(numbersIn(args.tasks)) : NO_CALL;
  }
}

/** Change work under way: each sub-agent named reads its change at its next step. Its arguments are prose, so its
 *  grammar is sampled first. */
export class UpdateTasks extends Tool<{ tasks?: unknown }> {
  readonly name = 'update_task';
  readonly description = 'Change what sub-agents at work are doing, by their numbers: each reads its change at its next step and carries on with its task changed.';
  readonly parameters: JsonSchema = {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            n: { type: 'integer', description: 'The number of the sub-agent, as you were told it.' },
            change: { type: 'string', description: 'What to change or add, said in full.' },
          },
          required: ['n', 'change'],
        },
      },
    },
    required: ['tasks'],
  };
  readonly grammarOrder = 'sampleFirst' as const;
  *execute(args: { tasks?: unknown }): Operation<unknown> {
    const tasks = yield* Tasks.get();
    if (!tasks) return NO_CALL;
    const updated: number[] = [];
    const notUpdated: { n: unknown; why: string }[] = [];
    for (const item of Array.isArray(args.tasks) ? args.tasks : []) {
      const { n, change } = (item ?? {}) as { n?: unknown; change?: unknown };
      const number = numberOf(n), said = typeof change === 'string' ? change.trim() : '';
      if (number === undefined || !said) {
        notUpdated.push({ n, why: 'Say its number and the change.' });
        continue;
      }
      const why = yield* tasks.change(number, said);
      if (why === null) updated.push(number);
      else notUpdated.push({ n, why });
    }
    return notUpdated.length === 0 ? { updated } : { updated, notUpdated };
  }
}

/** End work: each sub-agent named stops. With `keep` it hands in what it has found so far, which is told as any
 *  finding is; without, what it had done is dropped and nothing is said of it. Fan-out, so the pool's loop goes on
 *  while each ends. */
export class DeleteTasks extends Tool<{ tasks?: unknown; keep?: unknown }> {
  readonly name = 'delete_task';
  readonly description = 'End sub-agents\' work, by their numbers. With keep true, each hands in what it has found so far and you are told it; otherwise what it had done is dropped.';
  readonly parameters: JsonSchema = {
    type: 'object',
    properties: {
      tasks: { type: 'array', items: { type: 'integer' }, description: 'The numbers of the sub-agents, as you were told them.' },
      keep: { type: 'boolean', description: 'Hear what each has found so far.' },
    },
    required: ['tasks'],
  };
  readonly fanout = true;
  *execute(args: { tasks?: unknown; keep?: unknown }): Operation<unknown> {
    const tasks = yield* Tasks.get();
    if (!tasks) return NO_CALL;
    const keep = args.keep === true;
    const ended: number[] = [];
    for (const n of numbersIn(args.tasks)) if (yield* tasks.end(n, keep)) ended.push(n);
    return keep ? { handingIn: ended } : { deleted: ended };
  }
}
