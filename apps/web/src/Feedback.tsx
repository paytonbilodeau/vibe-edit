import { useEffect, useRef, useState } from "react";
import { Mic, Plus, BookmarkPlus, Trash2 } from "lucide-react";
import type {
  FeedbackNote,
  ProjectState,
  VersionRecord,
} from "@vibe-edit/shared";
import { api, useStudio, timecode } from "./studio";
import { spokenAt } from "./timeline";
import { Sheet } from "./components";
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
}: {
  project: ProjectState;
  version: VersionRecord;
  tab: "motion" | "review";
  anchor: number;
  freeze: () => void;
}) {
  const { run, busy, patch, setError } = useStudio(),
    { add, remove } = useNotes(p);
  const [text, setText] = useState(""),
    [listening, setListening] = useState(false),
    [rule, setRule] = useState<FeedbackNote>(),
    [why, setWhy] = useState(""),
    [permanent, setPermanent] = useState("");
  const recognition = useRef<Recognition | null>(null),
    ctor =
      (window as SpeechWindow).SpeechRecognition ||
      (window as SpeechWindow).webkitSpeechRecognition;
  useEffect(() => () => recognition.current?.stop(), []);
  const quote = spokenAt(p, anchor, version),
    notes = p.notes.filter((n) => n.tab === tab && !n.resolvedInVersion);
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
  async function queue() {
    await add({
      versionId: version.id,
      tab,
      timestampSec: anchor,
      spokenQuote: quote,
      text: text.trim(),
      category: tab === "review" ? "cut" : "motion",
      marks: [],
    });
    setText("");
  }
  return (
    <section className="panel feedback">
      <header>
        <h2>Queued feedback</h2>
        <code>{String(notes.length).padStart(2, "0")}</code>
      </header>
      <div className="inset">
        <div className="context">
          <code>@ {timecode(anchor)}</code>
          <span>
            {quote ? "“" + quote + "”" : "No timed words at this frame"}
          </span>
        </div>
        <form
          className="feedback-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim() && !busy) void run(queue);
          }}
        >
          <input
            aria-label="Feedback for this frame"
            placeholder="What should change at this moment?"
            value={text}
            onFocus={freeze}
            onChange={(e) => setText(e.target.value)}
          />
          <button
            type="button"
            aria-label="Dictate a note"
            title={
              ctor
                ? "Dictate using browser speech recognition"
                : "Speech recognition unavailable in this browser"
            }
            aria-pressed={listening}
            disabled={!ctor}
            onClick={dictate}
          >
            <Mic size={16} />
          </button>
          <button disabled={!text.trim() || busy} aria-label="Queue feedback">
            <Plus size={16} />
          </button>
        </form>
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
