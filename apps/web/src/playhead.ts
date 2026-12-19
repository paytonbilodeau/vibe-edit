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
