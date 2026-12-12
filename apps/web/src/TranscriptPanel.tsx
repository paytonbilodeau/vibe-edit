import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Search } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { timecode } from "./studio";
import { recordTime } from "./timeline";

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function TranscriptPanel({ project, version, currentSourceTime, seekSource }: {
  project: ProjectState;
  version: VersionRecord;
  currentSourceTime: number;
  seekSource: (srcSec: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [visited, setVisited] = useState(false);
  const { words } = project;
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
  if (!words.length) return <p className="inset">No timed transcript yet. Install Whisper in Setup, then run a first cut.</p>;
  function jump(delta: number) {
    if (!matches.length) return;
    const next = (cursor + delta + matches.length) % matches.length;
    setCursor(next);
    setVisited(true);
    seekSource(words[matches[next]].start);
  }
  const hit = matches[cursor] ?? -1;
  const first = term ? Math.max(0, hit - 12) : cursor * 120;
  const playingIndex = words.findIndex(w => w.start <= currentSourceTime && currentSourceTime < w.end);
  const last = term ? hit + term.split(" ").length + 18 : first + 120;
  return (
    <div className="inset stack">
      <label><span className="wrap"><Search size={14} /> Search words or a phrase</span>
        <input type="search" value={query} placeholder="Find a take…" onChange={e => { setQuery(e.target.value); setCursor(0); setVisited(false); }}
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
        <button disabled={playingIndex < 0 || (playingIndex >= first && playingIndex < last)}
          onClick={() => setCursor(Math.floor(playingIndex / 120))}>At playhead</button>
        <button disabled={last >= words.length} onClick={() => setCursor(cursor + 1)}>Later</button>
      </div>}
      {(!term || hit >= 0) && <div className="transcript-words">
        {words.slice(first, last).map((w, i) => (
          <button key={first + i} aria-pressed={w.start <= currentSourceTime && currentSourceTime < w.end}
            data-match={hit >= 0 && i + first >= hit && i + first < hit + term.split(" ").length}
            title={`Jump to ${timecode(recordTime(w.start, version))}`} onClick={() => seekSource(w.start)}>{w.word}</button>
        ))}
      </div>}
    </div>
  );
}
