import { useEffect, useRef, type ReactNode } from "react";
import { X, CircleCheck, CircleAlert, LoaderCircle } from "lucide-react";
import { useStudio } from "./studio";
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
export function Progress() {
  const { job, id, cancelJob, run } = useStudio();
  if (!job || (job.kind !== "setup_tool" && job.projectId !== id)) return null;
  if (job.status === "succeeded" && job.kind !== "export_nle") return null;
  const active = job.status === "running" || job.status === "queued";
  return (
    <>
      <div className="job" role="status">
        {job.status === "succeeded" ? (
          <CircleCheck size={16} />
        ) : job.status === "failed" || job.status === "cancelled" ? (
          <CircleAlert size={16} />
        ) : (
          <LoaderCircle size={16} />
        )}
        <span>{job.stageLabel}</span>
        <progress max={100} value={job.progressPct} />
        <code>{Math.round(job.progressPct)}%</code>
        {active && (
          <button
            type="button"
            className="job-cancel"
            onClick={() => void run(cancelJob)}
          >
            Cancel
          </button>
        )}
      </div>
      {job.kind === "export_nle" &&
        job.status === "succeeded" &&
        !!job.logs.length && (
          <details open className="export-result">
            <summary>Export result</summary>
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
