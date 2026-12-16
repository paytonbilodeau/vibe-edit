import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { JobStatus, ProjectState } from "@vibe-edit/shared";

export type Tab = ProjectState["currentTab"];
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
    throw new Error(
      typeof data?.error === "string"
        ? data.error
        : "Local service returned " + response.status + " for " + path,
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
export const editable = (node: EventTarget | null) =>
  node instanceof HTMLElement &&
  !!node.closest(
    "input,textarea,select,button,a,[contenteditable=true],dialog",
  );
function useStudioState() {
  const [projects, setProjects] = useState<ProjectState[]>([]);
  const [id, setId] = useState("");
  const [tab, setTab] = useState<Tab>("submit");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(0);
  const [job, setJob] = useState<JobStatus>();
  const currentId = useRef(id);
  currentId.current = id;
  const project = projects.find((p) => p.id === id);
  function merge(p: ProjectState) {
    setProjects((old) => {
      const prev = old.find((x) => x.id === p.id);
      if (prev && prev.updatedAt > p.updatedAt) return old;
      return [p, ...old.filter((x) => x.id !== p.id)];
    });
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
    const previousJob = sessionStorage.getItem("vibe.job");
    if (previousJob) {
      api<{ job: JobStatus }>("jobs/" + encodeURIComponent(previousJob))
        .then(({ job }) => {
          if (active) setJob(job);
        })
        .catch(() => {
          if (active) sessionStorage.removeItem("vibe.job");
        });
    }
    let socket: WebSocket, retry: ReturnType<typeof setTimeout>;
    function connect() {
      socket = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          "/ws",
      );
      socket.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          // Edits from any AI client or the CLI arrive here; local drafts are separate state.
          if (msg.type === "project:update") merge(msg.project);
          if (msg.type === "project:delete") drop(msg.id);
          if (msg.type === "job:update")
            setJob((old) => (old?.id === msg.job.id ? msg.job : old));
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
  const jobId = job?.id;
  useEffect(() => {
    if (!jobId) return;
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { job: j } = await api<{ job: JobStatus }>("jobs/" + jobId);
        if (!active) return;
        setJob(j);
        if (j.status === "failed") {
          sessionStorage.removeItem("vibe.job");
          setError(j.error || j.stageLabel);
          return;
        }
        if (j.status === "cancelled") {
          sessionStorage.removeItem("vibe.job");
          return;
        }
        if (j.status === "succeeded") {
          if (j.projectId && j.kind !== "setup_tool") {
            const { project: p } = await api<{ project: ProjectState }>(
              "projects/" + j.projectId,
            );
            if (!active) return;
            merge(p);
            if (
              currentId.current === p.id &&
              ["first_cut", "master_audio_color"].includes(j.kind)
            )
              setTab(j.kind === "first_cut" ? "review" : "motion");
          }
          sessionStorage.removeItem("vibe.job");
          return;
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
      if (active) timer = setTimeout(poll, 850);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [jobId]);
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
    sessionStorage.setItem("vibe.job", j.id);
    setJob(j);
  }
  async function cancelJob() {
    if (!job?.id) return;
    const { job: j } = await api<{ job: JobStatus }>(
      "jobs/" + encodeURIComponent(job.id) + "/cancel",
      "POST",
      {},
    );
    sessionStorage.removeItem("vibe.job");
    setJob(j);
  }
  const busy =
    pending > 0 || job?.status === "running" || job?.status === "queued";
  return {
    projects,
    project,
    id,
    tab,
    setTab,
    select,
    merge,
    drop,
    run,
    patch,
    launch,
    cancelJob,
    endpoint,
    busy,
    error,
    setError,
    job,
  };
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
