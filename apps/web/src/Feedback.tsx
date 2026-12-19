import { notesForVersion } from "@vibe-edit/shared";
import { useEffect, useRef, useState } from "react";
import { Mic, Plus, BookmarkPlus, Trash2, Slash, X, ArrowRight } from "lucide-react";
import type {
  FeedbackNote,
  FrameMark,
  ProjectState,
  VersionRecord,
} from "@vibe-edit/shared";
import { api, useStudio, timecode } from "./studio";
import { recordTime, sourceTime, spokenAt } from "./timeline";
import { Sheet } from "./components";
import { ignoreShortcut } from "./keys";
import { applySkill, filterSkills, noteToQueue, slashToken } from "./slash";

/** Marks drawn on one frame, waiting for the words that say what is wrong. */
export interface DraftMarks {
  at: number;
  marks: FrameMark[];
  png?: string;
}

type Recognition = {
  start: () => void;
  stop: () => void;
  onresult:
    | ((event: {
        results: ArrayLike<ArrayLike<{ transcript: string }>>;
      }) => void)
    | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};
export function useNotes(p: ProjectState) {
  const { merge } = useStudio();
  const path = "projects/" + p.id + "/notes";
  async function refresh() {
    const data = await api<{ project: ProjectState }>("projects/" + p.id);
    merge(data.project);
  }
  async function add(note: object) {
    await api(path, "POST", note);
    await refresh();
  }
  async function remove(id: string) {
    await api(path + "/" + encodeURIComponent(id), "DELETE");
    await refresh();
  }
  return { add, remove, refresh };
}
export function Feedback({
  project: p,
  version,
  tab,
  anchor,
  freeze,
  draft,
  clearDraft,
  focusSignal,
  live,
}: {
  project: ProjectState;
  version: VersionRecord;
  tab: "motion" | "review";
  anchor: number;
  freeze: () => void;
  draft?: DraftMarks | null;
  clearDraft?: () => void;
  /** Changes when the note box should take focus, such as after drawing a mark. */
  focusSignal?: number;
  /** While unrendered cut edits are previewed: the words under the playhead, and whether a note can be timed there. */
  live?: { quote: string; blocked: boolean };
}) {
  const { run, busy, patch, setError } = useStudio(),
    { add, remove, refresh } = useNotes(p);
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(""),
    [caret, setCaret] = useState(0),
    [listening, setListening] = useState(false),
    [menuClosedAt, setMenuClosedAt] = useState(-1),
    [highlight, setHighlight] = useState(0),
    [hint, setHint] = useState(""),
    [rule, setRule] = useState<FeedbackNote>(),
    [why, setWhy] = useState(""),
    [permanent, setPermanent] = useState("");
  const recognition = useRef<Recognition | null>(null),
    heldV = useRef(false),
    ctor =
      (window as SpeechWindow).SpeechRecognition ||
      (window as SpeechWindow).webkitSpeechRecognition;
  useEffect(() => () => recognition.current?.stop(), []);
  useEffect(() => {
    if (!ctor) return;
    function down(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== "v" || e.repeat || ignoreShortcut(e) || isBlocked.current) return;
      e.preventDefault();
      heldV.current = true;
      freeze();
      const r = new ctor!();
      recognition.current = r;
      r.onresult = (ev) =>
        setText((s) => (s + " " + ev.results[0][0].transcript).trim());
      r.onerror = () => setListening(false);
      r.onend = () => setListening(false);
      r.start();
      setListening(true);
    }
    function up(e: KeyboardEvent) {
      if (e.key.toLowerCase() === "v" && heldV.current) {
        heldV.current = false;
        recognition.current?.stop();
      }
    }
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [ctor, freeze]);
  useEffect(() => {
    if (focusSignal) input.current?.focus();
  }, [focusSignal]);
  const at = draft?.marks.length ? draft.at : anchor;
  const quote = live && !draft?.marks.length ? live.quote : spokenAt(p, at, version),
    notes = notesForVersion(p, version.id, tab);
  const blocked = live?.blocked ? `This part is not in ${version.id} yet. Render changes, then add the note.` : "";
  const isBlocked = useRef(false);
  isBlocked.current = !!blocked;
  const mine = new Set(notes.map((n) => n.id));
  // Open notes left on other versions: show them here so none are lost after a new render.
  const elsewhere = p.notes.filter((n) => n.tab === tab && !n.resolvedInVersion && !mine.has(n.id));
  const applied = p.notes.filter((n) => n.tab === tab && n.resolvedInVersion === version.id);
  const token = slashToken(text, caret);
  const menu = token && token.start !== menuClosedAt ? filterSkills(token.query) : [];
  const pick = Math.min(highlight, Math.max(0, menu.length - 1));
  function setCaretAt(next: number) {
    setCaret(next);
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next, next);
    });
  }
  function choose(i: number) {
    if (!token || !menu[i]) return;
    const out = applySkill(text, token, menu[i]);
    setText(out.text);
    setHighlight(0);
    setHint("");
    setCaretAt(out.caret);
  }
  function openMenu() {
    const el = input.current;
    const pos = el?.selectionStart ?? text.length;
    const needsSpace = pos > 0 && !/\s$/.test(text.slice(0, pos));
    const next = text.slice(0, pos) + (needsSpace ? " /" : "/") + text.slice(pos);
    setText(next);
    setMenuClosedAt(-1);
    setHighlight(0);
    setCaretAt(pos + (needsSpace ? 2 : 1));
  }
  /** Copy a note from an older version onto this one, at the same spoken moment, then drop the old copy. */
  async function moveHere(n: FeedbackNote) {
    const from = p.versions.find((v) => v.id === n.versionId);
    const map = (t: number) => Math.min(version.durationSec, recordTime(sourceTime(t, from), version));
    await api("projects/" + p.id + "/notes", "POST", {
      versionId: version.id,
      tab: n.tab,
      timestampSec: map(n.timestampSec),
      ...(n.endTimestampSec !== undefined ? { endTimestampSec: map(n.endTimestampSec) } : {}),
      ...(n.spokenQuote ? { spokenQuote: n.spokenQuote } : {}),
      text: n.text,
      category: n.category,
      ...(n.bikeMethod ? { bikeMethod: n.bikeMethod } : {}),
      marks: n.marks,
      ...(n.markedAtSec !== undefined ? { markedAtSec: map(n.markedAtSec) } : {}),
      ...(n.sourceCut ? { sourceCut: n.sourceCut } : {}),
    });
    await api("projects/" + p.id + "/notes/" + encodeURIComponent(n.id), "DELETE");
    await refresh();
  }
  function dictate() {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    if (!ctor) return;
    freeze();
    const r = new ctor();
    recognition.current = r;
    r.onresult = (e) =>
      setText((s) => (s + " " + e.results[0][0].transcript).trim());
    r.onerror = (e) => {
      setError("Voice input: " + e.error);
      setListening(false);
    };
    r.onend = () => setListening(false);
    r.start();
    setListening(true);
  }
  async function queue(body: string) {
    const marks = draft?.marks ?? [];
    await add({
      versionId: version.id,
      tab,
      timestampSec: at,
      spokenQuote: quote,
      text: body,
      category: tab === "review" ? "cut" : "motion",
      marks,
      ...(marks.length && draft?.png ? { annotatedPngDataUrl: draft.png } : {}),
    });
    setText("");
    setCaret(0);
    clearDraft?.();
  }
  function submit() {
    if (blocked) return;
    if (menu.length) {
      choose(pick);
      return;
    }
    const body = noteToQueue(text);
    if (!body) {
      if (text.trim()) setHint("Pick a skill from the list, or write what should change.");
      else if (draft?.marks.length) setHint("Write what is wrong in the marked area, then press Enter.");
      return;
    }
    if (!busy) void run(() => queue(body));
  }
  return (
    <section className="panel feedback">
      <header>
        <h2>Queued feedback</h2>
        <code>{String(notes.length).padStart(2, "0")}</code>
      </header>
      <div className="inset">
        <div className="context">
          <code>@ {timecode(at)}</code>
          <span>
            {quote ? "“" + quote + "”" : "No timed words at this frame"}
          </span>
        </div>
        {blocked && <p className="form-hint" role="status">{blocked}</p>}
        {draft && draft.marks.length > 0 && (
          <div className="draft-marks" role="status">
            <span>
              {draft.marks.length} mark{draft.marks.length === 1 ? "" : "s"} on this frame. Say what is wrong there.
            </span>
            <button type="button" aria-label="Remove the marks" onClick={() => clearDraft?.()}>
              <X size={13} />
            </button>
          </div>
        )}
        <form
          className="feedback-form"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            ref={input}
            aria-label="Feedback for this frame"
            aria-autocomplete="list"
            aria-expanded={menu.length > 0}
            aria-controls="slash-menu"
            placeholder={
              ctor
                ? "What should change here? Type / for skills, or hold V to dictate"
                : "What should change here? Type / for skills"
            }
            value={text}
            disabled={!!blocked}
            onFocus={freeze}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setHighlight(0);
              setHint("");
            }}
            onKeyDown={(e) => {
              if (!menu.length) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setHighlight((pick + (e.key === "ArrowDown" ? 1 : menu.length - 1)) % menu.length);
              } else if (e.key === "Tab") {
                e.preventDefault();
                choose(pick);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setMenuClosedAt(token!.start);
              }
            }}
          />
          <button
            type="button"
            aria-label="Insert editing skill"
            aria-pressed={menu.length > 0}
            title="Show skills"
            disabled={!!blocked}
            onClick={openMenu}
          >
            <Slash size={15} />
          </button>
          <button
            type="button"
            aria-label="Dictate a note"
            title={
              ctor
                ? "Click or hold V to dictate using browser speech recognition"
                : "Speech recognition unavailable in this browser"
            }
            aria-pressed={listening}
            disabled={!ctor || !!blocked}
            onClick={dictate}
          >
            <Mic size={16} />
          </button>
          <button disabled={!text.trim() || busy || !!blocked} aria-label="Queue feedback">
            <Plus size={16} />
          </button>
        </form>
        {hint && <p className="form-hint" role="status">{hint}</p>}
        {token && token.start !== menuClosedAt && (
          <div className="slash-menu" id="slash-menu" role="listbox" aria-label="Skills">
            {menu.length ? (
              menu.map((s, i) => (
                <button
                  key={s.cmd}
                  type="button"
                  role="option"
                  aria-selected={i === pick}
                  title={s.prompt}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setHighlight(i)}
                  onClick={() => choose(i)}
                >
                  <code>{s.cmd}</code>
                  <span>{s.label}</span>
                </button>
              ))
            ) : (
              <small>No skill starts with “{token.query}”. Keep typing your note, or press Esc.</small>
            )}
          </div>
        )}
        {notes.map((n) => (
          <article key={n.id} className="note-row">
            {n.annotatedFrameUrl && (
              <a href={n.annotatedFrameUrl} target="_blank" rel="noreferrer">
                <img src={n.annotatedFrameUrl} alt="Annotated frame" />
              </a>
            )}
            <div>
              <code>
                {n.versionId} · {timecode(n.timestampSec)}
              </code>
              <input
                aria-label="Edit queued note"
                defaultValue={n.text}
                onBlur={(e) => {
                  const value = e.target.value.trim();
                  if (value && value !== n.text)
                    void run(() => patch("notes/" + n.id, { text: value }));
                }}
              />
            </div>
            <button
              title="Promote to permanent rule"
              aria-label="Promote to permanent rule"
              disabled={n.promotedToRule || busy}
              onClick={() => {
                setRule(n);
                setWhy(n.bikeMethod?.whyItHurts || "");
                setPermanent(n.bikeMethod?.invariantRule || "");
              }}
            >
              <BookmarkPlus size={15} />
            </button>
            <button
              aria-label="Remove queued note"
              disabled={busy}
              onClick={() => void run(() => remove(n.id))}
            >
              <Trash2 size={14} />
            </button>
          </article>
        ))}
        {elsewhere.length > 0 && (
          <div className="other-notes">
            <strong>
              Not applied yet ({elsewhere.length}) · on other versions
            </strong>
            {elsewhere.map((n) => (
              <article key={n.id} className="note-row other">
                <div>
                  <code>
                    {n.versionId} · {timecode(n.timestampSec)}
                  </code>
                  <p>{n.text}</p>
                </div>
                <button
                  title={`Move this note to ${version.id} so the next render uses it`}
                  disabled={busy}
                  onClick={() => void run(() => moveHere(n))}
                >
                  <ArrowRight size={13} /> Move to {version.id}
                </button>
                <button aria-label="Remove note" disabled={busy} onClick={() => void run(() => remove(n.id))}>
                  <Trash2 size={14} />
                </button>
              </article>
            ))}
          </div>
        )}
        {applied.length > 0 && (
          <details className="applied-notes">
            <summary>
              Applied in {version.id} ({applied.length})
            </summary>
            {applied.map((n) => (
              <p key={n.id}>
                <code>{timecode(n.timestampSec)}</code> {n.text}
              </p>
            ))}
          </details>
        )}
      </div>
      {rule && (
        <Sheet
          modal
          title="Promote to permanent rule"
          close={() => setRule(undefined)}
        >
          <form
            className="sheet-body stack"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await patch("notes/" + rule.id, {
                  promotedToRule: true,
                  text:
                    rule.text +
                    "\nWhy it hurts viewers: " +
                    why +
                    "\nPermanent rule: " +
                    permanent,
                });
                setRule(undefined);
              });
            }}
          >
            <label>
              What failed<p>{rule.text}</p>
            </label>
            <label>
              Why it hurts viewers
              <textarea
                required
                value={why}
                onChange={(e) => setWhy(e.target.value)}
              />
            </label>
            <label>
              Permanent rule
              <textarea
                required
                value={permanent}
                onChange={(e) => setPermanent(e.target.value)}
              />
            </label>
            <button className="primary" disabled={busy}>
              Save permanent rule
            </button>
          </form>
        </Sheet>
      )}
    </section>
  );
}
