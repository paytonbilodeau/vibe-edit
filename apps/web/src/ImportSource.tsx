import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Upload, FolderOpen, FileVideo2, ArrowRight } from "lucide-react";
import type { ProjectState } from "@vibe-edit/shared";
import { api, useStudio } from "./studio";
import { friendlyError, type FriendlyError } from "./friendly";

type ImportResult = { project: ProjectState };
function sendFile(
  xhr: XMLHttpRequest, file: File, name: string, progress: (n: number) => void,
) {
  return new Promise<ImportResult | undefined>((resolve, reject) => {
    xhr.upload.onprogress = e => progress(Math.floor(e.loaded * 100 / file.size));
    xhr.upload.onload = () => progress(100);
    xhr.open("POST", "/api/projects/upload");
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-Vibe-Upload", encodeURIComponent(JSON.stringify({
      filename: file.name, size: file.size, name,
    })));
    xhr.onerror = () => reject(new Error("The local connection stopped. Choose your file again."));
    xhr.onabort = () => resolve(undefined);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.project) resolve(xhr.response);
      else reject(new Error(xhr.response?.error || "Couldn’t import this video. Try a local file path."));
    };
    xhr.send(file);
  });
}

export function ImportSource({ close }: { close?: () => void }) {
  const { select, run, busy } = useStudio(),
    input = useRef<HTMLInputElement>(null),
    request = useRef<XMLHttpRequest | null>(null);
  const [name, setName] = useState(""),
    [path, setPath] = useState(""),
    [drag, setDrag] = useState(false),
    [percent, setPercent] = useState<number>(),
    [filename, setFilename] = useState(""),
    [problem, setProblem] = useState<FriendlyError | null>(null);

  function start(source: File | string) {
    if (busy || request.current) return;
    const label = typeof source === "string" ? source.split(/[\\/]/).pop() || "" : source.name;
    const title = (name.trim() || label.replace(/\.[^.]+$/, "") || "Untitled project").slice(0, 120);
    setProblem(null);
    void run(async () => {
      if (typeof source !== "string" && !source.size) throw new Error("This file is empty. Choose another video.");
      setFilename(label);
      try {
        let result;
        if (typeof source === "string") {
          result = await api<ImportResult>("projects", "POST", { name: title, sourceVideoPath: source });
        } else {
          setPercent(0);
          const xhr = new XMLHttpRequest();
          request.current = xhr;
          result = await sendFile(xhr, source, title, setPercent);
        }
        if (result) { select(result.project); close?.(); }
      } catch (e) {
        // Show the reason right here, in plain words, where the user is looking.
        setProblem(friendlyError(e instanceof Error ? e.message : String(e)));
      } finally {
        request.current = null;
        setPercent(undefined);
        setFilename("");
      }
    });
  }

  useEffect(() => () => request.current?.abort(), []);
  const onNativeDrop = useEffectEvent((ev: Event) => {
    const path = (ev as CustomEvent<{ path?: string }>).detail?.path;
    if (path) start(path);
  });
  useEffect(() => {
    window.addEventListener("vibe:native-drop", onNativeDrop);
    return () => window.removeEventListener("vibe:native-drop", onNativeDrop);
  }, []);

  return (
    <div className={"import" + (close ? "" : " welcome")}>
      <div
        className={"drop " + (drag ? "drag" : "")}
        onDragOver={e => { e.preventDefault(); if (!busy) setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => {
          e.preventDefault();
          setDrag(false);
          const file = e.dataTransfer.files[0];
          if (file) start(file);
        }}
      >
        <div className="cut-mark" aria-hidden="true">
          {Array.from({ length: 49 }, (_, i) => (
            <i key={i} style={{ height: 5 + Math.abs(Math.cos(i * 0.71)) * (12 + 43 * Math.sin(i * Math.PI / 48) ** 2) }} />
          ))}
          <FileVideo2 size={30} strokeWidth={1.6} />
        </div>
        {filename ? (
          <div role="status" className="transfer">
            <h3>{filename}</h3>
            {percent !== undefined && percent < 100 ? <>
              <p>Copying to this device · {percent}%</p>
              <progress value={percent} max={100} aria-label="Copy progress" />
              <button onClick={() => request.current?.abort()}>Cancel import</button>
            </> : <p>Checking video and audio…</p>}
          </div>
        ) : <>
          <h1>Drop your footage here</h1>
          <p>Start a first cut on this device. Your original stays untouched.</p>
          <button disabled={busy} onClick={() => input.current?.click()}>
            <Upload size={15} /> Choose video
          </button>
        </>}
        <input ref={input} type="file" accept="video/*,.mov,.mkv,.mxf" hidden
          onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) start(file);
          }}
        />
      </div>
      {problem && (
        <div className="error import-error" role="alert" title={problem.raw !== problem.text ? problem.raw : undefined}>
          <span>{problem.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setProblem(null)}>×</button>
        </div>
      )}
      <details className="path-options">
        <summary><FolderOpen size={15} /> Use a local file path or set a project name</summary>
        <form onSubmit={e => { e.preventDefault(); if (path.trim()) start(path.trim()); }}>
          <label>Project name<input maxLength={120} value={name} disabled={busy} onChange={e => setName(e.target.value)} placeholder="Use the filename" /></label>
          <label>Local video path<input value={path} disabled={busy} placeholder="/path/to/footage.mov" onChange={e => setPath(e.target.value)} />
            <small>Open in place without copying. Keep the file at this location.</small>
          </label>
          <button className="primary" disabled={busy || !path.trim()}>Import source</button>
        </form>
      </details>
      <button type="button" className="example-project" aria-label="Try sample project" disabled={busy}
        onClick={() => void run(async () => {
          const { project } = await api<ImportResult>("projects/sample", "POST", {});
          select(project);
          close?.();
        })}>
        <img src="/field-notes.jpg" alt="" />
        <span><strong>Try sample project</strong><small>Field Notes · Review two cuts in a 10-second story</small></span>
        <ArrowRight size={17} />
      </button>
    </div>
  );
}
