/**
 * A page's live stream with its harness: asked about once, opened when it is first used, shared by everything
 * live on the page, and closed when the last of them leaves.
 */
import { describe, expect, it } from 'vitest';
import type { LiveCapabilities, LiveStreamCommand, LiveStreamEvent } from '@lloyal-labs/binding';
import { asAttachment } from '@lloyal-labs/media';
import { carries, liveStream } from '../src/live-stream';
import { liveHarness } from './live-harness';

const OFFERS: LiveCapabilities = { enabled: true, retain: false, speech: { model: 'Speech', sampleRate: 24_000, voice: false } };
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const harness = (opts: Partial<Parameters<typeof liveHarness>[0]> = {}) => liveHarness({ answer: OFFERS, ...opts });

const speak = (text: string): LiveStreamCommand => ({ type: 'speak', requestId: `r-${text}`, text });

describe('a live stream a view holds', () => {
  it('has its address while it is open, and is a stream of its own each time one is made', async () => {
    const { bridge, streams } = harness();
    const [one, two] = [liveStream(bridge), liveStream(bridge)];
    const leave = [one.use({}), two.use({})];
    expect(one.address()).toBeUndefined();
    one.send(speak('one'));
    two.send(speak('two'));
    await turn();
    expect([one.address(), two.address()]).toEqual(['live://s1', 'live://s2']);
    expect(streams.map((stream) => stream.said.length)).toEqual([1, 1]);
    leave.forEach((left) => left());
    expect(one.address()).toBeUndefined();
  });

  it('asks for the stream to be kept only when it was made to be, and says why when the harness refuses', async () => {
    const plain = harness();
    const unkept = liveStream(plain.bridge);
    unkept.use({});
    unkept.send(speak('one'));
    expect(plain.sent.find((c) => c.type === 'live:open')).not.toHaveProperty('retain');

    const refusing = harness({ refuses: 'This app does not keep live streams.' });
    const kept = liveStream(refusing.bridge, { retain: true });
    const ends: (string | undefined)[] = [];
    kept.use({ ended: (why) => ends.push(why) });
    kept.send(speak('one'));
    await turn();
    expect(refusing.sent.find((c) => c.type === 'live:open')).toMatchObject({ retain: true });
    expect(ends).toEqual(['This app does not keep live streams.']);
  });

  it('can be carried where the harness offers one and the placement\'s bridge can hand over its channel', () => {
    expect(carries(null, harness().bridge)).toBeUndefined();
    expect(carries(OFFERS, harness().bridge)).toBe(true);
    expect(carries({ enabled: false }, harness().bridge)).toBe(false);
    expect(carries(OFFERS, harness({ carries: false }).bridge)).toBe(false);
  });

  it('opens when it is first used, once, and sends what was asked meanwhile in the order asked', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveStream(bridge);
    const leave = live.use({});
    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(0);

    live.send(speak('one'));
    live.send(speak('two'));
    await turn();
    live.send(speak('three'));

    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(1);
    expect(streams).toHaveLength(1);
    expect(streams[0]!.said.map((c) => (c as { text: string }).text)).toEqual(['one', 'two', 'three']);
    leave();
  });

  it('delivers what the engine sends on it to everyone listening', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    const leave = live.use({});
    const heard: LiveStreamEvent[] = [];
    const off = live.use({ cancelled: (event) => heard.push(event) });
    live.send(speak('one'));
    await turn();

    streams[0]!.say({ type: 'cancelled', requestId: 'r-one' });
    off();
    streams[0]!.say({ type: 'cancelled', requestId: 'r-two' });

    expect(heard).toEqual([{ type: 'cancelled', requestId: 'r-one' }]);
    leave();
  });

  it('sends a track of the page\'s own: announced before its first piece, each piece placed after the last', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const user = { track: 'user', participant: 'user', sampleRate: 16_000 };
    live.sound(user, new Float32Array(1600));
    live.sound(user, new Float32Array(800));
    await turn();
    expect(streams[0]!.said.map((said) => (said.type === 'audio' ? `audio ${said.startSample}+${said.pcm.length}` : said))).toEqual([
      { type: 'track', ...user },
      'audio 0+1600',
      'audio 1600+800',
    ]);
  });

  it('starts a track of the page\'s again from its first sample on the next stream', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const user = { track: 'user', participant: 'user', sampleRate: 16_000 };
    live.sound(user, new Float32Array(1600));
    await turn();
    streams[0]!.end();
    live.sound(user, new Float32Array(1600));
    await turn();
    expect(streams[1]!.said.map((said) => (said.type === 'audio' ? `audio ${said.startSample}+${said.pcm.length}` : said.type))).toEqual(['track', 'audio 0+1600']);
  });

  it('says when the stream ends under the page, and opens another the next time it is used', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveStream(bridge);
    const leave = live.use({});
    const ends: (string | undefined)[] = [];
    live.use({ ended: (why) => ends.push(why) });
    live.send(speak('one'));
    await turn();

    streams[0]!.end();
    live.send(speak('two'));
    await turn();

    expect(ends).toEqual([undefined]);
    expect(sent.filter((c) => c.type === 'live:open')).toHaveLength(2);
    expect(streams[1]!.said.map((c) => (c as { text: string }).text)).toEqual(['two']);
    leave();
  });

  it('says why the engine closed it, in the engine\'s words, and tells nobody of that last word as a message', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    const ends: (string | undefined)[] = [];
    const heard: string[] = [];
    live.use({ ended: (why) => ends.push(why), closed: () => heard.push('closed') } as Parameters<typeof live.use>[0]);
    live.send(speak('one'));
    await turn();
    streams[0]!.say({ type: 'closed', message: 'The call was ended.' });
    streams[0]!.end();
    expect(ends).toEqual(['The call was ended.']);
    expect(heard).toEqual([]);
  });

  it('announces a video track before its frames, sends the frames, and ends it cleanly', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 })!;
    const detail = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 20 })!;
    const camera = { track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video' as const, source: 'camera' as const };
    live.frames(camera, { roots: [root], times: [0], detail, changedPixels: 73 });
    live.frames(camera, { roots: [root, root], times: [1000, 2000], detail });
    await turn();
    expect(streams[0]!.said).toEqual([
      { type: 'track', ...camera },
      { type: 'frames', track: 'camera', roots: [root], times: [0], detail, changedPixels: 73 },
      { type: 'frames', track: 'camera', roots: [root, root], times: [1000, 2000], detail },
    ]);
    expect(live.track('camera')).toEqual({ type: 'track', ...camera });
    expect(live.end('camera')).toBe(true);
    expect(live.end('camera')).toBe(false);
    await turn();
    expect(streams[0]!.said.at(-1)).toEqual({ type: 'end', track: 'camera' });
  });

  it('announces a video track early, so its clock starts with capture, and announces once', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 })!;
    const detail = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 20 })!;
    const screen = { track: 'screen', participant: 'user', sampleRate: 1000, kind: 'video' as const, source: 'screen' as const };
    live.announce(screen);
    live.frames(screen, { roots: [root], times: [0], detail });
    await turn();
    expect(streams[0]!.said.map((said) => said.type)).toEqual(['track', 'frames']);
    expect(streams[0]!.said[0]).toEqual({ type: 'track', ...screen });
  });

  it('keeps audio and video apart on tracks of the page\'s own', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 })!;
    const detail = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 20 })!;
    const camera = { track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video' as const, source: 'camera' as const };
    live.frames(camera, { roots: [root], times: [0], detail });
    live.sound({ ...camera }, new Float32Array(4));
    live.write({ ...camera }, 'not audio');
    live.sound({ track: 'user', participant: 'user', sampleRate: 16_000 }, new Float32Array(4));
    live.frames({ track: 'user', participant: 'user', kind: 'video', source: 'screen' }, { roots: [root], times: [0], detail });
    await turn();
    expect(streams[0]!.said.map((said) => said.type)).toEqual(['track', 'frames', 'track', 'audio']);
  });

  it('clears its video tracks when the stream ends', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const root = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'a'.repeat(64)}`, size: 10 })!;
    const detail = asAttachment({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${'b'.repeat(64)}`, size: 20 })!;
    const camera = { track: 'camera', participant: 'user', sampleRate: 1000, kind: 'video' as const, source: 'camera' as const };
    live.announce(camera);
    await turn();
    streams[0]!.end();
    expect(live.track('camera')).toBeUndefined();
    live.frames(camera, { roots: [root], times: [0], detail });
    await turn();
    expect(streams).toHaveLength(2);
    expect(streams[1]!.said.map((said) => said.type)).toEqual(['track', 'frames']);
  });

  it('ends a track of the page\'s own on the stream, and only one it has sent there', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    const user = { track: 'user', participant: 'user', sampleRate: 16_000 };
    expect(live.end('user')).toBe(false);
    live.sound(user, new Float32Array(1600));
    expect(live.end('user')).toBe(true);
    await turn();
    expect(streams[0]!.said.map((said) => said.type)).toEqual(['track', 'audio', 'end']);
  });

  it('knows each track on it, the page\'s own and the engine\'s, and none once it has ended', async () => {
    const { bridge, streams } = harness();
    const live = liveStream(bridge);
    live.use({});
    live.sound({ track: 'mic', participant: 'user', sampleRate: 16_000 }, new Float32Array(1600));
    await turn();
    streams[0]!.say({ type: 'track', track: 'voice', participant: 'agent', sampleRate: 24_000 });
    expect(live.track('mic')).toEqual({ type: 'track', track: 'mic', participant: 'user', sampleRate: 16_000 });
    expect(live.track('voice')).toEqual({ type: 'track', track: 'voice', participant: 'agent', sampleRate: 24_000 });
    expect(live.track('nobody')).toBeUndefined();
    streams[0]!.end();
    expect(live.track('mic')).toBeUndefined();
    expect(live.track('voice')).toBeUndefined();
  });

  it('says why when the harness refuses the stream, and drops what was waiting for it', async () => {
    const { bridge, streams } = harness({ refuses: 'Nothing live is available here.' });
    const live = liveStream(bridge);
    const leave = live.use({});
    const ends: (string | undefined)[] = [];
    live.use({ ended: (why) => ends.push(why) });

    live.send(speak('one'));
    await turn();

    expect(ends).toEqual(['Nothing live is available here.']);
    expect(streams).toHaveLength(0);
    leave();
  });

  it('closes the stream when the last user leaves, and not before', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveStream(bridge);
    const first = live.use({});
    const second = live.use({});
    live.send(speak('one'));
    await turn();

    first();
    expect(streams[0]!.closed).toBe(false);
    second();

    expect(streams[0]!.closed).toBe(true);
    expect(sent.at(-1)).toEqual({ type: 'live:close', stream: 'live://s1' });
  });

  it('closes a stream that finishes opening after the last user has left', async () => {
    const { bridge, sent, streams } = harness();
    const live = liveStream(bridge);
    const leave = live.use({});
    live.send(speak('one'));

    leave();
    await turn();

    expect(streams[0]!.closed).toBe(true);
    expect(streams[0]!.said).toEqual([]);
    expect(sent.at(-1)).toEqual({ type: 'live:close', stream: 'live://s1' });
  });

  it('closes a stream it stopped waiting for when that stream\'s channel arrives, and leaves the one opened after it alone', async () => {
    const { bridge, sent, streams, channels } = harness({ handsOver: 'when told' });
    const live = liveStream(bridge);
    const first = live.use({});
    live.send(speak('one'));
    await turn();
    // The last user leaves while the stream opens, and another comes and opens one of its own.
    first();
    const ends: (string | undefined)[] = [];
    const second = live.use({ ended: (why) => ends.push(why) });
    live.send(speak('two'));
    await turn();
    // The first stream's channel arrives after all, then the second's.
    channels.handOver('live://s1');
    await turn();
    channels.handOver('live://s2');
    await turn();
    expect(streams.map(({ address, closed }) => [address, closed])).toEqual([['live://s1', true], ['live://s2', false]]);
    expect(streams[0]!.said).toEqual([]);
    expect(streams[1]!.said.map((c) => (c as { text: string }).text)).toEqual(['two']);
    expect(sent).toContainEqual({ type: 'live:close', stream: 'live://s1' });
    expect(live.address()).toBe('live://s2');
    expect(ends).toEqual([]);
    second();
  });

  it('says nothing to the users of a stream of what became of one it had stopped waiting for', async () => {
    const { bridge, sent, streams, channels } = harness({ handsOver: 'when told' });
    const live = liveStream(bridge);
    const first = live.use({});
    live.send(speak('one'));
    await turn();
    first();
    const ends: (string | undefined)[] = [];
    const second = live.use({ ended: (why) => ends.push(why) });
    live.send(speak('two'));
    await turn();
    // The first stream's channel cannot be had: that is nobody's business now, and the engine is told to close it.
    channels.refuse('live://s1', 'There is no channel for it.');
    await turn();
    expect(ends).toEqual([]);
    expect(sent).toContainEqual({ type: 'live:close', stream: 'live://s1' });
    channels.handOver('live://s2');
    await turn();
    expect(streams.map(({ address }) => address)).toEqual(['live://s2']);
    expect(streams[0]!.said.map((c) => (c as { text: string }).text)).toEqual(['two']);
    second();
  });

  it('closes on the engine a stream whose channel cannot be had, and says why to its users', async () => {
    const { bridge, sent, channels } = harness({ handsOver: 'when told' });
    const live = liveStream(bridge);
    const ends: (string | undefined)[] = [];
    const leave = live.use({ ended: (why) => ends.push(why) });
    live.send(speak('one'));
    await turn();
    channels.refuse('live://s1', 'There is no channel for it.');
    await turn();
    expect(ends).toEqual(['There is no channel for it.']);
    expect(sent).toContainEqual({ type: 'live:close', stream: 'live://s1' });
    leave();
  });

  it('sends nothing for nobody: a command with no user on the page opens no stream', async () => {
    const { bridge, sent } = harness();
    liveStream(bridge).send(speak('one'));
    await turn();
    expect(sent).toEqual([]);
  });
});
