import { useEffect, useRef, useState } from "react";
import { Upload, FolderOpen, FileVideo2, ArrowUpRight, Sparkles } from "lucide-react";
import type { ProjectState, ProjectConfig } from "@vibe-edit/shared";
import { api, useStudio } from "./studio";
export function ImportSource({
  close,
  config,
}: {
  close?: () => void;
  config?: Partial<ProjectConfig>;
}) {
  const { select, run, busy } = useStudio(),
    input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(""),
    [path, setPath] = useState(""),
    [file, setFile] = useState<File>(),
    [drag, setDrag] = useState(false),
    [showPath, setShowPath] = useState(false);
  async function create() {
    let body: FormData | object;
    const projectName =
      name.trim() ||
      file?.name.replace(/\.[^.]+$/, "") ||
      path.split(/[\\/]/).pop() ||
      "Untitled project";
    if (file) {
      const f = new FormData();
      f.append("video", file);
      f.append("name", projectName);
      f.append("config", JSON.stringify(config || {}));
      body = f;
    } else
      body = {
        name: projectName,
        sourceVideoPath: path.trim(),
        config: config || {},
      };
    const { project } = await api<{ project: ProjectState }>(
      "projects",
      "POST",
      body,
    );
    select(project);
    close?.();
  }
  async function trySample() {
    const { project } = await api<{ project: ProjectState }>(
      "projects/sample",
      "POST",
      {},
    );
    select(project);
    close?.();
  }
  useEffect(() => {
    const onNativeDrop = (ev: Event) => {
      const detail = (ev as CustomEvent<{ path?: string }>).detail;
      const droppedPath = detail?.path?.trim();
      if (!droppedPath) return;
      const projectName =
        droppedPath
          .split(/[\\/]/)
          .pop()
          ?.replace(/\.[^.]+$/, "") || "Untitled project";
      void run(async () => {
        const { project } = await api<{ project: ProjectState }>(
          "projects",
          "POST",
          {
            name: projectName,
            sourceVideoPath: droppedPath,
            config: config || {},
          },
        );
        select(project);
        close?.();
      });
    };
    window.addEventListener("vibe:native-drop", onNativeDrop);
    return () => window.removeEventListener("vibe:native-drop", onNativeDrop);
  }, [close, config, run, select]);
  return (
    <div className="import">
      <div
        className={"drop " + (drag ? "drag" : "")}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          const f = e.dataTransfer.files[0];
          if (f) {
            setFile(f);
            setPath("");
          }
        }}
      >
        <div className="cut-mark" aria-hidden="true">
          {Array.from({ length: 49 }, (_, i) => (
            <i key={i} style={{ height: 5 + Math.abs(Math.cos(i * 0.71)) * (12 + 43 * Math.sin(i * Math.PI / 48) ** 2) }} />
          ))}
          <FileVideo2 size={30} strokeWidth={1.6} />
        </div>
        <h3>{file ? file.name : "Drop your footage here"}</h3>
        <p>
          {file
            ? (file.size / 1048576).toFixed(1) + " MB"
            : "Select a local file or drag it into this window."}
        </p>
        <div className="toolbar" style={{ padding: 0, justifyContent: "center" }}>
          <button onClick={() => input.current?.click()}>
            <Upload size={15} />
            {file ? "Change video" : "Choose video"}
          </button>
          {!file && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(trySample)}
              style={{
                background: "var(--raised)",
                color: "var(--ink)",
                borderColor: "var(--edge)",
              }}
            >
              <Sparkles size={14} />
              Try sample project
            </button>
          )}
        </div>
        <input
          ref={input}
          type="file"
          accept="video/*,.mov,.mkv,.mxf"
          hidden
          onChange={(e) => {
            setFile(e.target.files?.[0]);
            setPath("");
          }}
        />
      </div>
      <button
        className="path-toggle"
        onClick={() => setShowPath(!showPath)}
        aria-expanded={showPath}
      >
        <FolderOpen size={15} />
        Use a local file path <ArrowUpRight size={13} />
      </button>
      {showPath && (
        <label>
          Local video path
          <input
            value={path}
            placeholder="/path/to/footage.mov"
            onChange={(e) => {
              setPath(e.target.value);
              setFile(undefined);
            }}
          />
          <small>Import in place without copying the video.</small>
        </label>
      )}
      {(file || showPath || close) && (
        <label>
          Project name
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Use the filename"
          />
        </label>
      )}
      {(file || showPath || close) && (
        <button
          className="primary"
          disabled={busy || (!file && !path.trim())}
          onClick={() => void run(create)}
        >
          Import source
        </button>
      )}
    </div>
  );
}
