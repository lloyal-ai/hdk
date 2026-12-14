import { describe, it, expect } from 'vitest';
import { run } from 'effection';
import type { Operation } from 'effection';
import { CallingAgent } from '@lloyal-labs/lloyal-agents';
import type { Agent } from '@lloyal-labs/lloyal-agents';
import { CreateTasks, DeleteTasks, ReadTasks, Tasks, UpdateTasks } from '../src/index';

/** A call's tasks, as a test keeps them: every ask the tools made, and what each answers. */
function desk(answers: { start?: string | null; change?: string | null; end?: boolean } = {}) {
  const asked: unknown[][] = [];
  const tasks: Tasks = {
    *start(task, source, caller) { asked.push(['start', task, source, caller?.id]); return answers.start ?? null; },
    progress(numbers) { asked.push(['progress', [...numbers]]); return { subAgents: [] }; },
    *change(n, change) { asked.push(['change', n, change]); return answers.change ?? null; },
    *end(n, keep) { asked.push(['end', n, keep]); return answers.end ?? true; },
  };
  return { tasks, asked };
}

/** Run a tool's call with `tasks` in scope, as the harness provides them, called by `caller`. */
const call = (tool: { execute(args: never): Operation<unknown> }, args: unknown, tasks?: Tasks, caller?: Agent): Promise<unknown> =>
  run(function* () {
    if (tasks) yield* Tasks.set(tasks);
    if (caller) yield* CallingAgent.set(caller);
    return yield* tool.execute(args as never);
  });

describe('the conversation\'s tools ask the call\'s tasks', () => {
  it('create_task starts each task for the source it names, asked by the agent that called it', async () => {
    const { tasks, asked } = desk();
    const r = await call(new CreateTasks(), { tasks: [{ task: ' Find the hours ', source: 'web_research' }, 'Read the paper'] }, tasks, { id: 7 } as Agent);
    expect(r).toEqual({ started: 2 });
    expect(asked).toEqual([['start', 'Find the hours', 'web_research', 7], ['start', 'Read the paper', undefined, 7]]);
  });

  it('create_task says which tasks could not start and why, and asks for a task when given none', async () => {
    const { tasks } = desk({ start: 'There is no room.' });
    expect(await call(new CreateTasks(), { tasks: [{ task: 'A', source: 'x' }] }, tasks)).toEqual({ started: 0, notStarted: [{ task: 'A', why: 'There is no room.' }] });
    expect(await call(new CreateTasks(), { tasks: [] }, tasks)).toEqual({ error: 'Say what the task is.' });
  });

  it('read_tasks, update_task and delete_task ask about, change and end tasks by their numbers', async () => {
    const { tasks, asked } = desk();
    await call(new ReadTasks(), { tasks: [2, '3', 'x'] }, tasks);
    expect(await call(new UpdateTasks(), { tasks: [{ n: 2, change: ' use the maker\'s page ' }, { n: 'x' }] }, tasks))
      .toEqual({ updated: [2], notUpdated: [{ n: 'x', why: 'Say its number and the change.' }] });
    expect(await call(new DeleteTasks(), { tasks: [2], keep: true }, tasks)).toEqual({ handingIn: [2] });
    expect(asked).toEqual([['progress', [2, 3]], ['change', 2, 'use the maker\'s page'], ['end', 2, true]]);
  });

  it('takes as a task\'s number only a whole number, or one written as a string, and nothing else Number would turn into one', async () => {
    const { tasks, asked } = desk();
    const unnumbered = [true, null, '', '0x10', '1e1', 1.5];
    await call(new ReadTasks(), { tasks: [...unnumbered, 2, '3'] }, tasks);
    expect(await call(new UpdateTasks(), { tasks: unnumbered.map((n) => ({ n, change: 'use the maker\'s page' })) }, tasks))
      .toEqual({ updated: [], notUpdated: unnumbered.map((n) => ({ n, why: 'Say its number and the change.' })) });
    expect(await call(new DeleteTasks(), { tasks: unnumbered }, tasks)).toEqual({ deleted: [] });
    expect(asked).toEqual([['progress', [2, 3]]]);
  });

  it('starts and ends work beside the pool\'s loop, so a harness that waits on its pool to end a task holds up nothing', () => {
    expect([new CreateTasks(), new DeleteTasks()].map((tool) => [tool.name, tool.fanout])).toEqual([['create_task', true], ['delete_task', true]]);
  });

  it('answers with a sentence, never a throw, where no call\'s tasks are in scope', async () => {
    for (const tool of [new CreateTasks(), new ReadTasks(), new UpdateTasks(), new DeleteTasks()]) {
      expect(await call(tool, { tasks: [{ task: 'A', source: 'x' }] })).toEqual({ error: 'There is no call here to hand work to.' });
    }
  });
});
