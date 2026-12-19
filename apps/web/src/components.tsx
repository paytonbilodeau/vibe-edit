import { useEffect, useRef, useState, type ReactNode } from "react";
import type { JobStatus } from "@vibe-edit/shared";
import { X, CircleCheck, CircleAlert, LoaderCircle } from "lucide-react";
import { api, useStudio } from "./studio";
import { elapsed } from "./format";
export function Sheet({
  title,
  close,
  children,
  modal = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  modal?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      className={modal ? "modal" : "drawer"}
      ref={ref}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) {
          const r = ref.current.getBoundingClientRect();
          if (
            e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom
          )
            close();
        }
      }}
    >
      <header className="sheet-head">
        <h2>{title}</h2>
        <button aria-label="Close" onClick={close}>
          <X size={17} />
        </button>
      </header>
      {children}
    </dialog>
  );
}
/** Seconds since a job started, ticking once a second while it runs. */
export function useElapsed(job?: JobStatus) {
  const [now, setNow] = useState(() => Date.now());
  const running = job?.status === "running" || job?.status === "queued";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);
  if (!job) return 0;
  const end = job.finishedAt ? Date.parse(job.finishedAt) : now;
  return Math.max(0, (end - Date.parse(job.startedAt)) / 1000);
}
/** The last useful log line, so a long step shows that it is still moving. */
export function latestLine(job?: JobStatus) {
  const line = [...(job?.logs ?? [])].reverse().find((l) => l.trim() && !/^\s*[━─=#.\s]+$/.test(l));
  return line ? line.trim().slice(0, 140) : "";
}
export function JobBar({ job, compact = false }: { job: JobStatus; compact?: boolean }) {
  const { cancelJob, run, stopping } = useStudio();
  const active = job.status === "running" || job.status === "queued";
  const isStopping = active && !!stopping[job.id];
  const seconds = useElapsed(job);
  const line = latestLine(job);
  const [stalled, setStalled] = useState(false);
  const [report, setReport] = useState("");
  useEffect(() => {
    setStalled(false);
    if (!active) return;
    const timer = setTimeout(() => setStalled(true), 60000);
    return () => clearTimeout(timer);
  }, [active, job.id, job.progressPct, job.stageLabel, line]);
  useEffect(() => setReport(""), [job.id]);
  const label = isStopping
    ? "Stopping…"
    : job.status === "cancelled"
      ? stopping[job.id]
        ? "Stopped"
        : "Cancelled"
      : job.stageLabel;
  return (
    <div className={"job" + (compact ? " compact" : "")} role="status" data-status={job.status}>
      {job.status === "succeeded" ? (
        <CircleCheck size={16} />
      ) : job.status === "failed" || job.status === "cancelled" ? (
        <CircleAlert size={16} />
      ) : (
        <LoaderCircle size={16} className="spin" />
      )}
      <div className="job-text">
        <span>{label}</span>
        {active && stalled && !report && (
          <span>Taking longer than expected?{" "}
            <button type="button" title="Save a local diagnostic report" onClick={() => void run(async () => {
              const result = await api<{ path: string }>("diagnostics", "POST", {});
              setReport(result.path);
            })}>Diagnose</button>
          </span>
        )}
        {report && <span style={{ overflowWrap: "anywhere" }}>Report saved at {report}</span>}
        {active && !compact && line && line !== job.stageLabel && <small title={line}>{line}</small>}
      </div>
      {(active || job.status === "succeeded") && (
        <>
          <progress max={100} value={job.progressPct} />
          <code>{Math.round(job.progressPct)}%</code>
        </>
      )}
      {active && <code className="job-time" title="Time since this step started">{elapsed(seconds)}</code>}
      {active && !isStopping && (
        <button type="button" className="job-cancel" onClick={() => void run(() => cancelJob(job))}>
          Cancel
        </button>
      )}
    </div>
  );
}
export function Progress() {
  const { job, notice } = useStudio();
  if (!job) return null;
  const message = notice && <p className="inset" role="status">{notice}</p>;
  if (job.status === "succeeded" && job.kind !== "export_nle") return message;
  return (
    <>
      {message}
      <JobBar job={job} />
      {job.kind === "export_nle" &&
        job.status === "succeeded" &&
        !!job.logs.length && (
          <details className="export-result">
            <summary>Details</summary>
            <pre>{job.logs.slice(-5).join("\n")}</pre>
          </details>
        )}
    </>
  );
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
export function Choices<T extends string>({
  items,
  value,
  change,
  label,
}: {
  items: readonly (readonly [T, string])[];
  value: T;
  change: (v: T) => void;
  label: string;
}) {
  return (
    <div className="segments" role="group" aria-label={label}>
      {items.map(([v, s]) => (
        <button key={v} aria-pressed={value === v} onClick={() => change(v)}>
          {s}
        </button>
      ))}
    </div>
  );
}
