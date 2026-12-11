import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Upload,
  Circle,
  Square,
  Pencil,
  ArrowUpRight,
  MapPin,
  Undo2,
  Trash2,
  Copy,
  Check,
  Download,
  Sun,
  Moon,
  Sparkles,
  FileText,
  Columns,
  ShieldCheck,
  Plus,
  X,
  SlidersHorizontal,
  Film,
  Image as ImageIcon,
  BookOpen,
} from "lucide-react";

const CATEGORIES = [
  { id: "cut", label: "Cut / Breath", color: "#72DFA5" },
  { id: "pacing", label: "Pacing", color: "#81B58C" },
  { id: "audio", label: "Audio", color: "#38BDF8" },
  { id: "color", label: "Color", color: "#F59E0B" },
  { id: "motion", label: "Motion Graphic", color: "#3F7F5E" },
  { id: "caption", label: "Caption", color: "#FB7185" },
  { id: "style", label: "Style Drift", color: "#A78BFA" },
  { id: "other", label: "Other", color: "#94A3B8" },
];

const DRAW_TOOLS = [
  { id: "circle", label: "Circle", shortcut: "C", icon: Circle },
  { id: "freehand", label: "Draw", shortcut: "P", icon: Pencil },
  { id: "box", label: "Box", shortcut: "B", icon: Square },
  { id: "arrow", label: "Arrow", shortcut: "A", icon: ArrowUpRight },
  { id: "point", label: "Pin", shortcut: "M", icon: MapPin },
];

const SPEEDS = [1, 1.5, 2, 3];

const MARK_COLORS = ["#72DFA5", "#FF4D4D", "#FBBF24", "#FFFFFF"];

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "00:00.0";
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10);
  return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenths}`;
}

function parseSrtOrTranscript(raw) {
  const text = (raw || "").trim();
  if (!text) return [];
  const entries = [];
  const srtBlocks = text.split(/\r?\n\r?\n+/);
  const tsRegex =
    /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  for (const block of srtBlocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const tsLineIdx = lines.findIndex((l) => tsRegex.test(l));
    if (tsLineIdx !== -1) {
      const m = lines[tsLineIdx].match(tsRegex);
      if (m) {
        const start =
          Number(m[1]) * 3600 +
          Number(m[2]) * 60 +
          Number(m[3]) +
          Number(m[4].padEnd(3, "0")) / 1000;
        const end =
          Number(m[5]) * 3600 +
          Number(m[6]) * 60 +
          Number(m[7]) +
          Number(m[8].padEnd(3, "0")) / 1000;
        const spoken = lines
          .slice(tsLineIdx + 1)
          .join(" ")
          .replace(/<[^>]+>/g, "")
          .trim();
        if (spoken) entries.push({ start, end, text: spoken });
      }
    }
  }
  if (entries.length > 0) return entries;

  // Fallback for [MM:SS] or MM:SS timestamped lines
  const lineRegex = /^\[?(\d{1,2}):(\d{2})(?:\.(\d{1,2}))?\]?\s*[-:]?\s*(.+)$/;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(lineRegex);
    if (m) {
      const start = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
      entries.push({ start, end: start + 4, text: m[4].trim() });
    }
  }
  for (let i = 0; i < entries.length - 1; i++) {
    entries[i].end = Math.max(entries[i].start + 0.5, entries[i + 1].start);
  }
  return entries;
}

function findQuoteAtTime(entries, sec) {
  if (!entries.length) return "";
  const exact = entries.find((e) => sec >= e.start - 0.35 && sec <= e.end + 0.35);
  if (exact) return exact.text;
  let closest = entries[0];
  let bestDist = Math.abs(sec - entries[0].start);
  for (const e of entries) {
    const d = Math.min(Math.abs(sec - e.start), Math.abs(sec - e.end));
    if (d < bestDist) {
      bestDist = d;
      closest = e;
    }
  }
  return bestDist <= 3.5 ? closest.text : "";
}

function describeMark(mark) {
  if (!mark.points || !mark.points.length) return mark.kind;
  if (mark.kind === "point") {
    const p = mark.points[0];
    return `pin at (x=${p.x.toFixed(2)}, y=${p.y.toFixed(2)})`;
  }
  if (mark.kind === "arrow" && mark.points.length >= 2) {
    const a = mark.points[0];
    const b = mark.points[mark.points.length - 1];
    return `arrow from (${a.x.toFixed(2)}, ${a.y.toFixed(2)}) to (${b.x.toFixed(2)}, ${b.y.toFixed(2)})`;
  }
  const xs = mark.points.map((p) => p.x);
  const ys = mark.points.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const w = Math.max(0.02, maxX - minX);
  const h = Math.max(0.02, maxY - minY);
  return `${mark.kind} around center (${cx.toFixed(2)}, ${cy.toFixed(2)}), region w=${w.toFixed(2)} h=${h.toFixed(2)}`;
}

function drawMarkOnContext(ctx, mark, width, height) {
  if (!mark.points || !mark.points.length) return;
  ctx.save();
  ctx.strokeStyle = mark.color || "#72DFA5";
  ctx.fillStyle = mark.color || "#72DFA5";
  ctx.lineWidth = Math.max(2.5, width * 0.0045);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.shadowColor = "rgba(0,0,0,0.65)";
  ctx.shadowBlur = 6;

  if (mark.kind === "freehand") {
    ctx.beginPath();
    mark.points.forEach((pt, idx) => {
      const px = pt.x * width;
      const py = pt.y * height;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();
  } else if (mark.kind === "circle" && mark.points.length >= 2) {
    const a = mark.points[0];
    const b = mark.points[mark.points.length - 1];
    const cx = ((a.x + b.x) / 2) * width;
    const cy = ((a.y + b.y) / 2) * height;
    const rx = Math.max(6, (Math.abs(b.x - a.x) / 2) * width);
    const ry = Math.max(6, (Math.abs(b.y - a.y) / 2) * height);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (mark.kind === "box" && mark.points.length >= 2) {
    const a = mark.points[0];
    const b = mark.points[mark.points.length - 1];
    const x = Math.min(a.x, b.x) * width;
    const y = Math.min(a.y, b.y) * height;
    const w = Math.abs(b.x - a.x) * width;
    const h = Math.abs(b.y - a.y) * height;
    ctx.strokeRect(x, y, w, h);
  } else if (mark.kind === "arrow" && mark.points.length >= 2) {
    const a = mark.points[0];
    const b = mark.points[mark.points.length - 1];
    const x1 = a.x * width;
    const y1 = a.y * height;
    const x2 = b.x * width;
    const y2 = b.y * height;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const headLen = Math.max(12, width * 0.02);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.stroke();
  } else if (mark.kind === "point") {
    const p = mark.points[0];
    const x = p.x * width;
    const y = p.y * height;
    const r = Math.max(6, width * 0.009);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, r * 2.1, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

// Claude artifact downloads capability. Resolves to null outside Claude (or when
// the viewer cannot save), in which case a standard anchor download is used.
let claudeDownloadsPromise = null;
function isInsideClaudeArtifactHost() {
  try {
    return Boolean(typeof window !== "undefined" && window.claude && typeof window.claude.use === "function");
  } catch {
    return false;
  }
}

function getClaudeDownloads() {
  if (!claudeDownloadsPromise) {
    try {
      const host = typeof window !== "undefined" ? window.claude : null;
      claudeDownloadsPromise =
        host && typeof host.use === "function"
          ? Promise.resolve(host.use("downloads")).catch(() => null)
          : Promise.resolve(null);
    } catch {
      claudeDownloadsPromise = Promise.resolve(null);
    }
  }
  return claudeDownloadsPromise;
}

function dataUrlToBytes(dataUrl) {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function anchorDownload(href, filename) {
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  a.click();
}

async function saveViaClaudeOrAnchor(filename, data, makeHref) {
  const downloads = await getClaudeDownloads();
  if (downloads) {
    try {
      await downloads.save({ filename, data });
      return "saved";
    } catch (err) {
      return (err && err.code) || "unavailable";
    }
  }
  if (isInsideClaudeArtifactHost()) {
    return "unavailable";
  }
  const { href, revoke } = makeHref();
  anchorDownload(href, filename);
  if (revoke) setTimeout(revoke, 1000);
  return "anchor";
}

function VibeEditMark({ dark }) {
  const gradId = dark ? "ve-mark-dark" : "ve-mark-light";
  return (
    <svg viewBox="0 0 512 512" className="w-7 h-7 shrink-0" aria-label="Vibe Edit">
      <defs>
        {dark ? (
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="304">
            <stop offset="0" stopColor="#0F583D" />
            <stop offset="0.18" stopColor="#2C6B54" />
            <stop offset="0.45" stopColor="#81B58C" />
            <stop offset="0.78" stopColor="#DDE5E1" />
            <stop offset="1" stopColor="#F2F0EF" />
          </linearGradient>
        ) : (
          <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="304">
            <stop offset="0" stopColor="#0F583D" />
            <stop offset="0.5" stopColor="#20634A" />
            <stop offset="1" stopColor="#4D816E" />
          </linearGradient>
        )}
      </defs>
      <g transform="translate(90 112.64) scale(0.9432)">
        <path d="M0 0 H68.00 L115.52 125.05 L163.04 0 H231.04 L115.52 304.00 Z" fill={`url(#${gradId})`} />
        <path d="M254.57 0.00 H352.00 V74.00 H226.45 Z" fill={`url(#${gradId})`} />
        <path d="M210.87 115.00 H316.00 V189.00 H182.75 Z" fill={`url(#${gradId})`} />
        <path d="M167.17 230.00 H352.00 V304.00 H139.05 Z" fill={`url(#${gradId})`} />
      </g>
    </svg>
  );
}

const SAMPLE_SRT = `1
00:00:00,000 --> 00:00:03,200
Most AI video editors drop a sloppy cut and force you to start over.

2
00:00:03,200 --> 00:00:06,800
Instead, pause right where the pacing dips, circle the exact spot,

3
00:00:06,800 --> 00:00:10,500
and hand Claude one clean list of timestamped fixes with permanent rules.`;

export default function VibeEditFeedback() {
  // Read the saved theme before the first paint so light-mode users never see a dark flash
  const [dark, setDark] = useState(() => {
    try {
      return window.localStorage.getItem("vibe-edit-feedback-theme") !== "light";
    } catch {
      return true; // Sandbox may block storage; keep default dark
    }
  });
  const [videoUrl, setVideoUrl] = useState(null);
  const [videoName, setVideoName] = useState("");
  const [compareUrl, setCompareUrl] = useState(null);
  const [compareName, setCompareName] = useState("");
  const [compareMode, setCompareMode] = useState(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [videoMeta, setVideoMeta] = useState({ width: 1920, height: 1080 });

  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [transcriptRaw, setTranscriptRaw] = useState("");
  const transcriptEntries = useMemo(() => parseSrtOrTranscript(transcriptRaw), [transcriptRaw]);

  // Drawing state
  const [drawEnabled, setDrawEnabled] = useState(false);
  const [activeTool, setActiveTool] = useState("circle");
  const [activeColor, setActiveColor] = useState("#72DFA5");
  const [draftMarks, setDraftMarks] = useState([]);
  const [isDrawing, setIsDrawing] = useState(false);

  // Composer state
  const [noteText, setNoteText] = useState("");
  const [noteCategory, setNoteCategory] = useState("motion");
  const [rangeEndSec, setRangeEndSec] = useState(null);
  const [bikeOpen, setBikeOpen] = useState(false);
  const [bikeFailed, setBikeFailed] = useState("");
  const [bikeWhy, setBikeWhy] = useState("");
  const [bikeRule, setBikeRule] = useState("");
  const [projectGoal, setProjectGoal] = useState("Clean cut, tight pacing, zero visual clutter");

  // Stored notes & UI feedback
  const [notes, setNotes] = useState([]);
  const [activePromptTab, setActivePromptTab] = useState("feedback");
  const [copiedId, setCopiedId] = useState(null);
  const [demoLoading, setDemoLoading] = useState(false);
  const [statusToast, setStatusToast] = useState(null);
  const [lightboxImage, setLightboxImage] = useState(null);

  const videoRef = useRef(null);
  const compareVideoRef = useRef(null);
  const canvasRef = useRef(null);
  const noteInputRef = useRef(null);

  // Keep the page background behind the app in step with the theme (no dark edges on overscroll in light mode)
  useEffect(() => {
    try {
      document.documentElement.style.backgroundColor = dark ? "#000000" : "#F2F0EF";
    } catch {
      // Ignore
    }
  }, [dark]);

  const toggleTheme = () => {
    setDark((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("vibe-edit-feedback-theme", next ? "dark" : "light");
      } catch {
        // Ignore in sandbox
      }
      return next;
    });
  };

  // Redraw overlay canvas whenever draftMarks change or resize occurs
  const redrawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const mark of draftMarks) {
      drawMarkOnContext(ctx, mark, canvas.width, canvas.height);
    }
  }, [draftMarks]);

  useEffect(() => {
    redrawCanvas();
  }, [redrawCanvas, videoUrl, compareMode]);

  useEffect(() => {
    const onResize = () => redrawCanvas();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [redrawCanvas]);

  const syncCompare = useCallback((time, shouldPlay) => {
    const cv = compareVideoRef.current;
    if (!cv) return;
    if (Math.abs(cv.currentTime - time) > 0.12) {
      cv.currentTime = Math.min(cv.duration || time, Math.max(0, time));
    }
    cv.playbackRate = playbackRate;
    if (shouldPlay && cv.paused) {
      cv.play().catch(() => {});
    } else if (!shouldPlay && !cv.paused) {
      cv.pause();
    }
  }, [playbackRate]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || !videoUrl) return;
    if (v.paused) {
      setDrawEnabled(false);
      v.playbackRate = playbackRate;
      v.play().catch(() => {});
      syncCompare(v.currentTime, true);
    } else {
      v.pause();
      syncCompare(v.currentTime, false);
    }
  }, [videoUrl, playbackRate, syncCompare]);

  const seekTo = useCallback(
    (sec) => {
      const v = videoRef.current;
      if (!v) return;
      const clamped = Math.max(0, Math.min(duration || 0, sec));
      v.currentTime = clamped;
      setCurrentTime(clamped);
      syncCompare(clamped, !v.paused);
    },
    [duration, syncCompare]
  );

  const stepFrame = useCallback(
    (deltaFrames) => {
      const v = videoRef.current;
      if (!v) return;
      if (!v.paused) {
        v.pause();
        syncCompare(v.currentTime, false);
      }
      seekTo(v.currentTime + deltaFrames / 30);
    },
    [seekTo, syncCompare]
  );

  const setSpeed = (rate) => {
    setPlaybackRate(rate);
    if (videoRef.current) videoRef.current.playbackRate = rate;
    if (compareVideoRef.current) compareVideoRef.current.playbackRate = rate;
  };

  // Keyboard shortcuts when not typing in an input
  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "," || e.key === "[") {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.key === "." || e.key === "]") {
        e.preventDefault();
        stepFrame(1);
      } else if (e.key === "j" || e.key === "J") {
        seekTo(currentTime - 5);
      } else if (e.key === "l" || e.key === "L") {
        seekTo(currentTime + 5);
      } else if (e.key === "c" || e.key === "C") {
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        setDrawEnabled(true);
        setActiveTool("circle");
      } else if (e.key === "p" || e.key === "P") {
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        setDrawEnabled(true);
        setActiveTool("freehand");
      } else if (e.key === "b" || e.key === "B") {
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        setDrawEnabled(true);
        setActiveTool("box");
      } else if (e.key === "a" || e.key === "A") {
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        setDrawEnabled(true);
        setActiveTool("arrow");
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        noteInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [togglePlay, stepFrame, seekTo, currentTime]);

  const handleVideoFile = (file, isCompare = false) => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    if (isCompare) {
      if (compareUrl) URL.revokeObjectURL(compareUrl);
      setCompareUrl(url);
      setCompareName(file.name);
      setCompareMode(true);
    } else {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      setVideoUrl(url);
      setVideoName(file.name);
      setCurrentTime(0);
      setDraftMarks([]);
      setRangeEndSec(null);
    }
  };

  // Generate a quick synthetic 10s sample video right in the browser for Claude Explore visitors
  const loadDemoSession = async () => {
    if (demoLoading) return;
    setDemoLoading(true);
    try {
      const off = document.createElement("canvas");
      off.width = 960;
      off.height = 540;
      const ctx = off.getContext("2d");
      const stream = off.captureStream(30);
      const mime = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
        ? "video/webm;codecs=vp9"
        : "video/webm";
      const rec = new MediaRecorder(stream, { mimeType: mime });
      const chunks = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      const done = new Promise((resolve) => {
        rec.onstop = () => resolve(new Blob(chunks, { type: "video/webm" }));
      });
      rec.start();
      const totalFrames = 120; // ~4 seconds quick render
      for (let f = 0; f < totalFrames; f++) {
        const t = f / 30;
        ctx.fillStyle = "#080A09";
        ctx.fillRect(0, 0, 960, 540);
        // Subtle green radial stage
        const grad = ctx.createRadialGradient(480, 270, 40, 480, 270, 420);
        grad.addColorStop(0, "rgba(15, 88, 61, 0.34)");
        grad.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, 960, 540);

        // Simulated speaker card + graphic card
        ctx.fillStyle = "#161918";
        ctx.strokeStyle = "#2E4C3E";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(70, 86, 460, 340, 18);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = "#F2F0EF";
        ctx.font = "600 26px system-ui, sans-serif";
        ctx.fillText("AI Edit Draft · v1", 104, 146);
        ctx.fillStyle = "#81B58C";
        ctx.font = "500 17px monospace";
        ctx.fillText(`TIMECODE  ${formatTime(t)}`, 104, 184);

        // Simulated graphic card with intentional placement flaw to critique
        const slideX = 570 + Math.sin(t * 2) * 14;
        ctx.fillStyle = "#111614";
        ctx.strokeStyle = "#72DFA5";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(slideX, 110, 320, 210, 14);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = "#72DFA5";
        ctx.font = "700 44px system-ui, sans-serif";
        ctx.fillText("3.9x", slideX + 28, 192);
        ctx.fillStyle = "#C7D2CE";
        ctx.font = "500 18px system-ui, sans-serif";
        ctx.fillText("Faster render pass", slideX + 28, 228);

        // Simulated bottom caption too close to bottom edge (great example feedback!)
        ctx.fillStyle = "rgba(0,0,0,0.72)";
        ctx.fillRect(210, 474, 540, 48);
        ctx.fillStyle = "#FFFFFF";
        ctx.font = "600 20px system-ui, sans-serif";
        ctx.fillText("Instead, pause right where the pacing dips", 260, 505);

        await new Promise((r) => setTimeout(r, 16));
      }
      rec.stop();
      const blob = await done;
      const url = URL.createObjectURL(blob);
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      setVideoUrl(url);
      setVideoName("sample-ai-edit-v1.webm");
      setTranscriptRaw(SAMPLE_SRT);
      const initialMarks = [
        {
          id: "m1",
          kind: "circle",
          color: "#72DFA5",
          points: [
            { x: 0.58, y: 0.19 },
            { x: 0.94, y: 0.61 },
          ],
        },
      ];
      setDraftMarks(initialMarks);
      setNotes([
        {
          id: "demo-1",
          timestampSec: 0.6,
          endTimestampSec: null,
          spokenQuote: "Most AI video editors drop a sloppy cut and force you to start over.",
          category: "motion",
          text: "Hold the 3.9x stat card 0.8s longer and stop the idle horizontal drift.",
          marks: initialMarks,
          annotatedPng: null,
          bikeMethod: {
            whatFailed: "Stat card drifted sideways while speaker was mid-clause",
            whyItHurts: "Pulls eye away from the number before viewer finishes reading it",
            invariantRule: "Never animate idle float on data cards while a key stat is being read.",
          },
          promotedToRule: true,
        },
        {
          id: "demo-2",
          timestampSec: 1.5,
          endTimestampSec: null,
          spokenQuote: "Instead, pause right where the pacing dips, circle the exact spot,",
          category: "caption",
          text: "Lift bottom captions up into the safe zone by 64px so platform bars do not cover them.",
          marks: [
            {
              id: "m2",
              kind: "box",
              color: "#FBBF24",
              points: [
                { x: 0.21, y: 0.86 },
                { x: 0.79, y: 0.97 },
              ],
            },
          ],
          annotatedPng: null,
          bikeMethod: null,
          promotedToRule: false,
        },
      ]);
    } catch {
      // Fallback if MediaRecorder is unavailable
      setTranscriptRaw(SAMPLE_SRT);
    } finally {
      setDemoLoading(false);
    }
  };

  // Capture current paused frame + marks as PNG dataURL
  const captureAnnotatedFrame = useCallback(() => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    try {
      const off = document.createElement("canvas");
      const maxW = 1280;
      const scale = Math.min(1, maxW / v.videoWidth);
      off.width = Math.round(v.videoWidth * scale);
      off.height = Math.round(v.videoHeight * scale);
      const ctx = off.getContext("2d");
      ctx.drawImage(v, 0, 0, off.width, off.height);
      for (const mark of draftMarks) {
        drawMarkOnContext(ctx, mark, off.width, off.height);
      }
      // Subtle timecode stamp in corner for AI vision clarity
      ctx.fillStyle = "rgba(0, 0, 0, 0.78)";
      ctx.fillRect(14, 14, 128, 30);
      ctx.fillStyle = "#72DFA5";
      ctx.font = "600 14px ui-monospace, SFMono-Regular, monospace";
      ctx.fillText(formatTime(currentTime), 24, 34);
      return off.toDataURL("image/png");
    } catch {
      return null;
    }
  }, [draftMarks, currentTime]);

  const getNormalizedPoint = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  };

  const handleCanvasPointerDown = (e) => {
    if (!drawEnabled || !videoUrl) return;
    e.preventDefault();
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
      syncCompare(videoRef.current.currentTime, false);
    }
    const pt = getNormalizedPoint(e);
    const id = `mark-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newMark = {
      id,
      kind: activeTool,
      color: activeColor,
      points: activeTool === "point" ? [pt] : [pt, pt],
    };
    setDraftMarks((prev) => [...prev, newMark]);
    if (activeTool !== "point") {
      setIsDrawing(true);
    }
  };

  const handleCanvasPointerMove = (e) => {
    if (!isDrawing || !drawEnabled) return;
    const pt = getNormalizedPoint(e);
    setDraftMarks((prev) => {
      if (!prev.length) return prev;
      const copy = [...prev];
      const last = { ...copy[copy.length - 1] };
      if (last.kind === "freehand") {
        last.points = [...last.points, pt];
      } else {
        last.points = [last.points[0], pt];
      }
      copy[copy.length - 1] = last;
      return copy;
    });
  };

  const handleCanvasPointerUp = () => {
    if (isDrawing) setIsDrawing(false);
  };

  const currentQuote = useMemo(
    () => findQuoteAtTime(transcriptEntries, currentTime),
    [transcriptEntries, currentTime]
  );

  const addNote = () => {
    const trimmed = noteText.trim();
    if (!trimmed && draftMarks.length === 0) return;
    const png = draftMarks.length > 0 ? captureAnnotatedFrame() : null;
    const bike =
      bikeOpen && (bikeFailed.trim() || bikeWhy.trim() || bikeRule.trim())
        ? {
            whatFailed: bikeFailed.trim() || trimmed,
            whyItHurts: bikeWhy.trim() || "Breaks viewer attention or polish.",
            invariantRule: bikeRule.trim() || trimmed,
          }
        : null;

    const entry = {
      id: `note-${Date.now()}`,
      timestampSec: Number(currentTime.toFixed(2)),
      endTimestampSec:
        rangeEndSec !== null && rangeEndSec > currentTime + 0.1
          ? Number(rangeEndSec.toFixed(2))
          : null,
      spokenQuote: currentQuote || undefined,
      category: noteCategory,
      text: trimmed || "See circled area on frame.",
      marks: draftMarks,
      annotatedPng: png,
      bikeMethod: bike,
      promotedToRule: Boolean(bike && bike.invariantRule),
      createdAt: new Date().toISOString(),
    };

    setNotes((prev) => [...prev, entry].sort((a, b) => a.timestampSec - b.timestampSec));
    setNoteText("");
    setDraftMarks([]);
    setRangeEndSec(null);
    setBikeFailed("");
    setBikeWhy("");
    setBikeRule("");
    setBikeOpen(false);
    setDrawEnabled(false);
  };

  const removeNote = (id) => {
    setNotes((prev) => prev.filter((n) => n.id !== id));
  };

  const togglePromoteRule = (id) => {
    setNotes((prev) =>
      prev.map((n) => (n.id === id ? { ...n, promotedToRule: !n.promotedToRule } : n))
    );
  };

  const jumpToNote = (note) => {
    seekTo(note.timestampSec);
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
    setDraftMarks(note.marks || []);
  };

  // Resolve Claude downloads capability early so clicks save immediately
  useEffect(() => {
    getClaudeDownloads();
  }, []);

  const flashToast = (msg) => {
    setStatusToast(msg);
    setTimeout(() => setStatusToast((curr) => (curr === msg ? null : curr)), 2600);
  };

  const downloadPng = async (dataUrl, filename) => {
    if (!dataUrl) return;
    const bytes = dataUrlToBytes(dataUrl);
    const outcome = await saveViaClaudeOrAnchor(filename, bytes, () => ({ href: dataUrl }));
    if (outcome === "saved" || outcome === "anchor") {
      flashToast(`Saved ${filename}`);
      return;
    }
    // The viewer cancelled the save dialog, or one is already open: respect that, no fallback
    if (outcome === "declined" || outcome === "rate_limited") return;
    // External Claude Explore viewer blocks downloads: try image clipboard, and always open copyable lightbox
    try {
      if (navigator.clipboard && window.ClipboardItem) {
        const blob = new Blob([bytes], { type: "image/png" });
        await navigator.clipboard.write([new window.ClipboardItem({ "image/png": blob })]);
        flashToast("Annotated frame copied to clipboard (paste into Claude)");
        return;
      }
    } catch {
      // Fallback to interactive lightbox preview below
    }
    setLightboxImage({ dataUrl, filename });
  };

  const downloadJsonExport = async () => {
    const payload = {
      tool: "Vibe Edit Feedback",
      schemaVersion: "1.0.0",
      exportedAt: new Date().toISOString(),
      video: {
        name: videoName || "untitled-video",
        durationSec: Number(duration.toFixed(2)),
        width: videoMeta.width,
        height: videoMeta.height,
        goal: projectGoal,
      },
      notes: notes.map((n) => ({
        id: n.id,
        timestampSec: n.timestampSec,
        endTimestampSec: n.endTimestampSec,
        spokenQuote: n.spokenQuote,
        category: n.category,
        text: n.text,
        marks: n.marks,
        bikeMethod: n.bikeMethod,
        promotedToRule: n.promotedToRule,
      })),
    };
    const json = JSON.stringify(payload, null, 2);
    const filename = `${(videoName || "vibe-edit").replace(/\.[^.]+$/, "")}-feedback.json`;
    const outcome = await saveViaClaudeOrAnchor(filename, json, () => {
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      return { href: url, revoke: () => URL.revokeObjectURL(url) };
    });
    if (outcome === "saved" || outcome === "anchor") {
      flashToast(`Saved ${filename}`);
      return;
    }
    // The viewer cancelled the save dialog, or one is already open: respect that, no fallback
    if (outcome === "declined" || outcome === "rate_limited") return;
    // External Claude Explore viewer blocks downloads: copy JSON straight to clipboard instead of dead click
    await copyText(json, "json");
    flashToast("Downloads restricted in shared viewer: JSON copied to clipboard");
  };

  const masterFeedbackPrompt = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const header = [
      `# Video Revision Brief: ${videoName || "Current Cut"}`,
      `Date: ${today}`,
      `Resolution: ${videoMeta.width}x${videoMeta.height} | Duration: ${formatTime(duration)}`,
      `Target Outcome: ${projectGoal}`,
      "",
      "Apply every timestamped fix below in one pass. Keep cuts single-pass so audio never drifts, inspect changed beats before finishing, and report what changed at each timestamp.",
      "",
      "## Timestamped Changes",
    ];
    if (!notes.length) {
      header.push("- (Pause the video and add notes on the left to build this brief.)");
    } else {
      notes.forEach((n, idx) => {
        const span = n.endTimestampSec
          ? `${formatTime(n.timestampSec)} -> ${formatTime(n.endTimestampSec)}`
          : formatTime(n.timestampSec);
        header.push(`${idx + 1}. **[${span}] [${n.category.toUpperCase()}]** ${n.text}`);
        if (n.spokenQuote) {
          header.push(`   - Spoken line: "${n.spokenQuote}"`);
        }
        if (n.marks && n.marks.length > 0) {
          header.push(
            `   - Screen markup (${n.marks.length}): ${n.marks.map(describeMark).join("; ")}`
          );
          if (n.annotatedPng) {
            header.push(`   - Annotated frame attached: note-${idx + 1}-${formatTime(n.timestampSec).replace(/[:.]/g, "-")}.png`);
          }
        }
        if (n.bikeMethod) {
          header.push(`   - Root cause: ${n.bikeMethod.whatFailed} -> ${n.bikeMethod.whyItHurts}`);
        }
      });
    }

    const rules = notes.filter((n) => n.promotedToRule);
    if (rules.length > 0) {
      header.push("", "## Permanent Rules to Save (Learning Pass)");
      rules.forEach((r) => {
        const ruleText = r.bikeMethod?.invariantRule || r.text;
        header.push(`- [${today}] ${ruleText}`);
      });
    }
    return header.join("\n");
  }, [notes, videoName, videoMeta, duration, projectGoal]);

  const learningPassPrompt = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const rules = notes.filter((n) => n.promotedToRule);
    const lines = [
      `# Learning Pass: Update Editing Skill & Rules (${today})`,
      "",
      "Update our editing `rules.md` / `SKILL.md` using the Bike Method (what failed, why it hurt the viewer, and the permanent rule so the same mistake never repeats):",
      "",
    ];
    if (!rules.length) {
      lines.push("- Mark any note with the shield icon (Promote to Rule) to include it in this learning pass.");
    } else {
      rules.forEach((r, i) => {
        lines.push(`${i + 1}. **Rule:** ${r.bikeMethod?.invariantRule || r.text}`);
        if (r.bikeMethod?.whatFailed) lines.push(`   - Observed failure: ${r.bikeMethod.whatFailed}`);
        if (r.bikeMethod?.whyItHurts) lines.push(`   - Viewer impact: ${r.bikeMethod.whyItHurts}`);
        lines.push(`   - Triggered at: ${formatTime(r.timestampSec)} (${r.category})`);
      });
    }
    lines.push(
      "",
      "Keep each rule concise, testable, and specific. Do not add vague taste adjectives."
    );
    return lines.join("\n");
  }, [notes]);

  const copyText = async (text, id) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopiedId(id);
    setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
  };

  // Surface tokens aligned with locked Vibe Edit brand palette
  const t = dark
    ? {
        page: "bg-[#000000] text-[#F2F0EF]",
        surface: "bg-[#111312] border-[#252525]",
        surfaceAlt: "bg-[#181B1A] border-[#2A2D2B]",
        muted: "text-[#9CA8A1]",
        chip: "bg-[#1C211F] text-[#D7E3DC] border-[#2C3531] hover:border-[#3F7F5E]",
        input: "bg-[#0B0D0C] border-[#2A2D2B] text-[#F2F0EF] placeholder-[#6B7670] focus:border-[#72DFA5]",
        accentBtn: "bg-[#0F583D] hover:bg-[#176E4E] text-[#F2F0EF]",
        mintText: "text-[#72DFA5]",
        timeBadge: "bg-[#0F583D]/25 text-[#72DFA5] border-[#3F7F5E]/40",
        markCount: "text-[#81B58C]",
        swatchIdle: "border-white/30 opacity-75",
      }
    : {
        page: "bg-[#F2F0EF] text-[#141715]",
        surface: "bg-[#FFFFFF] border-[#DDD9D5]",
        surfaceAlt: "bg-[#F7F6F5] border-[#E3DFDB]",
        muted: "text-[#58635D]",
        chip: "bg-[#F2F0EF] text-[#1F2723] border-[#D7D2CE] hover:border-[#0F583D]",
        input: "bg-[#FFFFFF] border-[#D4CFCB] text-[#141715] placeholder-[#8A938E] focus:border-[#0F583D]",
        accentBtn: "bg-[#0F583D] hover:bg-[#0B4530] text-[#FFFFFF]",
        mintText: "text-[#0F583D]",
        timeBadge: "bg-[#0F583D]/12 text-[#0F583D] border-[#0F583D]/25",
        markCount: "text-[#3F7F5E]",
        swatchIdle: "border-[#B8B2AD] opacity-90",
      };

  const activePromptText =
    activePromptTab === "feedback" ? masterFeedbackPrompt : learningPassPrompt;

  return (
    <div className={`min-h-screen ${t.page} font-sans antialiased transition-colors duration-200`}>
      {/* Top Bar */}
      <header className={`sticky top-0 z-30 border-b ${t.surface} backdrop-blur-md bg-opacity-95`}>
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <VibeEditMark dark={dark} />
            <div className="flex items-baseline gap-2 truncate">
              <span className="font-semibold tracking-tight text-base">Vibe Edit Feedback</span>
              <span className={`text-xs hidden sm:inline ${t.muted}`}>
                Pause · Circle · Copy Prompt
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {videoUrl && (
              <label
                className={`cursor-pointer inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition active:scale-[0.97] ${t.chip}`}
                title="Load a second version (v2) to compare side by side"
              >
                <Columns className="w-3.5 h-3.5" />
                <span>{compareUrl ? "Swap v2" : "Compare v2"}</span>
                <input
                  type="file"
                  accept="video/*"
                  className="hidden"
                  onChange={(e) => handleVideoFile(e.target.files?.[0], true)}
                />
              </label>
            )}

            {compareUrl && (
              <button
                onClick={() => setCompareMode((m) => !m)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition active:scale-[0.97] ${
                  compareMode ? t.accentBtn : t.chip
                }`}
              >
                <Columns className="w-3.5 h-3.5" />
                <span>{compareMode ? "Side by Side: On" : "Side by Side"}</span>
              </button>
            )}

            <button
              onClick={() => setTranscriptOpen((o) => !o)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition active:scale-[0.97] ${
                transcriptEntries.length > 0 ? t.accentBtn : t.chip
              }`}
              title="Paste SRT or transcript to auto-quote the exact spoken line at each timestamp"
            >
              <FileText className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">
                {transcriptEntries.length > 0 ? `SRT (${transcriptEntries.length})` : "Add SRT"}
              </span>
            </button>

            <button
              onClick={toggleTheme}
              className={`p-2 rounded-lg border transition active:scale-[0.97] ${t.chip}`}
              aria-label="Toggle light and dark theme"
              title={dark ? "Switch to light mode" : "Switch to dark mode"}
            >
              {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Optional SRT / Transcript Drawer */}
      {transcriptOpen && (
        <div className={`border-b ${t.surfaceAlt}`}>
          <div className="max-w-7xl mx-auto px-4 py-3">
            <div className="flex items-center justify-between mb-2">
              <div className="flex items-center gap-2 text-xs font-medium">
                <FileText className={`w-3.5 h-3.5 ${t.mintText}`} />
                <span>Optional SRT / Timestamped Transcript (auto-quotes the spoken line when you pause)</span>
              </div>
              <button
                onClick={() => setTranscriptOpen(false)}
                className={`p-1 rounded hover:opacity-80 ${t.muted}`}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <textarea
              value={transcriptRaw}
              onChange={(e) => setTranscriptRaw(e.target.value)}
              rows={4}
              placeholder="Paste .srt subtitles or [00:12] timestamped lines here..."
              className={`w-full rounded-lg border px-3 py-2 text-xs font-mono outline-none ${t.input}`}
            />
          </div>
        </div>
      )}

      {/* Main 2-Column Workspace */}
      <main className="max-w-7xl mx-auto px-4 py-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* LEFT: Video Stage + Markup + Note Composer */}
        <section className="lg:col-span-7 flex flex-col gap-3">
          {/* Video Drop / Player Card */}
          <div className={`rounded-2xl border overflow-hidden ${t.surface}`}>
            {!videoUrl ? (
              <div className="p-8 sm:p-12 flex flex-col items-center justify-center text-center min-h-[340px]">
                <div className="w-12 h-12 rounded-2xl bg-[#0F583D]/20 border border-[#3F7F5E]/40 flex items-center justify-center mb-4">
                  <Film className={`w-6 h-6 ${t.mintText}`} />
                </div>
                <h1 className="text-xl font-semibold tracking-tight mb-1.5">
                  Drop an AI-edited video to start reviewing
                </h1>
                <p className={`text-sm max-w-md mb-6 ${t.muted}`}>
                  Runs 100% locally inside your browser. Scrub at up to 3x, pause to stamp timecodes,
                  circle issues right on the frame, and copy one structured prompt for Claude or any AI editor.
                </p>

                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  <label
                    className={`cursor-pointer inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition active:scale-[0.97] ${t.accentBtn}`}
                  >
                    <Upload className="w-4 h-4" />
                    <span>Open Video File</span>
                    <input
                      type="file"
                      accept="video/*"
                      className="hidden"
                      onChange={(e) => handleVideoFile(e.target.files?.[0], false)}
                    />
                  </label>

                  <button
                    onClick={loadDemoSession}
                    disabled={demoLoading}
                    className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium border transition active:scale-[0.97] ${t.chip}`}
                  >
                    <Sparkles className="w-4 h-4" />
                    <span>{demoLoading ? "Preparing Sample..." : "Try Sample Review"}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div>
                {/* Video + Canvas Stage */}
                <div
                  className={`relative bg-black select-none ${
                    compareMode && compareUrl ? "grid grid-cols-2 gap-0.5" : ""
                  }`}
                >
                  <div className="relative w-full">
                    <video
                      ref={videoRef}
                      src={videoUrl}
                      className="w-full max-h-[430px] object-contain bg-black block"
                      playsInline
                      onClick={() => {
                        if (!drawEnabled) togglePlay();
                      }}
                      onLoadedMetadata={(e) => {
                        const v = e.currentTarget;
                        setDuration(v.duration || 0);
                        setVideoMeta({
                          width: v.videoWidth || 1920,
                          height: v.videoHeight || 1080,
                        });
                      }}
                      onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                      onPlay={() => setIsPlaying(true)}
                      onPause={() => setIsPlaying(false)}
                    />

                    {/* Frame Annotation Overlay Canvas */}
                    <canvas
                      ref={canvasRef}
                      onPointerDown={handleCanvasPointerDown}
                      onPointerMove={handleCanvasPointerMove}
                      onPointerUp={handleCanvasPointerUp}
                      onPointerLeave={handleCanvasPointerUp}
                      className={`absolute inset-0 w-full h-full ${
                        drawEnabled
                          ? "cursor-crosshair pointer-events-auto"
                          : "pointer-events-none"
                      }`}
                    />

                    {/* Subtle status badge */}
                    <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5 pointer-events-none">
                      <span className="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold bg-black/75 text-[#72DFA5] border border-white/10 tabular-nums">
                        {formatTime(currentTime)} / {formatTime(duration)}
                      </span>
                      {drawEnabled && (
                        <span className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-[#0F583D] text-white">
                          Draw: {activeTool}
                        </span>
                      )}
                    </div>
                  </div>

                  {compareMode && compareUrl && (
                    <div className="relative w-full border-l border-[#252525]">
                      <video
                        ref={compareVideoRef}
                        src={compareUrl}
                        muted
                        playsInline
                        className="w-full max-h-[430px] object-contain bg-black block"
                      />
                      <span className="absolute top-2.5 left-2.5 px-2 py-0.5 rounded-md text-[11px] font-mono bg-black/75 text-[#F2F0EF] border border-white/10">
                        v2 · {compareName}
                      </span>
                    </div>
                  )}
                </div>

                {/* Scrub Timeline with Note Pins */}
                <div className={`px-3.5 pt-3 pb-2 border-t ${t.surfaceAlt}`}>
                  <div className="relative h-6 flex items-center">
                    <input
                      type="range"
                      min={0}
                      max={Math.max(0.1, duration)}
                      step={0.05}
                      value={currentTime}
                      onChange={(e) => seekTo(Number(e.target.value))}
                      className="w-full accent-[#72DFA5] cursor-pointer"
                    />
                    {/* Timestamp pins along scrubber */}
                    {duration > 0 &&
                      notes.map((n) => (
                        <button
                          key={n.id}
                          onClick={() => jumpToNote(n)}
                          title={`${formatTime(n.timestampSec)} — ${n.text}`}
                          style={{ left: `${Math.min(99, (n.timestampSec / duration) * 100)}%` }}
                          className="absolute -top-0.5 -translate-x-1/2 w-2.5 h-2.5 rounded-full bg-[#72DFA5] border border-black hover:scale-125 transition"
                        />
                      ))}
                  </div>

                  {/* Transport + Speed + Draw Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5">
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => stepFrame(-1)}
                        className={`p-1.5 rounded-lg border transition active:scale-[0.97] ${t.chip}`}
                        title="Previous frame ([)"
                      >
                        <SkipBack className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={togglePlay}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition active:scale-[0.97] ${t.accentBtn}`}
                        title="Play / Pause (Space)"
                      >
                        {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                        <span>{isPlaying ? "Pause" : "Play"}</span>
                      </button>
                      <button
                        onClick={() => stepFrame(1)}
                        className={`p-1.5 rounded-lg border transition active:scale-[0.97] ${t.chip}`}
                        title="Next frame (])"
                      >
                        <SkipForward className="w-3.5 h-3.5" />
                      </button>

                      {/* Speed pills */}
                      <div className="flex items-center gap-1 ml-1">
                        {SPEEDS.map((s) => (
                          <button
                            key={s}
                            onClick={() => setSpeed(s)}
                            className={`px-2 py-1 rounded-md text-[11px] font-mono tabular-nums border transition ${
                              playbackRate === s ? t.accentBtn : t.chip
                            }`}
                          >
                            {s}x
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Drawing Tool Strip */}
                    <div className="flex items-center gap-1 flex-wrap">
                      {DRAW_TOOLS.map((tool) => {
                        const Icon = tool.icon;
                        const active = drawEnabled && activeTool === tool.id;
                        return (
                          <button
                            key={tool.id}
                            onClick={() => {
                              if (videoRef.current && !videoRef.current.paused) {
                                videoRef.current.pause();
                                syncCompare(videoRef.current.currentTime, false);
                              }
                              if (active) {
                                setDrawEnabled(false);
                              } else {
                                setDrawEnabled(true);
                                setActiveTool(tool.id);
                              }
                            }}
                            title={`${tool.label} (${tool.shortcut})`}
                            className={`p-1.5 rounded-lg border transition active:scale-[0.97] ${
                              active ? t.accentBtn : t.chip
                            }`}
                          >
                            <Icon className="w-3.5 h-3.5" />
                          </button>
                        );
                      })}

                      {/* Color swatches */}
                      <div className="flex items-center gap-1 px-1">
                        {MARK_COLORS.map((hex) => (
                          <button
                            key={hex}
                            onClick={() => setActiveColor(hex)}
                            style={{ backgroundColor: hex }}
                            className={`w-4 h-4 rounded-full border transition ${
                              activeColor === hex
                                ? "ring-2 ring-[#72DFA5] scale-110 border-black"
                                : t.swatchIdle
                            }`}
                            aria-label={`Color ${hex}`}
                          />
                        ))}
                      </div>

                      {draftMarks.length > 0 && (
                        <>
                          <button
                            onClick={() => setDraftMarks((m) => m.slice(0, -1))}
                            className={`p-1.5 rounded-lg border ${t.chip}`}
                            title="Undo last mark"
                          >
                            <Undo2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => setDraftMarks([])}
                            className={`p-1.5 rounded-lg border ${t.chip}`}
                            title="Clear marks"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}

                      <label
                        className={`cursor-pointer p-1.5 rounded-lg border ${t.chip}`}
                        title="Replace video file"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <input
                          type="file"
                          accept="video/*"
                          className="hidden"
                          onChange={(e) => handleVideoFile(e.target.files?.[0], false)}
                        />
                      </label>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Auto-Timestamped Feedback Composer */}
          <div className={`rounded-2xl border p-4 ${t.surface}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
              <div className="flex items-center gap-2">
                <span className={`px-2 py-0.5 rounded-md text-xs font-mono font-semibold border tabular-nums ${t.timeBadge}`}>
                  @ {formatTime(currentTime)}
                  {rangeEndSec !== null && rangeEndSec > currentTime
                    ? ` -> ${formatTime(rangeEndSec)}`
                    : ""}
                </span>

                {videoUrl && (
                  <button
                    onClick={() =>
                      setRangeEndSec((prev) =>
                        prev === null ? Math.min(duration, currentTime + 2) : null
                      )
                    }
                    className={`text-[11px] px-2 py-0.5 rounded-md border ${t.chip}`}
                  >
                    {rangeEndSec !== null ? "Clear Range" : "+ End Time"}
                  </button>
                )}

                {draftMarks.length > 0 && (
                  <span className={`text-xs font-medium ${t.mintText}`}>
                    {draftMarks.length} screen {draftMarks.length === 1 ? "mark" : "marks"} attached
                  </span>
                )}
              </div>

              <button
                onClick={() => setBikeOpen((b) => !b)}
                className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg border transition ${
                  bikeOpen ? t.accentBtn : t.chip
                }`}
                title="Bike Method: turn this feedback into a permanent editing rule"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Bike Method Rule</span>
              </button>
            </div>

            {currentQuote && (
              <div className={`mb-2.5 px-3 py-1.5 rounded-lg text-xs border ${t.surfaceAlt} ${t.muted}`}>
                Spoken line: <span className="italic">"{currentQuote}"</span>
              </div>
            )}

            {/* Category selector chips */}
            <div className="flex flex-wrap gap-1.5 mb-2.5">
              {CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  onClick={() => setNoteCategory(cat.id)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition ${
                    noteCategory === cat.id ? t.accentBtn : t.chip
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <textarea
              ref={noteInputRef}
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  addNote();
                }
              }}
              rows={2}
              placeholder="What should change at this exact moment? (Cmd/Ctrl + Enter to add)"
              className={`w-full rounded-xl border px-3 py-2.5 text-sm outline-none resize-none ${t.input}`}
            />

            {bikeOpen && (
              <div className={`mt-2.5 p-3 rounded-xl border grid grid-cols-1 sm:grid-cols-3 gap-2 ${t.surfaceAlt}`}>
                <input
                  value={bikeFailed}
                  onChange={(e) => setBikeFailed(e.target.value)}
                  placeholder="What failed?"
                  className={`rounded-lg border px-2.5 py-1.5 text-xs outline-none ${t.input}`}
                />
                <input
                  value={bikeWhy}
                  onChange={(e) => setBikeWhy(e.target.value)}
                  placeholder="Why does it hurt the viewer?"
                  className={`rounded-lg border px-2.5 py-1.5 text-xs outline-none ${t.input}`}
                />
                <input
                  value={bikeRule}
                  onChange={(e) => setBikeRule(e.target.value)}
                  placeholder="Permanent rule (never/always...)"
                  className={`rounded-lg border px-2.5 py-1.5 text-xs outline-none ${t.input}`}
                />
              </div>
            )}

            <div className="mt-3 flex items-center justify-between gap-2">
              <span className={`text-[11px] ${t.muted}`}>
                Keys: Space play · [ / ] frame · C circle · B box · A arrow · N note
              </span>
              <button
                onClick={addNote}
                disabled={!noteText.trim() && draftMarks.length === 0}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold transition active:scale-[0.97] disabled:opacity-40 ${t.accentBtn}`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Timestamped Note</span>
              </button>
            </div>
          </div>
        </section>

        {/* RIGHT: Queued Feedback List + 1-Click Master Claude Prompt */}
        <section className="lg:col-span-5 flex flex-col gap-3">
          {/* Project Goal bar */}
          <div className={`rounded-2xl border p-3.5 ${t.surface}`}>
            <label className={`flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider mb-1.5 ${t.muted}`}>
              <SlidersHorizontal className="w-3 h-3" />
              <span>Revision Goal (Included in Prompt Header)</span>
            </label>
            <input
              value={projectGoal}
              onChange={(e) => setProjectGoal(e.target.value)}
              className={`w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${t.input}`}
            />
          </div>

          {/* Notes List */}
          <div className={`rounded-2xl border p-4 flex-1 flex flex-col min-h-[220px] max-h-[340px] ${t.surface}`}>
            <div className="flex items-center justify-between mb-2.5">
              <h2 className="text-sm font-semibold">
                Queued Feedback{" "}
                <span className={`font-mono text-xs tabular-nums ${t.muted}`}>({notes.length})</span>
              </h2>
              {notes.length > 0 && (
                <button
                  onClick={downloadJsonExport}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium border ${t.chip}`}
                  title="Export JSON directly compatible with Vibe Edit Studio"
                >
                  {copiedId === "json" ? <Check className="w-3 h-3" /> : <Download className="w-3 h-3" />}
                  <span>{copiedId === "json" ? "JSON Copied" : "JSON"}</span>
                </button>
              )}
            </div>

            {notes.length === 0 ? (
              <div className={`flex-1 flex flex-col items-center justify-center text-center py-6 ${t.muted}`}>
                <p className="text-xs max-w-xs">
                  Pause anywhere on your video, optionally circle the issue, and add a note. Every
                  note auto-stamps its exact timecode.
                </p>
              </div>
            ) : (
              <div className="space-y-2 overflow-y-auto pr-1">
                {notes.map((n, idx) => (
                  <div
                    key={n.id}
                    className={`rounded-xl border p-2.5 transition ${t.surfaceAlt}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        onClick={() => jumpToNote(n)}
                        className="text-left flex items-center gap-1.5 hover:opacity-85"
                      >
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-mono font-semibold border tabular-nums ${t.timeBadge}`}>
                          {formatTime(n.timestampSec)}
                        </span>
                        <span className={`text-[11px] uppercase tracking-wide font-semibold ${t.muted}`}>
                          {n.category}
                        </span>
                        {n.marks?.length > 0 && (
                          <span className={`text-[11px] ${t.markCount}`}>
                            · {n.marks.length} mark{n.marks.length > 1 ? "s" : ""}
                          </span>
                        )}
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        {n.annotatedPng && (
                          <button
                            onClick={() =>
                              downloadPng(
                                n.annotatedPng,
                                `note-${idx + 1}-${formatTime(n.timestampSec).replace(/[:.]/g, "-")}.png`
                              )
                            }
                            className={`p-1 rounded border ${t.chip}`}
                            title="Download circled frame PNG to attach in Claude"
                          >
                            <ImageIcon className="w-3 h-3" />
                          </button>
                        )}
                        <button
                          onClick={() => togglePromoteRule(n.id)}
                          className={`p-1 rounded border ${
                            n.promotedToRule ? t.accentBtn : t.chip
                          }`}
                          title={
                            n.promotedToRule
                              ? "Included in Learning Pass permanent rules"
                              : "Promote to permanent rule"
                          }
                        >
                          <ShieldCheck className="w-3 h-3" />
                        </button>
                        <button
                          onClick={() => removeNote(n.id)}
                          className={`p-1 rounded border ${t.chip}`}
                          title="Delete note"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    <p className="text-xs mt-1.5 leading-relaxed">{n.text}</p>
                    {n.spokenQuote && (
                      <p className={`text-[11px] mt-1 italic truncate ${t.muted}`}>
                        "{n.spokenQuote}"
                      </p>
                    )}
                    {n.annotatedPng && (
                      <img
                        src={n.annotatedPng}
                        alt={`Annotated frame at ${formatTime(n.timestampSec)}`}
                        onClick={() => jumpToNote(n)}
                        className="mt-2 rounded-lg border border-white/10 max-h-24 cursor-pointer object-cover"
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 1-Click Master Prompt Output */}
          <div className={`rounded-2xl border p-4 flex flex-col ${t.surface}`}>
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <div className="flex items-center gap-1">
                <button
                  onClick={() => setActivePromptTab("feedback")}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition ${
                    activePromptTab === "feedback" ? t.accentBtn : t.chip
                  }`}
                >
                  AI Revision Prompt
                </button>
                <button
                  onClick={() => setActivePromptTab("rules")}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition inline-flex items-center gap-1 ${
                    activePromptTab === "rules" ? t.accentBtn : t.chip
                  }`}
                >
                  <BookOpen className="w-3 h-3" />
                  <span>Learning Pass</span>
                </button>
              </div>

              <button
                onClick={() => copyText(activePromptText, activePromptTab)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition active:scale-[0.97] ${t.accentBtn}`}
              >
                {copiedId === activePromptTab ? (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Prompt</span>
                  </>
                )}
              </button>
            </div>

            <pre
              className={`rounded-xl border p-3 text-[11px] font-mono leading-relaxed overflow-auto max-h-56 whitespace-pre-wrap ${t.surfaceAlt}`}
            >
              {activePromptText}
            </pre>

            <div className={`mt-2.5 flex items-center justify-between gap-3 text-[11px] ${t.muted}`}>
              <span>Works in Claude, Claude Code, Codex, Antigravity &amp; Vibe Edit Studio</span>
              <span className="font-medium text-right">github.com/paytonbilodeau/vibe-edit</span>
            </div>
          </div>
        </section>
      </main>

      {statusToast && (
        <div className="fixed bottom-4 right-4 z-50 px-3.5 py-2 rounded-xl text-xs font-medium bg-[#0F583D] text-[#F2F0EF] border border-[#72DFA5]/40 shadow-lg">
          {statusToast}
        </div>
      )}

      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className={`max-w-3xl w-full rounded-2xl border p-4 ${t.surface}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-sm font-semibold">{lightboxImage.filename}</h3>
                <p className={`text-xs ${t.muted}`}>
                  Right-click the image and choose Copy Image (or drag it directly into Claude).
                </p>
              </div>
              <button
                onClick={() => setLightboxImage(null)}
                className={`p-1.5 rounded-lg border ${t.chip}`}
                aria-label="Close image preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <img
              src={lightboxImage.dataUrl}
              alt={lightboxImage.filename}
              className="w-full rounded-xl border border-white/10 max-h-[70vh] object-contain bg-black"
            />
          </div>
        </div>
      )}
    </div>
  );
}
