import { useEffect, useRef, useState } from "react";
import {
  Check,
  X,
  RotateCcw,
  Undo2,
  Redo2,
  Play,
  ListChecks,
  Clapperboard,
  ShieldCheck,
  Link2,
  Download,
} from "lucide-react";
import type { Mix, MixAspect, PlanEdit, ProjectState } from "@vibe-edit/shared";
import { api, timecode, useStudio } from "./studio";
import { Choices, Empty } from "./components";
import { recordTime } from "./timeline";
import { INSET_CORNERS, INSET_SIZES, captionTimingText, finalBlockedBy, insetParam, insetState, qaFix, type InsetCorner } from "./finish";
import "./edits.css";

interface MixSummary {
  id: string;
  name: string;
  aspect: MixAspect;
  width: number;
  height: number;
  edits: number;
  needsReview: number;
}
interface PlanView {
  mixId: string;
  mix: Mix;
  mixes: MixSummary[];
  media: "source" | "master";
  history: { undo: number; redo: number };
}
interface Validation {
  checked: number;
  problems: { id: string }[];
  engineError?: string | null;
}
type Screen = "render" | "version" | "before" | "after";
type Decision = "keep" | "reject" | "reopen";

const KIND_LABEL: Record<PlanEdit["kind"], string> = {
  zoom: "Zoom",
  overlay: "Overlay",
  graphic: "Graphic",
  captions: "Captions",
  title: "Title",
  transition: "Transition",
  speed: "Speed",
  music: "Music",
  sfx: "Sound",
  move: "Move",
  grade: "Grade",
  audio_fx: "Audio",
};

/** Sort edits into the four review groups. Needs review wins over status unless rejected. */
export function groupEdits(edits: PlanEdit[]) {
  const needs = edits.filter((e) => e.needsReview && e.status !== "rejected");
  const rest = edits.filter((e) => !needs.includes(e));
  const byTime = (a: PlanEdit, b: PlanEdit) => a.srcStart - b.srcStart;
  return [
    { key: "needs", title: "Needs review", edits: needs.sort(byTime) },
    { key: "proposed", title: "Proposed", edits: rest.filter((e) => e.status === "proposed").sort(byTime) },
    { key: "kept", title: "Kept", edits: rest.filter((e) => e.status === "kept").sort(byTime) },
    { key: "rejected", title: "Rejected", edits: rest.filter((e) => e.status === "rejected").sort(byTime) },
  ];
}

export function EditsView() {
  const { project } = useStudio();
  if (!project) return <Empty>Open a project to see its edit plan.</Empty>;
  return <Edits key={project.id} p={project} />;
}

function Edits({ p }: { p: ProjectState }) {
  const { run, launch, endpoint, busy, job, captionTiming, setTab } = useStudio();
  const [mixId, setMixId] = useState("main");
  const [view, setView] = useState<PlanView>();
  const [selected, setSelected] = useState("");
  const [screen, setScreen] = useState<Screen>("render");
  const [check, setCheck] = useState<Validation>();
  const [aspect, setAspect] = useState<MixAspect>("9:16");
  const video = useRef<HTMLVideoElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const playNext = useRef(false);
  const [failed, setFailed] = useState("");
  const [confirmFinal, setConfirmFinal] = useState(false);
  const version = p.versions.find((v) => v.id === p.activeVersionId);
  // Before a first cut there is no version yet; source time is then playback time.
  const currentUrl = version?.videoUrl || p.sourceVideoUrl;
  const currentName = version ? "Current version" : "Source recording";

  // The project update (socket or job poll) bumps updatedAt; refetch the plan then.
  useEffect(() => {
    let active = true;
    api<PlanView>(endpoint("plan?mixId=" + encodeURIComponent(mixId)))
      .then((v) => {
        if (!active) return;
        setView(v);
        setFailed("");
      })
      .catch((e: Error) => {
        if (!active) return;
        if (mixId !== "main") setMixId("main");
        else setFailed(e.message);
      });
    return () => {
      active = false;
    };
  }, [p.id, p.updatedAt, mixId, job?.status]);

  const mix = view?.mix;
  const edit = mix?.plan.edits.find((e) => e.id === selected);
  const render = mix?.lastRender;
  const src =
    screen === "before" && edit?.preview ? edit.preview.beforeUrl
    : screen === "after" && edit?.preview ? edit.preview.afterUrl
    : screen === "render" && render ? render.url
    : currentUrl;
  const showing: Screen =
    (screen === "before" || screen === "after") && edit?.preview ? screen
    : screen === "render" && render ? "render"
    : "version";

  /** Seek now when the target screen is already loaded, otherwise once its video loads. */
  function show(target: Screen, t: number, autoplay = false) {
    const v = video.current;
    if (showing === target && v && v.readyState >= 1) {
      v.currentTime = t;
      if (autoplay) void v.play().catch(() => undefined);
      return;
    }
    pendingSeek.current = t;
    playNext.current = autoplay;
    setScreen(target);
  }
  function jump(e: PlanEdit) {
    setSelected(e.id);
    const at = render?.editsAt?.[e.id];
    if (at !== undefined) show("render", at);
    else show("version", recordTime(e.srcStart, version));
  }
  function play(which: "before" | "after", e: PlanEdit) {
    if (e.id !== selected) {
      // A different edit means a different clip, even when the screen name matches.
      pendingSeek.current = 0;
      playNext.current = true;
      setSelected(e.id);
      setScreen(which);
      return;
    }
    show(which, 0, true);
  }
  async function refresh() {
    setView(await api<PlanView>(endpoint("plan?mixId=" + encodeURIComponent(mixId))));
  }
  function review(e: PlanEdit, decision: Decision) {
    void run(async () => {
      await api(endpoint("plan/edits/review"), "POST", { mixId, editIds: [e.id], decision });
      await refresh();
    });
  }
  function setInset(e: PlanEdit, on: boolean, position: InsetCorner, scale: number) {
    void run(async () => {
      await api(endpoint("plan/edits/" + encodeURIComponent(e.id)), "PATCH", {
        mixId,
        params: { speakerInset: insetParam(on, position, scale, e.params.speakerInset) },
      });
      await refresh();
    });
  }
  function step(direction: "undo" | "redo") {
    void run(async () => {
      await api(endpoint("plan/" + direction), "POST", {});
      await refresh();
    });
  }

  if (failed) return <Empty>Could not load the edit plan: {failed}</Empty>;
  if (!view || !mix) return <Empty>Loading the edit plan.</Empty>;
  const groups = groupEdits(mix.plan.edits);
  const kept = mix.plan.edits.filter((e) => e.status === "kept").length;
  const rejected = mix.plan.edits.filter((e) => e.status === "rejected").length;
  const proposed = mix.plan.edits.length - kept - rejected;
  const renderingFinal = job?.kind === "render_plan" && (job.status === "running" || job.status === "queued");
  const finalReady = render?.mode === "final" && !renderingFinal;
  // The server refuses a final while cut edits wait; say so here instead of after a click.
  const finalBlocked = finalBlockedBy(p);
  const renderFinal = () => {
    setConfirmFinal(false);
    void run(() => launch(endpoint("plan/render"), { mixId, mode: "final" }));
  };
  const issues = mix.plan.edits.filter((e) => e.issues?.length && e.status !== "rejected").length;
  const renderFix = render?.qa && !render.qa.passed ? qaFix(render.qa.failures?.length ? render.qa.failures : ["QA check failed"]) : null;
  const renderTiming = render ? captionTimingText(captionTiming({ url: render.url })) : null;
  const vertical = mix.height > mix.width;

  return (
    <div className="edits-view">
      <div className="edits-bar">
        <Choices
          label="Mix"
          items={view.mixes.map((m) => [m.id, `${m.name} ${m.aspect === "custom" ? `${m.width}x${m.height}` : m.aspect}`] as const)}
          value={mixId}
          change={(id) => {
            setMixId(id);
            setSelected("");
            setScreen("render");
            setCheck(undefined);
          }}
        />
        <div className="wrap">
          <button disabled={busy || !view.history.undo} title="Undo the last plan change" onClick={() => step("undo")}>
            <Undo2 size={14} /> Undo
          </button>
          <button disabled={busy || !view.history.redo} title="Redo" onClick={() => step("redo")}>
            <Redo2 size={14} /> Redo
          </button>
          <button
            disabled={busy || !mix.plan.edits.length}
            title="Check timing, files and overlaps without rendering"
            onClick={() => void run(async () => {
              setCheck(await api<Validation>(endpoint("plan/validate"), "POST", { mixId }));
              await refresh();
            })}
          >
            <ShieldCheck size={14} />
            {check ? (check.problems.length ? `${check.problems.length} to fix` : "Plan checks out") : "Check plan"}
          </button>
          <button
            disabled={busy}
            title="Render kept edits at preview size"
            onClick={() => void run(() => launch(endpoint("plan/render"), { mixId, mode: "preview" }))}
          >
            <Clapperboard size={14} /> Render preview
          </button>
          {confirmFinal ? (
            <span className="confirm-inline">
              <small>
                {issues || check?.problems.length} edit{(issues || check?.problems.length) === 1 ? " has a problem" : "s have problems"}.
              </small>
              <button className="primary" disabled={busy || !!finalBlocked} title={finalBlocked ?? undefined} onClick={renderFinal}>
                Render anyway
              </button>
              <button onClick={() => setConfirmFinal(false)}>Cancel</button>
            </span>
          ) : (
            <button
              className="primary"
              disabled={busy || !kept || !!finalBlocked}
              title={
                finalBlocked ??
                (!kept
                  ? "Keep at least one edit first"
                  : view.media === "master" && mixId === "main"
                    ? "Render at full size and save it as the final version"
                    : "Render at full size")
              }
              onClick={() => (issues || check?.problems.length ? setConfirmFinal(true) : renderFinal())}
            >
              Render final
            </button>
          )}
        </div>
      </div>
      {finalBlocked && (
        <p className="edits-note" role="status">
          <strong>{finalBlocked}</strong>{" "}
          <button onClick={() => setTab("review")}>Open Review</button>
        </p>
      )}
      {finalReady && render && (
        <div className={"final-ready" + (renderFix ? " needs-fix" : "")} role="status">
          <Check size={15} />
          <span>
            <strong>{renderFix ? "Final saved · needs a fix" : "Final ready"}</strong> · {mix.name} ·{" "}
            {new Date(render.renderedAt).toLocaleTimeString()}
            {renderFix && (
              <small className="fix-detail">
                {renderFix.reason}. {renderFix.step}
              </small>
            )}
            {renderTiming && <small className={"fix-detail" + (renderTiming.passed ? " ok" : "")}>{renderTiming.detail}</small>}
          </span>
          <button onClick={() => setScreen("render")}>Watch it</button>
          <a className="button-link primary" href={render.url} download>
            <Download size={14} /> Download
          </a>
        </div>
      )}
      <p className="edits-note">
        {kept} kept · {proposed} proposed · {rejected} rejected
        {issues ? <strong> · {issues} with problems</strong> : null}
        {" · "}
        {mix.width}x{mix.height}, renders from the {view.media === "master" ? "locked master" : "source recording"}
        {check?.engineError ? <strong> · {check.engineError}</strong> : null}
      </p>
      <div className="review-grid edits-grid">
        <section className="panel">
          <header>
            <h2>{showing === "render" ? "Last render" : showing === "version" ? currentName : edit?.label}</h2>
            {showing === "render" && render && (
              <div className="version-badges">
                {renderTiming && (
                  <code className={"timing-chip" + (renderTiming.passed ? "" : " warn")} title={renderTiming.detail}>
                    {renderTiming.badge}
                  </code>
                )}
                <code
                  className={renderFix ? "needs-fix-chip" : undefined}
                  title={renderFix ? `Needs a fix: ${renderFix.reason}. ${renderFix.step}` : undefined}
                >
                  {render.mode} · {render.edits} edits · {new Date(render.renderedAt).toLocaleTimeString()}
                  {renderFix && " · needs a fix"}
                </code>
              </div>
            )}
            {(showing === "before" || showing === "after") && edit?.preview && (
              <Choices
                label="Before or after"
                items={[["before", "Before"], ["after", "After"]] as const}
                value={showing}
                change={(w) => play(w, edit)}
              />
            )}
          </header>
          <div className="screens edits-screen">
            {src ? (
              <video
                ref={video}
                key={src}
                src={src}
                controls
                playsInline
                preload="metadata"
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (pendingSeek.current !== null) v.currentTime = pendingSeek.current;
                  if (playNext.current) void v.play().catch(() => undefined);
                  pendingSeek.current = null;
                  playNext.current = false;
                }}
              />
            ) : (
              <p className="inset">Nothing to play yet. Run a first cut or render the plan.</p>
            )}
          </div>
          <div className="toolbar">
            <button aria-pressed={showing === "render"} disabled={!render} onClick={() => setScreen("render")}>
              Last render
            </button>
            <button aria-pressed={showing === "version"} disabled={!currentUrl} onClick={() => setScreen("version")}>
              {currentName}
            </button>
            {!render && <small className="edits-hint">Render a preview to see every kept edit in one pass.</small>}
          </div>
        </section>
        <aside className="panel audit edits-list" aria-label="Edits">
          <header>
            <ListChecks size={16} />
            <h2>Edits</h2>
            <code>{mix.plan.edits.length}</code>
          </header>
          {!mix.plan.edits.length && (
            <p className="inset edits-empty">
              No edits in this mix yet. Ask your AI to add graphics, captions or zooms, or pick a template in Library
              &amp; beats.
            </p>
          )}
          {groups.map((g) =>
            g.edits.length ? (
              <details key={g.key} className="edit-group" data-group={g.key} open={g.key !== "rejected"}>
                <summary>
                  {g.title} <span>{g.edits.length}</span>
                </summary>
                {g.edits.map((e) => (
                  <EditRow
                    key={e.id}
                    e={e}
                    selected={e.id === selected}
                    busy={busy}
                    jump={() => jump(e)}
                    review={(d) => review(e, d)}
                    play={(w) => play(w, e)}
                    vertical={vertical}
                    setInset={(on, position, scale) => setInset(e, on, position, scale)}
                    makePreview={() => void run(() => launch(endpoint("plan/edits/" + encodeURIComponent(e.id) + "/preview"), { mixId }))}
                  />
                ))}
              </details>
            ) : null,
          )}
          <details className="edit-group new-mix">
            <summary>New mix</summary>
            <div className="toolbar">
              <Choices
                label="Aspect"
                items={[["9:16", "9:16"], ["1:1", "1:1"], ["4:5", "4:5"], ["16:9", "16:9"]] as const}
                value={aspect}
                change={setAspect}
              />
              <button
                disabled={busy || view.mixes.length >= 12}
                title="Copy this plan into a new mix with face-tracked framing and caption safe zones"
                onClick={() => void run(async () => {
                  const name = aspect === "9:16" ? "Vertical" : aspect === "1:1" ? "Square" : aspect === "4:5" ? "Portrait" : "Wide";
                  const res = await api<{ mix: Mix }>(endpoint("mixes"), "POST", { name, aspect, fromMixId: mixId });
                  setMixId(res.mix.id);
                  setSelected("");
                })}
              >
                Create from {mix.name}
              </button>
            </div>
          </details>
        </aside>
      </div>
    </div>
  );
}

function EditRow({
  e,
  selected,
  busy,
  jump,
  review,
  play,
  vertical,
  setInset,
  makePreview,
}: {
  e: PlanEdit;
  selected: boolean;
  busy: boolean;
  jump: () => void;
  review: (d: Decision) => void;
  play: (which: "before" | "after") => void;
  vertical: boolean;
  setInset: (on: boolean, position: InsetCorner, scale: number) => void;
  makePreview: () => void;
}) {
  const span = e.srcEnd === undefined ? timecode(e.srcStart) : `${timecode(e.srcStart)} - ${timecode(e.srcEnd)}`;
  // A speaker inset only makes sense over full-frame B-roll, not over a picture-in-picture overlay.
  const inset = e.kind === "overlay" && e.params.mode !== "pip" ? insetState(e.params.speakerInset, vertical) : null;
  return (
    <article className={"audit-row edit-row" + (selected ? " selected" : "")} data-status={e.status}>
      <div className="between">
        <button className="cut-time" title="Jump to this edit" onClick={jump}>
          {span}
        </button>
        <small className="tag">{KIND_LABEL[e.kind] ?? e.kind}</small>
      </div>
      <p className="edit-label">{e.label}</p>
      {e.reason && <p className="edit-reason">{e.reason}</p>}
      {e.issues?.map((i) => (
        <p key={i} className="edit-issue">
          {i}
        </p>
      ))}
      {e.reviewNote && e.reviewNote !== e.issues?.join(" ") && <p className="edit-reason">Note: {e.reviewNote}</p>}
      {inset && (
        <div className="inset-control" role="group" aria-label="Speaker inset">
          <label>
            Speaker inset
            <select
              aria-label="Speaker inset corner"
              disabled={busy}
              value={inset.on ? inset.position : "off"}
              onChange={(ev) =>
                ev.target.value === "off"
                  ? setInset(false, inset.position, inset.scale)
                  : setInset(true, ev.target.value as InsetCorner, inset.scale)
              }
            >
              <option value="off">Off</option>
              {INSET_CORNERS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {inset.on && (
            <div className="segments" role="group" aria-label="Speaker inset size">
              {INSET_SIZES.map(([size, label]) => (
                <button
                  key={label}
                  type="button"
                  disabled={busy}
                  aria-pressed={Math.abs(inset.scale - size) < 0.01}
                  onClick={() => setInset(true, inset.position, size)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {!!e.linkedTo?.length && (
        <p className="edit-reason">
          <Link2 size={12} /> Reviewed with {e.linkedTo.length} linked edit{e.linkedTo.length === 1 ? "" : "s"}
        </p>
      )}
      <div className="toolbar">
        {e.status !== "kept" && (
          <button disabled={busy} onClick={() => review("keep")}>
            <Check size={12} /> Keep
          </button>
        )}
        {e.status !== "rejected" && (
          <button disabled={busy} onClick={() => review("reject")}>
            <X size={12} /> Reject
          </button>
        )}
        {e.status !== "proposed" && (
          <button disabled={busy} onClick={() => review("reopen")}>
            <RotateCcw size={12} /> Reopen
          </button>
        )}
        {e.preview ? (
          <>
            <button onClick={() => play("before")}>
              <Play size={12} /> Before
            </button>
            <button onClick={() => play("after")}>
              <Play size={12} /> After
            </button>
          </>
        ) : (
          <button disabled={busy} title="Render a short clip of this moment without and with the edit" onClick={makePreview}>
            Before / after
          </button>
        )}
      </div>
    </article>
  );
}
