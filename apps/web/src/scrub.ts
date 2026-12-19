export function frameStep(time: number, frames: number, fps: number, duration: number) {
  // Allow for rounded timestamps just below a frame boundary.
  const current = Math.floor(time * fps + Math.min(.1, fps / 1000));
  return Math.min(duration, Math.max(0, (current + Math.round(frames)) / fps));
}

type Media = Pick<HTMLVideoElement, "currentTime" | "requestVideoFrameCallback" | "cancelVideoFrameCallback">;

/** Bound the decoder queue to one seek in flight and one destination, even during a fast drag. */
export function createScrubber(media: Media, fps: number, schedule = requestAnimationFrame) {
  let queued: number | undefined, raf: number | undefined;
  let release: (() => void) | undefined;
  function pump() {
    if (queued === undefined || release || raf !== undefined) return;
    raf = schedule(() => {
      raf = undefined;
      const target = queued!;
      queued = undefined;
      if (media.currentTime === target) return;
      let token: number | undefined;
      const finish = () => {
        if (release !== finish) return;
        clearTimeout(timer);
        if (token !== undefined) media.cancelVideoFrameCallback(token);
        release = undefined;
        pump();
      };
      const timer = setTimeout(finish, 80);
      release = finish;
      const presented: VideoFrameRequestCallback = (_, info) => {
        if (release !== finish) return;
        if (Math.round(info.mediaTime * fps) === Math.floor(target * fps + 1e-6)) finish();
        else token = media.requestVideoFrameCallback(presented);
      };
      token = media.requestVideoFrameCallback?.(presented);
      media.currentTime = target;
    });
  }
  function cancel() {
    queued = undefined;
    if (raf !== undefined) cancelAnimationFrame(raf);
    raf = undefined;
    release?.();
  }
  return {
    seek(t: number) { queued = t; pump(); },
    pending: () => queued !== undefined,
    flush() {
      const last = queued;
      cancel();
      if (last !== undefined) media.currentTime = last;
    },
    cancel,
  };
}
