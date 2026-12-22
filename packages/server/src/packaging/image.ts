import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { assertReadable } from "../folder-access.js";
import { mediaTool } from "../toolchain.js";
import { measurePixels, sampleSize } from "./pixels.js";

const maxBytes = 55 * 1024 * 1024;
const maxPixels = 48_000_000;

function imageType(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  throw new Error("Choose a local PNG, JPEG or WebP still.");
}

// Both tools see exactly the bytes we hash and keep. A filename, URL or playlist never reaches a demuxer.
function run(tool: "ffmpeg" | "ffprobe", args: string[], bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(mediaTool(tool), args, {
      timeout: 15_000, maxBuffer: 256 * 1024, encoding: "buffer", windowsHide: true,
    }, (err, stdout) => {
      if (!err) return resolve(stdout);
      if (err.code === "ENOENT") return reject(new Error("Install FFmpeg and ffprobe to inspect images."));
      reject(new Error("Cannot decode this still. Use a valid PNG, JPEG or WebP up to 48 megapixels."));
    });
    // A decoder can exit before consuming trailing metadata. Its exit status determines success.
    child.stdin!.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE" && err.code !== "ECONNRESET") reject(err);
    });
    child.stdin!.end(bytes);
  });
}

export async function inspectImage(file: string) {
  if (!path.isAbsolute(file) || /^(?:\\\\|\/\/)/.test(file) || !/\.(png|jpe?g|webp)$/i.test(file)) {
    throw new Error("Use an absolute path to a local PNG, JPEG or WebP still.");
  }
  if (!(await fs.stat(file)).isFile()) throw new Error("Choose a regular image file.");
  await assertReadable(file);
  const handle = await fs.open(file, "r");
  let bytes: Buffer;
  try {
    const { size } = await handle.stat();
    if (!size || size > maxBytes) throw new Error("Choose a nonempty image up to 55 MiB.");
    bytes = Buffer.alloc(size);
    const read = await handle.read(bytes, 0, size, 0);
    if (read.bytesRead !== size) throw new Error("The image changed while loading. Try again.");
  } finally {
    await handle.close();
  }
  const type = imageType(bytes);
  const input = ["-v", "error", "-f", type + "_pipe", "-protocol_whitelist", "pipe", "-max_pixels", String(maxPixels)];
  const probe = await run("ffprobe", [...input, "-read_intervals", "%+#1", "-show_entries",
    "stream=width,height:frame_side_data=rotation", "-of", "json", "pipe:0"], bytes);
  const { streams, frames } = JSON.parse(probe.toString());
  let { width, height } = streams[0] ?? {};
  if (!(width > 0 && height > 0 && width * height <= maxPixels)) throw new Error("Use a still up to 48 megapixels.");
  const rotation = frames?.[0]?.side_data_list?.find((d: { rotation?: number }) => d.rotation !== undefined)?.rotation;
  if (Math.abs(rotation % 180) === 90) [width, height] = [height, width];
  const [w, h] = sampleSize(width, height);
  const pixels = await run("ffmpeg", [...input, "-xerror", "-i", "pipe:0", "-vf", "scale=" + w + ":" + h + ":flags=neighbor",
    "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"], bytes);
  return {
    bytes, type, digest: createHash("sha256").update(bytes).digest("hex"),
    metrics: measurePixels(pixels, width, height, bytes.length),
  };
}
