import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";
import { timingKeys, type CaptionTiming } from "./finish";
import { activeJobs, indexJob, requestStop } from "./jobIndex";
import { mergeFresh, mergeProject } from "./projects";

export type Tab = ProjectState["currentTab"];
/** A refused request: the service's own message and the HTTP status it answered with. */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch("/api/" + path, {
    method,
    headers: body && !form ? { "Content-Type": "application/json" } : undefined,
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data)
    throw new ApiError(
      typeof data?.error === "string"
        ? data.error
        : "Local service returned " + response.status + " for " + path,
      response.status,
    );
  return data;
}
export const timecode = (seconds: number) => {
  const ticks = Math.floor(Math.max(0, seconds || 0) * 10);
  return (
    String(Math.floor(ticks / 600)).padStart(2, "0") +
    ":" +
    String(Math.floor(ticks / 10) % 60).padStart(2, "0") +
    "." +
    (ticks % 10)
  );
};
/** Jobs are tracked per project, and setup installs on their own, so one never blocks another. */
export const SETUP_JOB = "__setup";
export const jobKey = (j: JobStatus) =>
  j.kind === "setup_tool" ? SETUP_JOB : j.projectId || SETUP_JOB;
export const jobActive = (j?: JobStatus) =>
  j?.status === "running" || j?.status === "queued";
const JOBS_KEY = "vibe.jobs";
function savedJobs(): Record<string, string> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(JOBS_KEY) || "{}");
    const legacy = sessionStorage.getItem("vibe.job");
    if (legacy) raw.__legacy = legacy;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}
function remember(key: string, jobId: string | null) {
  const all = savedJobs();
  delete all.__legacy;
  sessionStorage.removeItem("vibe.job");
  if (jobId) all[key] = jobId;
  else delete all[key];
  sessionStorage.setItem(JOBS_KEY, JSON.stringify(all));
}
const TIMING_KEY = "vibe.captionTiming";
/** Caption timing checks from renders, by project then by "version:<id>" or "url:<file>". Kept in this browser. */
type Timings = Record<string, Record<string, CaptionTiming>>;
function savedTimings(): Timings {
  try {
    const raw = JSON.parse(localStorage.getItem(TIMING_KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}
function useStudioState() {
  const [projects, setProjects] = useState<ProjectState[]>([]);
  const [id, setId] = useState("");
  const [tab, setTab] = useState<Tab>("submit");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(0);
  const [jobs, setJobs] = useState<Record<string, JobStatus>>({});
  /** Every job by id, also a second job on a project that already shows one. */
  const [jobsById, setJobsById] = useState<Record<string, JobStatus>>({});
  const [stopping, setStopping] = useState<Record<string, boolean>>({});
  const [timings, setTimings] = useState<Timings>(savedTimings);
  /** An older version shown in Review without being made active; edits still go to the active one. */
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const currentId = useRef(id);
  currentId.current = id;
  const project = projects.find((p) => p.id === id);
  /** Projects in the middle of a several-request edit, with the newest update that arrived meanwhile. */
  const held = useRef(new Map<string, ProjectState | null>());
  function merge(p: ProjectState) {
    if (held.current.has(p.id)) {
      const waiting = held.current.get(p.id);
      if (!waiting || waiting.updatedAt <= p.updatedAt) held.current.set(p.id, p);
      return;
    }
    setProjects((old) => mergeProject(old, p));
  }
  /**
   * Keep the screen on its current copy of a project while one action sends several requests, so
   * the steps in between never show. Call the returned function when the action ends.
   */
  function hold(projectId: string) {
    if (held.current.has(projectId)) return () => undefined;
    held.current.set(projectId, null);
    return () => {
      const waiting = held.current.get(projectId);
      if (!held.current.delete(projectId)) return;
      if (waiting) merge(waiting);
    };
  }
  function drop(projectId: string) {
    setProjects((old) => old.filter((x) => x.id !== projectId));
    if (currentId.current === projectId) {
      currentId.current = "";
      setId("");
      setTab("submit");
    }
  }
  function select(p: ProjectState) {
    merge(p);
    currentId.current = p.id;
    setId(p.id);
    setTab(p.currentTab || "submit");
    localStorage.setItem("vibe.project", p.id);
  }
  /** Keep the newest state of a job we track. A job started elsewhere (an AI client) is picked up too. */
  function track(j: JobStatus, adopt = false) {
    setJobsById((all) => indexJob(all, j));
    setJobs((old) => {
      const key = jobKey(j);
      const prev = old[key];
      if (prev?.id === j.id) {
        // A poll can arrive after the socket has already reported a later step.
        if (key === SETUP_JOB && jobActive(j) && (!jobActive(prev) || j.progressPct < prev.progressPct)) return old;
        return { ...old, [key]: j };
      }
      if (!adopt && !(jobActive(j) && !jobActive(prev))) return old;
      return { ...old, [key]: j };
    });
  }
  async function run(fn: () => Promise<unknown>) {
    setError("");
    setPending((n) => n + 1);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending((n) => n - 1);
    }
  }
  useEffect(() => {
    let active = true;
    api<{ projects: ProjectState[] }>("projects")
      .then(({ projects: list }) => {
        if (!active) return;
        setProjects(list);
        // ?project=<id> (from vibe_open_studio) wins over the last project opened here.
        const wanted = new URLSearchParams(location.search).get("project");
        const first =
          list.find((p) => p.id === wanted) ||
          list.find((p) => p.id === localStorage.getItem("vibe.project")) ||
          list[0];
        if (first) select(first);
      })
      .catch((e) => active && setError(e.message));
    for (const jobId of new Set(Object.values(savedJobs()))) {
      api<{ job: JobStatus }>("jobs/" + encodeURIComponent(jobId))
        .then(({ job }) => {
          if (active) track(job, true);
        })
        .catch(() => undefined);
    }
    let socket: WebSocket, retry: ReturnType<typeof setTimeout>;
    let reconnect = false;
    function connect() {
      socket = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/ws",
      );
      // On every connect, load the server's own job list: jobs started elsewhere and jobs that
      // finished while the socket was away, not only the ones this tab remembers.
      socket.onopen = () => {
        api<{ jobs: JobStatus[] }>("jobs")
          .then(({ jobs: list }) => {
            if (active) for (const j of list) track(j);
          })
          .catch(() => undefined);
        // Edits made while the socket was away were never announced here. Load them too.
        if (reconnect)
          api<{ projects: ProjectState[] }>("projects")
            .then(({ projects: list }) => {
              if (!active) return;
              const waiting = list.filter((p) => held.current.has(p.id));
              for (const p of waiting) merge(p);
              setProjects((old) => mergeFresh(old, list.filter((p) => !waiting.includes(p))));
            })
            .catch(() => undefined);
        reconnect = true;
      };
      socket.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          // Edits from any AI client or the CLI arrive here; local drafts are separate state.
          if (msg.type === "project:update") merge(msg.project);
          if (msg.type === "project:delete") drop(msg.id);
          if (msg.type === "job:update") track(msg.job);
        } catch {
          /* Ignore unrelated local socket messages. */
        }
      };
      socket.onclose = () => {
        if (active) retry = setTimeout(connect, 1800);
      };
    }
    connect();
    return () => {
      active = false;
      clearTimeout(retry);
      socket.close();
    };
  }, []);
  const activeIds = Object.values(jobs)
    .filter(jobActive)
    .map((j) => j.id)
    .sort()
    .join(",");
  useEffect(() => {
    if (!activeIds) return;
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      for (const jobId of activeIds.split(",")) {
        try {
          const { job: j } = await api<{ job: JobStatus }>("jobs/" + encodeURIComponent(jobId));
          if (!active) return;
          track(j);
        } catch {
          /* The socket keeps the job current; try again on the next tick. */
        }
      }
      if (active) timer = setTimeout(poll, 850);
    }
    timer = setTimeout(poll, 400);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [activeIds]);
  // Act once when a job ends: refresh its project, show its error, open the next step.
  const jobTabs = useRef(new Map<string, Tab>());
  const [notice, setNotice] = useState<{ projectId: string; text: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 7000);
    return () => clearTimeout(timer);
  }, [notice]);
  const settled = useRef(new Set<string>());
  useEffect(() => {
    for (const j of Object.values(jobs)) {
      if (jobActive(j)) {
        if (!jobTabs.current.has(j.id)) jobTabs.current.set(j.id, tab);
        continue;
      }
      if (settled.current.has(j.id)) continue;
      const origin = jobTabs.current.get(j.id);
      jobTabs.current.delete(j.id);
      if (origin && origin !== tab && j.projectId === id && ["succeeded", "failed"].includes(j.status)) {
        const name = j.kind === "export_nle" ? "Export" : j.kind.replaceAll("_", " ");
        setNotice({ projectId: id, text: name[0].toUpperCase() + name.slice(1) + (j.status === "failed" ? " failed." : " done.") });
      }
      settled.current.add(j.id);
      remember(jobKey(j), null);
      if (j.status === "failed" && (jobKey(j) === currentId.current || jobKey(j) === SETUP_JOB))
        setError(j.error || j.stageLabel);
      const res = j.result as { captionTiming?: CaptionTiming | null; versionId?: string | null; url?: string | null } | undefined;
      if (j.status === "succeeded" && j.kind === "render_plan" && j.projectId && res?.captionTiming) {
        const keys = timingKeys(res);
        setTimings((old) => {
          const forProject = { ...(old[j.projectId] ?? {}) };
          for (const k of keys) forProject[k] = res.captionTiming!;
          // Keep the newest 40 entries per project.
          const trimmed = Object.fromEntries(Object.entries(forProject).slice(-40));
          const next = { ...old, [j.projectId]: trimmed };
          try {
            localStorage.setItem(TIMING_KEY, JSON.stringify(next));
          } catch {
            /* Storage full or blocked: the badge shows for this session only. */
          }
          return next;
        });
      }
      if (j.status === "succeeded" && j.projectId && j.kind !== "setup_tool") {
        void api<{ project: ProjectState }>("projects/" + encodeURIComponent(j.projectId))
          .then(({ project: p }) => {
            merge(p);
            if (currentId.current === p.id && ["first_cut", "master_audio_color"].includes(j.kind))
              setTab(current => current === origin ? (j.kind === "first_cut" ? "review" : "motion") : current);
          })
          .catch(() => undefined);
      }
    }
  }, [jobs, tab, id]);
  const endpoint = (suffix: string) =>
    "projects/" + encodeURIComponent(id) + "/" + suffix;
  async function patch(suffix: string, body: unknown) {
    const data = await api<{ project: ProjectState }>(
      endpoint(suffix),
      "PATCH",
      body,
    );
    merge(data.project);
  }
  async function launch(path: string, body: unknown = {}) {
    const { job: j } = await api<{ job: JobStatus }>(path, "POST", body);
    remember(jobKey(j), j.id);
    track(j, true);
    return j;
  }
  const job = id ? jobs[id] : undefined;
  const setupJob = jobs[SETUP_JOB];
  /** Ask the service to stop a job. The bar says "Stopping" until the service reports it stopped. */
  async function cancelJob(target: JobStatus | undefined = job) {
    if (!target?.id) return;
    const { job: j } = await requestStop(
      () => api<{ job: JobStatus }>("jobs/" + encodeURIComponent(target.id) + "/cancel", "POST", {}),
      value => setStopping(s => ({ ...s, [target.id]: value })),
    );
    track(j);
  }
  // Only this project's own job blocks its controls. Setup installs and other projects never do.
  const busy = pending > 0 || jobActive(job);
  const setupBusy = jobActive(setupJob);
  /** The caption timing check of the render that made this version or file, when one ran in this browser. */
  const captionTiming = (key: { versionId?: string | null; url?: string | null }) => {
    const forProject = timings[id] ?? {};
    for (const k of timingKeys(key)) if (forProject[k]) return forProject[k];
    return undefined;
  };
  return useMemo(() => ({
    projects,
    project,
    id,
    tab,
    setTab,
    select,
    merge,
    hold,
    drop,
    run,
    patch,
    launch,
    cancelJob,
    endpoint,
    busy,
    setupBusy,
    error,
    setError,
    job,
    setupJob,
    jobs,
    notice: notice?.projectId === id ? notice.text : undefined,
    running: activeJobs(jobsById),
    stopping,
    captionTiming,
    previewingId,
    setPreviewingId,
  }), [projects, id, tab, busy, setupBusy, error, jobs, jobsById, stopping, timings, previewingId, notice]);
}
const StudioContext = createContext<ReturnType<typeof useStudioState> | null>(
  null,
);
export function StudioProvider({ children }: { children: ReactNode }) {
  return (
    <StudioContext.Provider value={useStudioState()}>
      {children}
    </StudioContext.Provider>
  );
}
export function useStudio() {
  return useContext(StudioContext)!;
}
export function download(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type })),
    a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
