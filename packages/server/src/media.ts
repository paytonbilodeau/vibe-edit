import { mediaTool } from "./toolchain.js";
import { spawn } from "node:child_process";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { assertReadable } from "./folder-access.js";

const MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mxf": "application/mxf",
  ".mts": "video/mp2t",
  ".m2ts": "video/mp2t",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".ogv": "video/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".srt": "application/x-subrip",
  ".vtt": "text/vtt; charset=utf-8",
  ".fcpxml": "application/xml",
  ".xml": "application/xml",
  ".otio": "application/json",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

export function mimeOf(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

/** Resolve `rel` inside `root`, refusing anything that escapes it or contains invalid encoding. */
export function safeJoin(root: string, rel: string): string | null {
  if (rel.includes("\0")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const target = path.resolve(root, "." + path.sep + decoded.replace(/^[/\\]+/, ""));
  const base = path.resolve(root);
  return target === base || target.startsWith(base + path.sep) ? target : null;
}

/**
 * Lexical `safeJoin` plus symlink-escape defense: verifies the canonical realpath of any
 * existing target stays inside the canonical realpath of `root`.
 */
export async function safeJoinReal(root: string, rel: string): Promise<string | null> {
  const lexical = safeJoin(root, rel);
  if (!lexical) return null;
  let realRoot: string;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    realRoot = path.resolve(root);
  }
  try {
    const realTarget = await fs.realpath(lexical);
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep) ? realTarget : null;
  } catch {
    // File does not exist yet (or broken symlink): lexical check already succeeded, let caller 404.
    return lexical;
  }
}

/** Serve a file with byte-range support (206 Partial Content) for instant scrubbing. */
export async function serveFile(filePath: string, rangeHeader?: string | null, extraHeaders: Record<string, string> = {}, request?: Headers): Promise<Response> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return new Response("Not found", { status: 404 });
  }
  if (!stat.isFile()) return new Response("Not found", { status: 404 });
  const size = stat.size;
  // The file opens on the first read of the body and closes when the reader stops. A response whose
  // body is never read, such as the answer to a HEAD request, opens nothing and leaves no handle.
  const lazyBody = (range?: { start: number; end: number }): ReadableStream<Uint8Array> => {
    let stream: ReturnType<typeof createReadStream> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (!reader) {
            stream = createReadStream(filePath, range);
            reader = (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>).getReader();
          }
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel(reason) {
          await reader?.cancel(reason).catch(() => undefined);
          stream?.destroy();
        },
      },
      // No read-ahead: nothing is pulled until someone reads.
      { highWaterMark: 0 },
    );
  };
  const headers: Record<string, string> = {
    "Content-Type": mimeOf(filePath),
    "Accept-Ranges": "bytes",
    "Last-Modified": stat.mtime.toUTCString(),
    ...extraHeaders,
  };
  if (request) {
    const tag = headers.ETag ?? `W/"${stat.ino}-${size}-${stat.mtimeMs}"`;
    headers.ETag = tag;
    headers["Cache-Control"] ??= "private, no-cache";
    const matches = request.get("if-none-match")?.split(",").map((s) => s.trim().replace(/^W\//, ""));
    if (matches?.some((s) => s === "*" || s === tag.replace(/^W\//, ""))) {
      return new Response(null, { status: 304, headers });
    }
    const validator = request.get("if-range");
    if (validator && validator !== headers["Last-Modified"] && (tag.startsWith("W/") || validator !== tag)) {
      rangeHeader = null;
    }
  }
  const m = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
  if (rangeHeader && !m) {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  if (m) {
    let start: number;
    let end: number;
    if (m[1] === "") {
      const suffix = Number(m[2]);
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(m[1]);
      end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
    }
    return new Response(lazyBody({ start, end }), {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) },
    });
  }
  return new Response(lazyBody(), { status: 200, headers: { ...headers, "Content-Length": String(size) } });
}

export interface MediaInfo {
  durationSec: number;
  fps: number;
  width: number;
  height: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

function run(cmd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, timeoutMs);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (out += d));
    child.stderr.on("data", (d: string) => (err = (err + d).slice(-4000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
      else if (code === 0) resolve(out);
      else reject(new Error(`${cmd} exited ${code}: ${err.slice(-400)}`));
    });
  });
}

function rate(v?: string): number {
  if (!v || v === "0/0") return 0;
  const [a, b] = v.split("/").map(Number);
  return b ? a / b : a;
}

/** Keep the Studio clock consistent with engine.common.timeline_rate. */
export function timelineRate(nominal: string, average: string): number {
  const r = rate(nominal), a = rate(average);
  if (r > 0 && (!(a > 0) || Math.abs(r - a) <= r * 0.0001)) return r;
  return a > 0 ? a : 30;
}

export async function probeMedia(file: string): Promise<MediaInfo> {
  // A file macOS keeps behind Files and Folders permission fails here in under 2 s with the fix, not in a probe timeout.
  await assertReadable(file);
  const out = await run(mediaTool("ffprobe"), [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file,
  ]);
  const data = JSON.parse(out) as { format?: { duration?: string }; streams?: Array<{
    codec_type: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string;
    side_data_list?: { rotation?: number }[]; tags?: { rotate?: string };
  }> };
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  // FFmpeg autorotates on decode. Prefer the display matrix over legacy container tags.
  const rotation = v?.side_data_list?.find((s) => s.rotation !== undefined)?.rotation ?? Number(v?.tags?.rotate);
  const swap = Math.abs(rotation % 180) === 90;
  return {
    durationSec: Number(data.format?.duration ?? 0),
    fps: v ? timelineRate(String(v.r_frame_rate), String(v.avg_frame_rate)) : 0,
    width: (swap ? v?.height : v?.width) ?? 0,
    height: (swap ? v?.width : v?.height) ?? 0,
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
  };
}

export interface Waveform {
  peaks: number[];
  durationSec: number;
  sampleRate: number;
}

/** Normalized peak envelope (default 1000 buckets) decoded at 8 kHz mono. */
export async function extractWaveform(file: string, buckets = 1000): Promise<Waveform> {
  const info = await probeMedia(file);
  const sampleRate = 8000;
  const total = Math.max(1, Math.ceil(info.durationSec * sampleRate));
  const perBucket = total / buckets;
  const peaks = new Array<number>(buckets).fill(0);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(mediaTool("ffmpeg"), [
      "-hide_banner", "-nostdin", "-i", file, "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "-",
    ]);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    }, 120_000);
    timer.unref();
    let index = 0;
    let carry: Buffer | null = null;
    child.stdout.on("data", (chunk: Buffer) => {
      const data: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = data.length - (data.length % 2);
      for (let i = 0; i < usable; i += 2) {
        const b = Math.min(buckets - 1, Math.floor(index / perBucket));
        const v = Math.abs(data.readInt16LE(i)) / 32768;
        if (v > peaks[b]) peaks[b] = v;
        index++;
      }
      carry = usable < data.length ? data.subarray(usable) : null;
    });
    child.stderr.resume();
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error("ffmpeg waveform timed out"));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg waveform exited ${code}`));
    });
  });
  const max = peaks.reduce((a, b) => Math.max(a, b), 1e-6);
  return { peaks: peaks.map((p) => Math.round((p / max) * 1000) / 1000), durationSec: info.durationSec, sampleRate };
}

/** Pool the cached envelope by maximum so a single transient survives a zoom out. */
export function waveformWindow(wave: Waveform, from: number, to: number, points: number) {
  const scale = wave.peaks.length / wave.durationSec;
  const step = (to - from) / points;
  const peaks = Array.from({ length: points }, (_, i) => {
    const first = Math.floor((from + i * step) * scale);
    const end = Math.min(wave.peaks.length, Math.ceil((from + (i + 1) * step) * scale));
    let peak = 0;
    for (let j = first; j < end; j++) peak = Math.max(peak, wave.peaks[j]);
    return peak;
  });
  return { ...wave, from, to, peaks };
}
