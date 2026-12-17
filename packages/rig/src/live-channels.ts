/**
 * Where a session's live streams are handed their channels.
 *
 * A stream's channel reaches the engine through whatever carries its session: a desktop shell passes a port. Which
 * of those a session has is its boot's to know, so the boot says it here and a harness's live commands read it.
 * Each session has its own, because one process may serve several.
 *
 * Unset where a session's placement can carry no stream, and nothing live is offered there.
 *
 * @category Runtime
 */
import { createContext } from 'effection';
import type { LiveChannels } from '@lloyal-labs/binding/node';

export const LiveChannelsCtx = createContext<LiveChannels | undefined>('lloyal.liveChannels', undefined);
