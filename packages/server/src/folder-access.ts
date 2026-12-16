import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * macOS keeps Desktop, Documents, Downloads, iCloud Drive and external or network drives behind Files and Folders
 * permission. Without it, a read either fails with "operation not permitted" or waits on a permission prompt that
 * may never come to the front, and ffprobe then times out after 30 seconds with an unhelpful message. This check
 * opens the file first and answers within a couple of seconds with what happened and the one fix.
 */

export const ACCESS_TIMEOUT_MS = 1500;

export class FolderAccessError extends Error {
  readonly code = "FOLDER_ACCESS";
  constructor(message: string, readonly folder: string | null, readonly file: string) {
    super(message);
  }
}

/** The protected macOS folder a path sits in ("Desktop", "an external drive" and so on), or null. */
export function protectedFolder(file: string, home = os.homedir(), platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "darwin") return null;
  const abs = path.resolve(file);
  const under = (dir: string) => abs === dir || abs.startsWith(dir + path.sep);
  for (const name of ["Desktop", "Documents", "Downloads"]) if (under(path.join(home, name))) return name;
  if (under(path.join(home, "Library", "Mobile Documents"))) return "iCloud Drive";
  if (under("/Volumes")) return "an external or network drive";
  return null;
}

function settingName(folder: string): string {
  if (folder === "iCloud Drive") return "iCloud Drive";
  if (folder.startsWith("an external")) return "Removable Volumes or Network Volumes";
  return `${folder} Folder`;
}

/** Plain message for a file macOS did not let Vibe Edit read. */
export function accessMessage(file: string, folder: string | null, waited: boolean): string {
  if (!folder) {
    return `Vibe Edit cannot read ${file}: permission denied. Check the file's permissions, or copy it to a folder you own and try again.`;
  }
  const where = folder.startsWith("an ") ? folder : `your ${folder} folder`;
  const fix = `Open System Settings > Privacy & Security > Files and Folders, turn on ${settingName(folder)} for the app that runs Vibe Edit `
    + "(Vibe Edit, your terminal or your AI app), then try again. Or move the file to your Movies folder.";
  return waited
    ? `macOS is asking whether Vibe Edit may open files in ${where}, and the prompt may be behind other windows. Click Allow, or: ${fix}`
    : `Vibe Edit cannot read ${file} because macOS has not given it access to ${where}. ${fix}`;
}

type Opener = (file: string) => Promise<void>;

/** Open the file and read one byte. */
const openAndRead: Opener = async (file) => {
  const fh = await fs.open(file, "r");
  try {
    await fh.read(Buffer.alloc(1), 0, 1, 0);
  } finally {
    await fh.close();
  }
};

/**
 * Throw FolderAccessError when macOS privacy settings block the file, within `timeoutMs`. Other errors (a missing
 * file, a folder) are left for the caller's normal handling.
 */
export async function assertReadable(file: string, opts: { timeoutMs?: number; home?: string; platform?: NodeJS.Platform; open?: Opener } = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const folder = protectedFolder(file, opts.home, platform);
  const open = opts.open ?? openAndRead;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), opts.timeoutMs ?? ACCESS_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const opened = open(file).then(() => "ok" as const);
    // A read that finishes after the timeout must not surface later as an unhandled rejection.
    opened.catch(() => undefined);
    const res = await Promise.race([opened, timeout]);
    // Only a protected folder can hang on a permission prompt; elsewhere a slow disk is just slow.
    if (res === "timeout" && folder) throw new FolderAccessError(accessMessage(file, folder, true), folder, file);
  } catch (err) {
    if (err instanceof FolderAccessError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") throw new FolderAccessError(accessMessage(file, folder, false), folder, file);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
