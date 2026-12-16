import { useEffect, useRef, useState } from "react";
import type { MotionBeat, MotionTemplate } from "@vibe-edit/shared";
import { api, useStudio, timecode } from "./studio";
import { ignoreShortcut } from "./keys";
import { categoryLabel } from "./format";
import { Choices, Sheet } from "./components";
import { PreviewCard } from "./PreviewCard";
type Sound = {
  id: string;
  name: string;
  category: string;
  durationSec: number;
  url: string;
  approved?: string;
};
const shots: Record<MotionBeat["shotType"], string> = {
  a_roll: "A-roll",
  split: "Split",
  full_graphic: "Full graphic",
  pip_loom: "Picture in picture",
  screen_zoom: "Screen zoom",
  text_behind: "Text behind",
};
interface BeatPlanResult {
  beats?: number;
  graphicBeats?: number;
  plannedUntilSec?: number;
  note?: string;
}
interface MotionDraftResult {
  versionId?: string;
  beats?: number;
  message?: string;
}

/** Library and beats. `watch` opens the player on the active version. */
export function Library({ watch }: { watch?: () => void } = {}) {
  const {
    project: p,
    run,
    patch,
    launch,
    endpoint,
    busy,
    setError,
    job,
  } = useStudio();
  const done = job?.projectId === p?.id && job?.status === "succeeded" ? job : undefined;
  const planned = done?.kind === "plan_beats" ? (done.result as BeatPlanResult | undefined) : undefined;
  const draft = done?.kind === "render_motion" ? (done.result as MotionDraftResult | undefined) : undefined;
  const draftVersion = draft?.versionId ? p?.versions.find((v) => v.id === draft.versionId) : undefined;
  const [templates, setTemplates] = useState<MotionTemplate[]>([]),
    [category, setCategory] = useState("All"),
    [aspect, setAspect] = useState("16:9"),
    [note, setNote] = useState<MotionTemplate>(),
    [text, setText] = useState(""),
    [sixtySecondTest, setSixtySecondTest] = useState(true);
  const [view, setView] = useState("Templates");
  useEffect(() => {
    let alive = true;
    api<{ templates: MotionTemplate[] }>("library/templates")
      .then((d) => alive && setTemplates(d.templates))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [setError]);
  async function curate(t: MotionTemplate, body: object) {
    const d = await api<{ template: MotionTemplate }>(
      "library/templates/" + t.id,
      "PATCH",
      body,
    );
    setTemplates((list) => list.map((x) => (x.id === t.id ? d.template : x)));
  }
  let consecutive = 0;
  return (
    <div className="stack">
      <div className="between wrap">
        <Choices
          label="Library workspace"
          value={view}
          change={setView}
          items={["Templates", "Beat planner", "Sound effects"].map((x) => [
            x,
            x,
          ])}
        />
        {view === "Templates" && (
          <Choices
            label="Preview aspect"
            value={aspect}
            change={setAspect}
            items={[
              ["16:9", "16:9"],
              ["9:16", "9:16"],
            ]}
          />
        )}
      </div>
      {view === "Templates" && (
        <>
          <div className="filters">
            {["All", ...new Set(templates.map((t) => t.category))].map((c) => (
              <button
                key={c}
                aria-pressed={category === c}
                onClick={() => setCategory(c)}
              >
                {c === "All" ? c : categoryLabel(c)}
              </button>
            ))}
          </div>
          <div className="gallery">
            {templates
              .filter((t) => category === "All" || t.category === category)
              .map((t) => (
                <article className="panel template" key={t.id}>
                  <PreviewCard template={t} aspect={aspect} />
                  <div className="inset">
                    <div className="between">
                      <h3>{t.name}</h3>
                      <small className="tag">{categoryLabel(t.category)}</small>
                    </div>
                    <p>{t.whenToUse}</p>
                    <div className="segments">
                      {(["keep", "cut"] as const).map((c) => (
                        <button
                          key={c}
                          aria-pressed={t.curation === c}
                          disabled={busy}
                          onClick={() =>
                            void run(() =>
                              curate(t, {
                                curation: t.curation === c ? "unmarked" : c,
                              }),
                            )
                          }
                        >
                          {c === "keep" ? "Keep" : "Cut"}
                        </button>
                      ))}
                      <button
                        onClick={() => {
                          setNote(t);
                          setText(t.note || "");
                        }}
                      >
                        Note
                      </button>
                    </div>
                    {t.note && <small>{t.note}</small>}
                  </div>
                </article>
              ))}
          </div>
        </>
      )}
      {view === "Beat planner" && (
        <section className="panel">
          <header>
            <h2>Beat planner</h2>
            <div className="toolbar" style={{ padding: 0, marginLeft: "auto" }}>
              <label
                className="check"
                title="Lock visual taste on the first 60 seconds before planning the full video"
              >
                <input
                  type="checkbox"
                  checked={sixtySecondTest}
                  onChange={(e) => setSixtySecondTest(e.target.checked)}
                />
                First 60s test
              </label>
              <button
                disabled={!p?.cutLocked || busy}
                onClick={() =>
                  void run(() =>
                    launch(endpoint("plan-beats"), {
                      styleId: p?.config.activeStyleId,
                      sixtySecondTest,
                    }),
                  )
                }
              >
                Plan from transcript
              </button>
            </div>
          </header>
          {!p?.beats.length && (
            <p className="inset">
              Lock the cut, then generate a plan from the transcript.
            </p>
          )}
          {planned && planned.beats !== undefined && (
            <p className="inset job-note" role="status">
              {planned.beats} beat{planned.beats === 1 ? "" : "s"} planned, {planned.graphicBeats ?? 0} with a graphic.
              {planned.note ? " " + planned.note : ""}
            </p>
          )}
          {draft?.message && (
            <div className="inset job-note draft-ready" role="status">
              <span>{draft.message}</span>
              {draftVersion && draftVersion.id === p?.activeVersionId && watch && (
                <button type="button" className="primary" onClick={watch}>
                  Watch {draftVersion.id}
                </button>
              )}
            </div>
          )}
          {p?.beats.map((b) => {
            consecutive =
              b.templateSlug ||
              b.shotType === "full_graphic" ||
              b.shotType === "text_behind"
                ? consecutive + 1
                : 0;
            return (
              <article className="beat" key={b.id}>
                <code>
                  {timecode(b.startSec)} – {timecode(b.endSec)}
                </code>
                <p>{b.spokenText}</p>
                <div className="toolbar">
                  <select
                    aria-label="Shot type"
                    disabled={busy}
                    value={b.shotType}
                    onChange={(e) =>
                      void run(() =>
                        patch("beats/" + b.id, { shotType: e.target.value }),
                      )
                    }
                  >
                    {Object.entries(shots).map(([v, s]) => (
                      <option key={v} value={v}>
                        {s}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Beat template"
                    disabled={busy}
                    value={b.templateSlug || ""}
                    onChange={(e) =>
                      void run(() =>
                        patch("beats/" + b.id, {
                          templateSlug: e.target.value || null,
                        }),
                      )
                    }
                  >
                    <option value="">No graphic</option>
                    {templates.map((t) => (
                      <option key={t.slug} value={t.slug}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                  {consecutive >= 3 && (
                    <small className="warn">
                      Third consecutive graphic. Consider A-roll.
                    </small>
                  )}
                </div>
              </article>
            );
          })}
          {!!p?.beats.length && (
            <div className="inset">
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void run(() => launch(endpoint("render-motion"), {}))
                }
              >
                Render motion draft
              </button>
            </div>
          )}
        </section>
      )}
      {view === "Sound effects" && <SoundAudition />}
      {note && (
        <Sheet
          modal
          title={"Note · " + note.name}
          close={() => setNote(undefined)}
        >
          <form
            className="sheet-body stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await curate(note, { note: text });
                setNote(undefined);
              });
            }}
          >
            <label>
              Curation note
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <button className="primary" disabled={busy}>
              Save note
            </button>
          </form>
        </Sheet>
      )}
    </div>
  );
}
function SoundAudition() {
  const { project: p, run, setError } = useStudio(),
    [sounds, setSounds] = useState<Sound[]>([]),
    [id, setId] = useState("");
  const [marks, setMarks] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("vibe.sfx") || "{}");
    } catch {
      return {};
    }
  });
  const sound = sounds.find((s) => s.id === id),
    fx = useRef<HTMLAudioElement>(null),
    voice = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    let active = true;
    api<{ sounds: Sound[] }>("library/sfx")
      .then((d) => {
        if (active) {
          setSounds(d.sounds);
          setId(d.sounds[0]?.id || "");
        }
      })
      .catch((e) => active && setError(e.message));
    return () => {
      active = false;
    };
  }, [setError]);
  function stop() {
    fx.current?.pause();
    voice.current?.pause();
  }
  async function listen(under: boolean) {
    stop();
    if (!fx.current) return;
    fx.current.currentTime = 0;
    fx.current.volume = under ? 0.2 : 1;
    if (under && voice.current) {
      voice.current.currentTime = p?.beats[0]?.startSec || 0;
      await voice.current.play();
    }
    try {
      await fx.current.play();
    } catch (e) {
      stop();
      throw e;
    }
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!sound || e.repeat || ignoreShortcut(e)) return;
      if (e.key === " " || e.key.toLowerCase() === "v") {
        e.preventDefault();
        void run(() => listen(e.key !== " "));
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const version = p?.versions.find((v) => v.id === p.activeVersionId);
  return (
    <section className="panel">
      <header>
        <h2>Sound effects auditioner</h2>
      </header>
      <div className="inset stack">
        {sounds.length ? (
          <>
            <label>
              Sound
              <select
                value={id}
                onChange={(e) => {
                  stop();
                  setId(e.target.value);
                }}
              >
                {sounds.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} · {s.category}
                  </option>
                ))}
              </select>
            </label>
            <audio
              ref={fx}
              src={sound?.url}
              onEnded={() => voice.current?.pause()}
            />
            <audio ref={voice} src={version?.videoUrl || p?.sourceVideoUrl} />
            <div className="toolbar">
              <button onClick={() => void run(() => listen(false))}>
                Solo <kbd>Space</kbd>
              </button>
              <button
                disabled={!p}
                onClick={() => void run(() => listen(true))}
              >
                Play under voice <kbd>V</kbd>
              </button>
              <button onClick={stop}>Stop</button>
            </div>
            <Choices
              label="Sound triage"
              items={[
                ["yes", "Yes"],
                ["maybe", "Maybe"],
                ["no", "No"],
              ]}
              value={marks[id] || sound?.approved || ""}
              change={(v) => {
                const next = { ...marks, [id]: v };
                setMarks(next);
                localStorage.setItem("vibe.sfx", JSON.stringify(next));
              }}
            />
            <small>Sound ratings are saved in this browser.</small>
          </>
        ) : (
          <p>No sounds available.</p>
        )}
      </div>
    </section>
  );
}
