/**
 * The turn a scripted model is writing on a branch.
 *
 * A test that scripts what the mock's "model" writes keeps, for each branch, the turn it is writing: what is
 * scripted, how many of its tokens have been written, whether anything else has been prefilled onto the branch
 * since, and whether the branch has the turn from the branch it was forked from. The mock carries it as it carries
 * the branch's contents, so a script follows the branch as a model's text follows its context: a fork starts with
 * its parent's turn when the parent holds it as its own, a fast-forward hands the child's to its parent as its own,
 * a commit is the turn's own writing, and a prefill is not.
 */
import { describe, it, expect } from 'vitest';
import { MockSessionContext } from '../src/testing';
import { Branch } from '../src/Branch';
import { MEDIA_MARKER } from '../src/deltas';

function rig() {
  const ctx = new MockSessionContext({ nCtx: 4096 });
  const branch = Branch.create(ctx as never, 0, {});
  return { ctx, branch };
}

describe('MockSessionContext: a scripted turn', () => {
  it('is begun on a branch with nothing written, and read back as it stands', () => {
    const { ctx, branch } = rig();
    expect(ctx.scriptedTurn(branch.handle)).toBeUndefined();
    ctx.beginScriptedTurn(branch.handle, 'the greeting');
    expect(ctx.scriptedTurn(branch.handle)).toEqual({ script: 'the greeting', written: 0, prefilled: false, inherited: false });
  });

  it('counts the tokens committed on its branch, and a commit is the turn\'s own: it clears what was prefilled since', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    await branch.commit(1);
    await branch.prefill([7, 7]);
    expect(ctx.scriptedTurn(branch.handle)).toMatchObject({ written: 1, prefilled: true });
    await branch.commit(2);
    expect(ctx.scriptedTurn(branch.handle)).toMatchObject({ written: 2, prefilled: false });
  });

  it('is not moved by a commit that failed: nothing was written', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    await branch.prefill([7]);
    ctx.mockCommitError = () => ({ message: 'no room', rc: 1 });
    await expect(branch.commit(1)).rejects.toThrow('no room');
    expect(ctx.scriptedTurn(branch.handle)).toMatchObject({ written: 0, prefilled: true });
  });

  it('is marked prefilled by either rail, when something was written: tokens, or media', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    await ctx._storePrefill([branch.handle], [[]]);
    expect(ctx.scriptedTurn(branch.handle)?.prefilled, 'nothing was written').toBe(false);
    await ctx._storePrefillMultimodal([branch.handle], [[]], [`look ${MEDIA_MARKER}`], [[new Uint8Array([1])]]);
    expect(ctx.scriptedTurn(branch.handle)?.prefilled, 'an image was written').toBe(true);
  });

  it('is copied to a fork as it stands, prefilled or not, marked as the parent\'s; the copy is its own', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    await branch.commit(1);
    await branch.prefill([7]);
    const fork = branch.forkSync();
    // What was prefilled onto the parent's line since the turn last wrote is on the fork's too.
    expect(ctx.scriptedTurn(fork.handle)).toEqual({ script: 'a turn', written: 1, prefilled: true, inherited: true });
    await fork.commit(2);
    expect(ctx.scriptedTurn(fork.handle), 'its own commit: it goes on with the turn').toMatchObject({ written: 2, inherited: false });
    expect(ctx.scriptedTurn(branch.handle), 'the parent is as it was').toEqual({ script: 'a turn', written: 1, prefilled: true, inherited: false });
  });

  it('is handed to the parent by a fast-forward, as the child holds it', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    const fork = branch.forkSync();
    await fork.commit(1);
    await fork.commit(2);
    branch.fastForwardSync(fork);
    expect(ctx.scriptedTurn(branch.handle)).toEqual({ script: 'a turn', written: 2, prefilled: false, inherited: false });
    const next = branch.forkSync();
    expect(ctx.scriptedTurn(next.handle), 'the fork made after it goes on with it').toMatchObject({ written: 2, inherited: true });
  });

  it('a fork of a branch that has only inherited its turn hands none on: a turn goes on along one line, not two', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    await branch.commit(1);
    const child = branch.forkSync();
    await child.prefill([7]);
    expect(ctx.scriptedTurn(child.forkSync().handle)).toBeUndefined();
  });

  it('is the parent\'s own once a fast-forward hands it over, whether or not the child wrote to it', async () => {
    const { ctx, branch } = rig();
    ctx.beginScriptedTurn(branch.handle, 'a turn');
    const fork = branch.forkSync();
    branch.fastForwardSync(fork);
    expect(ctx.scriptedTurn(branch.handle)).toMatchObject({ written: 0, inherited: false });
    expect(ctx.scriptedTurn(branch.forkSync().handle), 'so the next fork goes on with it').toMatchObject({ inherited: true });
  });

  it('a branch with no turn hands none on', () => {
    const { ctx, branch } = rig();
    expect(ctx.scriptedTurn(branch.forkSync().handle)).toBeUndefined();
  });
});
