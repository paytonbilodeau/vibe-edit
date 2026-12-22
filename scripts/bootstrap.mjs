// Runs only after the platform installer verifies the entire archive.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import path from "node:path";

const [root, hash, release, ...args] = process.argv.slice(2);
const stage = fileURLToPath(new URL("../", import.meta.url));
const win = process.platform === "win32";
const load = file => JSON.parse(readFileSync(file, "utf8"));
const digest = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const valid = (exe, argv) => spawnSync(exe, argv, { timeout: 15_000, stdio: "ignore", windowsHide: true }).status === 0;
const run = (exe, argv) => execFileSync(exe, argv, { windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024 });
const platform = process.platform + "-" + process.arch;
const tools = load(path.join(stage, "scripts/prerequisites.json"))[platform];
const pkg = load(path.join(stage, "package.json"));
const manifest = load(path.join(stage, "manifest.json"));

function localDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("Choose a regular install directory, not a link: " + dir);
  return dir;
}

function matches(dir) {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return false;
  try {
    const base = realpathSync(dir);
    // Verify the file list too. An extra module or symlink can change what Node or Python loads.
    let count = 0;
    function check(folder, prefix) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name), name = prefix + entry.name;
        if (entry.isDirectory()) {
          if (!check(file, name + "/")) return false;
        } else if (!entry.isFile()) return false;
        else if (name === "manifest.json") {
          if (JSON.stringify(load(file)) !== JSON.stringify(manifest)) return false;
        } else if (entry.name !== ".DS_Store") {
          if (!Object.hasOwn(manifest, name) || digest(file) !== manifest[name]) return false;
          count++;
        }
      }
      return true;
    }
    return lstatSync(path.join(base, "manifest.json")).isFile() && check(base, "") && count === Object.keys(manifest).length;
  } catch { return false; }
}

function installTool(name) {
  const pin = tools?.[name];
  if (!pin) throw Error("Install " + name + " for " + platform + " and retry.");
  const folder = localDir(path.join(root, "tools"));
  const dest = path.join(folder, name + "-" + pin.sha256.slice(0, 16));
  const bin = win && name === "python" ? dest : path.join(dest, "bin");
  if (!existsSync(dest)) {
    console.error("Downloading a verified private copy of " + name + "...");
    const tmp = mkdtempSync(path.join(folder, ".download-"));
    try {
      const archive = path.join(tmp, "download");
      run(win ? "curl.exe" : "curl", ["-q", "--proto", "=https", "--proto-redir", "=https", "-fsSL",
        "--connect-timeout", "20", "--max-time", "900", "--retry", "2", "--output", archive, pin.url]);
      if (digest(archive) !== pin.sha256) throw Error(name + " download failed checksum verification. Retry the installer.");
      const extracted = localDir(path.join(tmp, "extracted"));
      run(win ? "tar.exe" : "tar", ["-xf", archive, "-C", extracted, "--strip-components", "1"]);
      renameSync(extracted, dest);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  if (!lstatSync(dest).isDirectory() || !lstatSync(bin).isDirectory()) throw Error("Invalid private runtime folder: " + dest);
  process.env.PATH = bin + path.delimiter + process.env.PATH;
}

function cliCall(cli, ...options) {
  const result = spawnSync(process.execPath, [cli, ...options, "--json"], {
    cwd: path.dirname(cli), encoding: "utf8", windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  let report;
  try { report = JSON.parse(result.stdout); } catch { throw Error("Could not verify " + options[0] + ". Check the message above and retry."); }
  if (result.status !== 0 && report.ok !== false) throw Error(report.message || "Setup interrupted, retry to resume.");
  return report;
}

function brief(result) {
  const s = result.sample;
  return { ok: result.ok, message: result.message, basicVerified: result.basicVerified, speechVerified: result.speechVerified,
    fix: result.ok ? undefined : (result.summary?.nextFix ?? result.nextFix), sample: s && { projectId: s.projectId, versionId: s.versionId, outputPath: s.outputPath,
      words: s.words, transcriber: s.transcriber, cuts: s.cuts, inputSec: s.inputSec, outputSec: s.outputSec },
    clients: Object.values(result.connect?.results ?? {}).map(({ client, ok, message }) => ({ client, ok, message })),
    skills: result.skills?.message };
}

async function main() {
  if (!root || !path.isAbsolute(root) || !/^[a-f0-9]{64}$/.test(hash) || release !== "v" + pkg.version) throw Error("Run the matching release installer.");
  // The updater can refresh just the private dependencies it already uses.
  // Never activate the candidate or touch the library from this branch.
  if (args[0] === "--prepare-private") {
    const requested = args.slice(1);
    if (path.resolve(stage) !== path.join(root, "releases", hash) || !matches(stage) ||
        !requested.length || requested.some(name => !["python", "ffmpeg"].includes(name))) {
      throw Error("Use the verified release updater to prepare dependencies.");
    }
    for (const name of requested) {
      installTool(name);
      const bin = process.env.PATH.split(path.delimiter)[0];
      const ok = name === "python"
        ? valid(path.join(bin, win ? "python.exe" : "python3"), ["-I", "-c", "import sys,venv,ensurepip; assert sys.version_info >= (3,11)"])
        : ["ffmpeg", "ffprobe"].every(exe => valid(path.join(bin, exe), ["-version"]));
      if (!ok) throw Error("Cannot start the new private " + name + " runtime. Existing installation unchanged.");
    }
    return;
  }
  let client = "cli", basicOnly = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--basic") basicOnly = true;
    else if (args[i] === "--client") client = args[++i];
    else throw Error("Use --client <id> or --basic.");
  }
  if (!["cli", "codex", "cursor", "claude", "claude-desktop", "opencode", "gemini", "antigravity", "grok", "vscode", "windsurf", "zed"].includes(client)) {
    throw Error("Select only the requesting client. Use --client cli when uncertain.");
  }
  if (!matches(stage)) throw Error("The extracted runtime failed verification. Retry the installer.");
  const releases = localDir(path.join(root, "releases"));
  let dir = path.join(releases, hash);
  if (!matches(dir)) {
    if (existsSync(dir)) {
      // Keep the old tree untouched if a creator has customized a bundled file.
      const prefix = hash + "-repair-";
      const repaired = readdirSync(releases).find(name => name.startsWith(prefix) && matches(path.join(releases, name)));
      if (repaired) dir = path.join(releases, repaired);
      else {
        dir = mkdtempSync(path.join(releases, prefix));
        rmSync(dir, { recursive: true });
        console.error("Preserving the changed runtime. Installing a verified copy in a new directory.");
      }
    }
    if (!existsSync(dir)) renameSync(stage, dir);
    if (!matches(dir)) throw Error("Could not confirm the installed runtime. Retry setup.");
  }
  process.env.PATH = path.dirname(process.execPath) + path.delimiter + (process.env.PATH || "");
  process.env.PYTHONDONTWRITEBYTECODE = "1";
  process.env.PYTHONNOUSERSITE = "1";
  process.env.HF_HUB_DISABLE_TELEMETRY = "1";
  const py = win ? "python.exe" : "python3";
  // Avoid the macOS development tools and Windows Store invitation stubs.
  const python = process.env.PATH.split(path.delimiter).filter(p => p && path.isAbsolute(p)).map(p => path.join(p, py)).find(existsSync);
  const stub = !python || /[\\/]WindowsApps[\\/]/i.test(python) || (process.platform === "darwin" && python === "/usr/bin/python3");
  if (stub || !valid(python, ["-I", "-c", "import sys,ensurepip,venv; assert (3,11)<=sys.version_info[:2]<=(3,12) and sys.prefix==sys.base_prefix"])) {
    installTool("python");
  }
  if (!valid(py, ["-I", "-c", "import sys; assert sys.version_info >= (3,10)"])) throw Error("Python cannot start. Install Python 3.12 and retry.");
  if (process.platform === "linux" && (!valid("ffmpeg", ["-version"]) || !valid("ffprobe", ["-version"]))) installTool("ffmpeg");
  const cli = path.join(dir, "packages/server/dist/cli.js");
  const command = (...opts) => cliCall(cli, ...opts);
  if (run(process.execPath, [cli, "--version"]).trim() !== pkg.version) throw Error("The runtime version did not match.");
  const preview = command("launcher", "--dry-run");
  if (existsSync(preview.path) && (!lstatSync(preview.path).isFile() || !readFileSync(preview.path, "utf8").includes("Vibe Edit launcher."))) {
    throw Error("Preserved an unrelated file at " + preview.path + ". Set VIBE_EDIT_HOME to a dedicated local library and retry.");
  }

  console.error("Checking a real local cut...");
  const basic = command("setup", "--basic", "--confirm", "--client", "cli");
  if (!basic.basicVerified) {
    console.log(JSON.stringify({ ok: false, version: pkg.version, basic: brief(basic) }));
    process.exitCode = 1;
    return;
  }
  const loadServer = name => import(pathToFileURL(path.join(dir, "packages/server/dist", name)).href);
  const { resolvePaths } = await loadServer("paths.js");
  const { activateInstall } = await loadServer("cli-update.js");
  const paths = resolvePaths({ repoRoot: dir });
  let connected = basic;
  const launcher = preview.path;
  await activateInstall(paths, () => {
    if (command("launcher").path !== launcher) throw Error("The library changed during setup.");
    if (client !== "cli") connected = command("setup", "--basic", "--confirm", "--client", client, "--skip-installs", "--skip-sample", "--all-skills");
    const target = connected.connect?.results?.[client];
    return target?.ok && target.skills?.dir ? { client, dir: target.skills.dir, installed: target.skills.installed } : {};
  });
  if (!win) {
    const bin = path.join(homedir(), ".local/bin");
    try {
      localDir(bin);
      const link = path.join(bin, "vibe-edit");
      if (!existsSync(link)) symlinkSync(launcher, link);
      else if (realpathSync(link) !== realpathSync(launcher)) console.error("Kept your existing command. Use the exact launcher path below.");
    } catch { console.error("Use the exact launcher path below."); }
  }
  console.error("Basic edit verified. Launcher: " + launcher);
  let speech;
  if (!basicOnly) {
    console.error("Verifying speech and captions. First use can download a large local model.");
    speech = command("setup", "--confirm", "--client", "cli");
  }
  const ok = Boolean(basic.ok && (basicOnly || (speech.ok && speech.speechVerified)));
  let weekly;
  try {
    weekly = command("weekly", "--client", client);
  } catch (error) {
    weekly = { action: "blocked", message: error.message };
  }
  console.log(JSON.stringify({ ok, version: pkg.version, launcher, weekly, activeClient: connected.ok ? client : "cli", skillsPath: path.join(dir, "skills"),
    mode: basicOnly ? "basic" : "full", client, basic: brief(basic),
    connection: client === "cli" ? undefined : { ok: connected.ok, clients: brief(connected).clients, skills: brief(connected).skills, ...(!connected.ok ? { message: connected.message } : {}) }, speech: speech && brief(speech) }));
  if (!ok) process.exitCode = 1;
}
try { await main(); } catch (error) { console.error("Vibe Edit: " + error.message); process.exitCode = 1; }
