import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { ProjectState, VersionRecord } from "@vibe-edit/shared";
import { timecode } from "./studio";
import { recordTime } from "./timeline";

export function TranscriptPanel({
  project,
  version,
  currentSourceTime,
  seekSource,
}: {
  project: ProjectState;
  version: VersionRecord;
  currentSourceTime: number;
  seekSource: (srcSec: number) => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();

  const words = useMemo(() => {
    if (!q) return project.words;
    return project.words.filter((w) => w.word.toLowerCase().includes(q));
  }, [project.words, q]);

  if (!project.words.length) {
    return (
      <p className="inset">
        No timed transcript yet. Install Whisper (mlx-whisper or faster-whisper)
        in Set Up Free Tools, or try a sample project to preview clickable word
        navigation.
      </p>
    );
  }

  return (
    <div className="inset stack">
      <label>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Search size={13} /> Search transcript ({project.words.length} words)
        </span>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Jump to a spoken word..."
        />
      </label>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 4,
          lineHeight: 1.7,
        }}
      >
        {words.map((w, i) => {
          const active =
            currentSourceTime >= w.start - 0.08 &&
            currentSourceTime <= w.end + 0.08;
          return (
            <button
              key={`${w.start}-${i}`}
              type="button"
              aria-pressed={active}
              title={`Jump to ${timecode(recordTime(w.start, version))}`}
              onClick={() => seekSource(w.start)}
              style={{
                padding: "3px 7px",
                fontSize: 12,
                fontWeight: active ? 620 : 480,
              }}
            >
              {w.word}
            </button>
          );
        })}
      </div>
    </div>
  );
}
