import type { Playhead } from "./playhead";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, PencilLine } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { api, timecode, useStudio } from "./studio";
import { recordTime } from "./timeline";
import { removedWordIndexes } from "./format";
import { scrollTopToShow } from "./scrub";

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function TranscriptPanel({ project, version, head, seekSource, lockedReason }: {
  project: ProjectState;
  version: VersionRecord;
  head: Playhead;
  seekSource: (srcSec: number) => void;
  /** Why words cannot be fixed right now, for example while an older version is previewed. */
  lockedReason?: string;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const current = useRef(-1);
  const focusAfterPage = useRef(false);
  const [focus, setFocus] = useState(0);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [visited, setVisited] = useState(false);
  const [editingOn, setEditing] = useState(false);
  const editing = editingOn && !lockedReason;
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [done, setDone] = useState("");
  const { run, merge, busy } = useStudio();
  const { words } = project;
  const removed = useMemo(() => removedWordIndexes(words, project.cutRanges), [words, project.cutRanges]);
  async function fix(replacements: Array<{ index?: number; find?: string; replace: string }>) {
    const res = await api<{ project: ProjectState; changed?: number }>(
      "projects/" + encodeURIComponent(project.id) + "/transcript",
      "PATCH",
      { replacements },
    );
    merge(res.project);
    const n = res.changed ?? 0;
    setDone(n ? `Changed ${n} word${n === 1 ? "" : "s"}. Captions and notes use the new words.` : "No words matched.");
  }
  function save(index: number) {
    const value = draft.trim();
    setEditIndex(null);
    if (lockedReason || !value || value === words[index]?.word) return;
    void run(() => fix([{ index, replace: value }]));
  }
  const tokens = useMemo(() => words.map(w => normalize(w.word)), [words]);
  const term = normalize(query);
  const matches = useMemo(() => {
    if (!term) return [];
    const parts = term.split(" ");
    const found: number[] = [];
    tokens.forEach((word, i) => {
      if (word.includes(parts[0]) && parts.every((part, j) => tokens[i + j]?.includes(part))) found.push(i);
    });
    return found;
  }, [term, tokens]);
  function jump(delta: number) {
    if (!matches.length) return;
    const next = (cursor + delta + matches.length) % matches.length;
    setCursor(next);
    setVisited(true);
    seekSource(words[matches[next]].start);
  }
  const hit = matches[cursor] ?? -1;
  const first = term ? Math.max(0, hit - 12) : cursor * 120;
  const last = Math.min(words.length, term ? hit + term.split(" ").length + 18 : first + 120);
  const tabStop = focus >= first && focus < last ? focus : first;
  useLayoutEffect(() => {
    if (!focusAfterPage.current) return;
    focusAfterPage.current = false;
    pane.current?.querySelector<HTMLButtonElement>(`[data-word="${tabStop}"]`)?.focus();
  }, [tabStop, first]);
  useEffect(() => {
    let previous: HTMLElement | null = null;
    let lastIndex: number | undefined;
    const unsubscribe = head.subscribe(() => {
      let lo = 0, hi = words.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (words[mid].end <= head.source) lo = mid + 1;
        else hi = mid;
      }
      const index = words[lo]?.start <= head.source ? lo : -1;
      if (index === lastIndex) return;
      current.current = lastIndex = index;
      previous?.removeAttribute("aria-current");
      previous = pane.current?.querySelector<HTMLElement>(`[data-word="${index}"]`) ?? null;
      previous?.setAttribute("aria-current", "true");
      if (!head.playing || term || editing || index < 0 || pane.current?.contains(document.activeElement)) return;
      if (index < first || index >= last) setCursor(Math.floor(index / 120));
      else {
        // Scroll the side panel only. scrollIntoView would also move the page under the player.
        const panel = previous?.closest<HTMLElement>(".side-scroll");
        if (previous && panel) {
          panel.scrollTop = scrollTopToShow(panel.scrollTop, panel.getBoundingClientRect(), previous.getBoundingClientRect(), 32);
        }
      }
    });
    return () => {
      unsubscribe();
      previous?.removeAttribute("aria-current");
    };
  }, [head, words, first, last, editing, term, editIndex]);
  if (!words.length) return <p className="inset">No timed transcript yet. Install Whisper in Setup, then run a first cut.</p>;
  return (
    <div className="inset stack">
      <label><span className="wrap"><Search size={14} /> Search the transcript</span>
        <input type="search" value={query} placeholder="Find a word or phrase" onChange={e => { setQuery(e.target.value); setCursor(0); setVisited(false); }}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); jump(e.shiftKey ? -1 : visited ? 1 : 0); } }} />
      </label>
      {term ? <div className="between">
        <span aria-live="polite">{matches.length ? `${cursor + 1} of ${matches.length}` : "No matches"}</span>
        <div className="wrap">
          <button aria-label="Previous match" disabled={!matches.length} onClick={() => jump(-1)}><ChevronUp size={14} /></button>
          <button aria-label="Next match" disabled={!matches.length} onClick={() => jump(1)}><ChevronDown size={14} /></button>
          <button disabled={!matches.length} onClick={() => jump(0)}>Go to line</button>
        </div>
      </div> : words.length > 120 && <div className="between">
        <button disabled={!cursor} onClick={() => setCursor(cursor - 1)}>Earlier</button>
        <button onClick={() => {
          const i = Math.max(0, current.current);
          setCursor(Math.floor(i / 120));
          setFocus(i);
          requestAnimationFrame(() => pane.current?.querySelector(`[data-word="${i}"]`)?.scrollIntoView({ block: "nearest" }));
        }}>At playhead</button>
        <button disabled={last >= words.length} onClick={() => setCursor(cursor + 1)}>Later</button>
      </div>}
      <div className="between transcript-tools">
        <small>{removed.size ? "Struck-through words are cut." : "Click a word to jump to it."}</small>
        <button type="button" aria-pressed={editing} disabled={!!lockedReason} title={lockedReason}
          onClick={() => { setEditing(!editing); setEditIndex(null); setDone(""); }}>
          <PencilLine size={13} /> {editing ? "Done fixing" : "Fix words"}
        </button>
      </div>
      {lockedReason && <small role="status">{lockedReason}</small>}
      {editing && (
        <form className="replace-form" onSubmit={e => {
          e.preventDefault();
          if (find.trim() && replace.trim()) void run(() => fix([{ find: find.trim(), replace: replace.trim() }]));
        }}>
          <input aria-label="Word to replace" placeholder="Wrong word" value={find} onChange={e => setFind(e.target.value)} />
          <input aria-label="Replacement" placeholder="Right word" value={replace} onChange={e => setReplace(e.target.value)} />
          <button disabled={busy || !find.trim() || !replace.trim()}>Replace all</button>
        </form>
      )}
      {editing && <small>Click a word to correct it. Press Enter to save, Esc to cancel.</small>}
      {done && <small role="status">{done}</small>}
      {(!term || hit >= 0) && <div ref={pane} className={"transcript-words" + (editing ? " editing" : "")}>
        {words.slice(first, last).map((w, i) => {
          const index = first + i;
          const cut = removed.has(index);
          if (editing && editIndex === index) return (
            <input key={index} className="word-edit" autoFocus aria-label={`Correct “${w.word}”`} value={draft}
              size={Math.max(3, draft.length + 1)}
              onChange={e => setDraft(e.target.value)}
              onBlur={() => save(index)}
              onKeyDown={e => {
                if (e.key === "Enter") { e.preventDefault(); save(index); }
                if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditIndex(null); }
              }} />
          );
          return (
            <button key={index} data-word={index} tabIndex={index === tabStop ? 0 : -1}
              onFocus={() => setFocus(index)}
              onKeyDown={e => {
                const delta = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                if (!delta) return;
                e.preventDefault();
                e.stopPropagation();
                const next = index + delta;
                if (next < 0 || next >= words.length || (term && (next < first || next >= last))) return;
                focusAfterPage.current = true;
                if (!term) setCursor(Math.floor(next / 120));
                setFocus(next);
              }}
              className={cut ? "removed" : undefined}
              data-match={hit >= 0 && index >= hit && index < hit + term.split(" ").length}
              title={editing ? `Correct “${w.word}”` : cut ? `Cut from the edit · ${timecode(w.start)} in the original` : `Jump to ${timecode(recordTime(w.start, version))}`}
              onClick={() => {
                if (editing) { setEditIndex(index); setDraft(w.word); return; }
                seekSource(w.start);
              }}>{cut ? <del>{w.word}</del> : w.word}</button>
          );
        })}
      </div>}
    </div>
  );
}
