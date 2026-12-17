/**
 * The trace events rig writes itself, declared into the one trace vocabulary agents owns.
 *
 * @category Rig
 */
export {};

declare module '@lloyal-labs/lloyal-agents' {
  interface TraceVocabulary {
    /** A trace file's first event: when the clock its events count from began, in wall-clock milliseconds, and the
     *  process writing it. An event's wall-clock time is `timeOrigin + ts`. */
    'trace:clock': { timeOrigin: number; pid: number };
  }
}
