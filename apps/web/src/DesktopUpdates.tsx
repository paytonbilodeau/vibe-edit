import { useEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { Settings } from "lucide-react";
import type { JobStatus } from "@vibe-edit/shared";
import { Sheet } from "./components";
import { acceptWarning, checkRunningWork, installRequest, restartWarning, type RestartWarning } from "./jobIndex";
import { api, useStudio } from "./studio";

type Preferences = { channel: "releases" | "edge"; automatic: boolean };
type Build = { version: string; enabled: boolean; edge: boolean; preferences: Preferences };
type Offer = { version: string; notes?: string };
type Invoke = <T>(command: string, args?: object) => Promise<T>;

const invoke = (window as Window & { __TAURI__?: { core: { invoke: Invoke } } }).__TAURI__?.core.invoke;
const sixHours = 6 * 60 * 60 * 1000;

export function MacFirstRun() {
  return invoke && /Mac/.test(navigator.platform) ? (
    <p style={{ textAlign: "center" }}>
      <small>Vibe Edit is free and not notarized. If macOS blocks the first open, choose System Settings &gt; Privacy &amp; Security &gt; Open Anyway.</small>
    </p>
  ) : null;
}

export function DesktopUpdates({ setSheet }: { setSheet: (name: string) => void }) {
  const { busy, setError } = useStudio();
  const [build, setBuild] = useState<Build>();
  const [offer, setOffer] = useState<Offer | null>(null);
  const [open, setOpen] = useState(false);
  /** The running work shown in the warning. Restart anyway interrupts only these jobs. */
  const [warning, setWarning] = useState<RestartWarning | null>(null);
  const [status, setStatus] = useState("");
  const [working, setWorking] = useState(false);
  const checking = useRef(false);
  /** Everything the person agreed to with Restart anyway since they last pressed Restart. */
  const accepted = useRef<RestartWarning | null>(null);

  async function check() {
    if (!invoke || checking.current) return;
    checking.current = true;
    setWorking(true);
    setStatus("Checking for updates and downloading any new version…");
    try {
      const next = await invoke<Offer | null>("check_update");
      setOffer(next);
      setStatus(next ? "" : "Vibe Edit is up to date.");
    } catch (e) {
      setStatus(String(e));
    } finally {
      checking.current = false;
      setWorking(false);
    }
  }

  useEffect(() => {
    if (!invoke) return;
    void invoke<Build>("update_settings").then(setBuild).catch(() =>
      setStatus("Could not load update settings. Reopen Vibe Edit."),
    );
  }, []);

  useEffect(() => {
    if (!build?.enabled || !build.preferences.automatic) return;
    void check();
    const timer = window.setInterval(check, sixHours);
    return () => window.clearInterval(timer);
  }, [build]);

  useEffect(() => {
    if (!invoke) return;
    const menu = (event: Event) => {
      const { action, value } = (event as CustomEvent<{ action: string; value: string }>).detail;
      if (action === "updates") {
        setOpen(true);
        if (build?.enabled) void check();
      } else if (action === "error") {
        setError(value);
      } else if (!document.querySelector("dialog[open]") && !busy) {
        if (action === "new_project") setSheet("new");
        if (action === "open_video") {
          // Mount the normal import form before sending it the native selection.
          flushSync(() => setSheet("new"));
          window.dispatchEvent(new CustomEvent("vibe:native-drop", { detail: { path: value } }));
        }
        if (action === "import_notes") {
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(new File([value], "notes.json", { type: "application/json" }));
          window.dispatchEvent(new DragEvent("drop", { dataTransfer }));
        }
      } else {
        setError("Finish the current task or close its panel, then try again.");
      }
    };
    window.addEventListener("vibe:menu", menu);
    return () => window.removeEventListener("vibe:menu", menu);
  }, [build, busy, setError, setSheet]);

  if (!invoke) return null;

  async function save(preferences: Preferences) {
    setWorking(true);
    try {
      const saved = await invoke!<Build>("update_settings", { preferences });
      if (preferences.channel !== build?.preferences.channel) setOffer(null);
      setStatus("");
      setBuild(saved);
    } catch (e) {
      setStatus(String(e));
    } finally {
      setWorking(false);
    }
  }

  function warn(next: RestartWarning) {
    setOpen(true);
    setWarning(next);
    setWorking(false);
  }

  /** `confirmed` is everything the person agreed to with Restart anyway, or null for a plain Restart. */
  async function restart(confirmed: RestartWarning | null = null) {
    if (!offer || working) return;
    accepted.current = confirmed;
    setWorking(true);
    const ids = await checkRunningWork(() => api<{ jobs: JobStatus[] }>("jobs?active=1").then((r) => r.jobs));
    const next = restartWarning(ids, confirmed, busy);
    if (next) return warn(next);
    checking.current = true;
    setWarning(null);
    setOpen(true);
    setStatus("Installing the update…");
    try {
      // The app checks again just before it installs and returns any work that started meanwhile,
      // or that it could not check the work at all.
      const blocked = await invoke!<RestartWarning | null>("install_update", {
        version: offer.version, ...installRequest(ids, confirmed),
      });
      if (blocked) {
        checking.current = false;
        setStatus("");
        warn(blocked);
      }
    } catch (e) {
      setOffer(null);
      setStatus(String(e));
      checking.current = false;
      setWorking(false);
    }
  }

  function close() {
    setWarning(null);
    setOpen(false);
  }

  const prefs = build?.preferences;
  return (
    <>
      {offer ? (
        <div className="actions">
          <button className="icon-button" title="Settings and release notes" onClick={() => setOpen(true)}>
            <small>Update ready</small>
          </button>
          <button className="primary setup-btn" disabled={working} onClick={() => void restart()}>Restart</button>
        </div>
      ) : (
        <button className="icon-button" title="Settings" aria-label="Settings" onClick={() => setOpen(true)}>
          <Settings size={16} />
        </button>
      )}
      {open && createPortal(
        <Sheet modal title="Settings" close={close}>
          <section className="sheet-body stack" aria-label="Updates">
            <div className="between"><h3>Updates</h3><code>{build?.version}</code></div>
            {warning ? (
              <>
                <p role="alert">
                  {!warning.checked
                    ? "Running work could not be checked. Restarting can interrupt a render, AI job or another task."
                    : `${warning.jobs.length > 1 ? `${warning.jobs.length} renders, AI jobs or other tasks are` : "A render, AI job or another task is"} still running. Restarting can interrupt ${warning.jobs.length > 1 ? "them" : "it"}.`}
                </p>
                <div className="actions">
                  <button className="primary" onClick={close}>Wait</button>
                  <button onClick={() => void restart(acceptWarning(accepted.current, warning))}>Restart anyway</button>
                </div>
              </>
            ) : build && !build.enabled ? <p>Updates are off in this build</p> : (
              <>
                {prefs && (
                  <>
                    <label>Channel
                      <select value={prefs.channel} disabled={working} onChange={(e) =>
                        void save({ ...prefs, channel: e.target.value === "edge" ? "edge" : "releases" })}>
                        <option value="releases">Releases</option>
                        {build?.edge && <option value="edge">Every update</option>}
                      </select>
                    </label>
                    <small>{prefs.channel === "edge" ? "Get the latest development build. It may be less stable." : "Get new tagged versions."}</small>
                    <label className="check">
                      <input type="checkbox" checked={prefs.automatic} disabled={working}
                        onChange={(e) => void save({ ...prefs, automatic: e.target.checked })} />
                      Check and download on launch and every 6 hours
                    </label>
                  </>
                )}
                {status && <p role="status">{status}</p>}
                {offer && (
                  <>
                    <h3>What’s new in {offer.version}</h3>
                    <pre>{offer.notes || "No release notes were provided."}</pre>
                  </>
                )}
                <div className="actions">
                  <button disabled={!build || working} onClick={() => void check()}>Check for Updates…</button>
                  {offer && <button className="primary" disabled={working} onClick={() => void restart()}>Restart</button>}
                </div>
              </>
            )}
          </section>
        </Sheet>, document.body,
      )}
    </>
  );
}
