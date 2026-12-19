/** Review reads source seconds for cuts and words, and rendered seconds for version notes. */
export function createPlayhead() {
  const listeners = new Set<() => void>();
  const head = {
    source: 0,
    record: 0,
    playing: false,
    update(source: number, record: number, playing: boolean) {
      if (head.source === source && head.record === record && head.playing === playing) return;
      Object.assign(head, { source, record, playing });
      listeners.forEach(fn => fn());
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      fn();
      return () => { listeners.delete(fn); };
    },
  };
  return head;
}
export type Playhead = ReturnType<typeof createPlayhead>;

/** Playback moves the time forward a little at a time. A larger step, or any step back, is a seek. */
const SEEK_STEP_SEC = 1.5;

/**
 * A slider value that changes on every frame floods a screen reader.
 * Report the time while paused, and after a seek while playing.
 */
export function reportsTime(previous: number | undefined, source: number, playing: boolean): boolean {
  return !playing || previous === undefined || source < previous || source - previous > SEEK_STEP_SEC;
}
