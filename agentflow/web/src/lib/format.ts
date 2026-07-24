export const formatMoney = (value?: number) =>
  value ? `$${value.toFixed(value < 0.01 ? 4 : 2)}` : "—";

export const relativeTime = (value: string) => {
  const seconds = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 45) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
};

/** how long until a timer fires */
export const inTime = (value: string) => {
  const seconds = (new Date(value).getTime() - Date.now()) / 1000;
  if (seconds <= 30) return "any moment";
  if (seconds < 3600) return `in ${Math.ceil(seconds / 60)}m`;
  if (seconds < 86400) {
    return `in ${Math.floor(seconds / 3600)}h ${Math.ceil((seconds % 3600) / 60)}m`;
  }
  return `in ${Math.floor(seconds / 86400)}d`;
};

/** precision follows magnitude: a tenth of a second matters on a poller's shell visit */
export const formatDuration = (ms: number) => {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
};

/** a clock time, dated only when it is not today's */
export const clockTime = (value: string) => {
  const at = new Date(value);
  const day = at.toDateString() === new Date().toDateString()
    ? ""
    : `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })} `;
  return day + at.toLocaleTimeString();
};

export const fmtTokens = (n: number) =>
  n >= 1000000 ? `${+(n / 1000000).toFixed(1)}M` : `${+(n / 1000).toFixed(1)}k`;
export const fmtBytes = (n: number) =>
  n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`;

export const repoName = (path?: string) => path?.split("/").filter(Boolean).at(-1) ?? "scratch";
export const reposLabel = (repo?: string, repos?: string[]) =>
  repos?.length ? repos.map(repoName).join(" + ") : repoName(repo);

/** what a task touches, short enough for a row: one or two names, or a count */
export const reposShort = (repo?: string, repos?: string[]) => {
  const names = (repos?.length ? repos : repo ? [repo] : []).map(repoName);
  return names.length > 2 ? `${names.length} repos` : names.join(" + ");
};

/** folders that hold many unrelated checkouts, and so say nothing about which project one is */
const GENERIC = new Set([
  "src", "code", "work", "projects", "project", "repos", "repo", "dev", "git", "github", "gitlab",
  "workspace", "workspaces", "Developer", "Documents", "Desktop", "tmp",
]);
const isHome = (parts: string[]) =>
  parts.length === 0 || (parts.length <= 2 && ["home", "Users", "root"].includes(parts[0]));

/**
 * The project a task belongs to: the folder its checkouts sit in together. A
 * task over nine repos of one product and a task over one of them land in the
 * same section, where a section per repo set split one product into as many
 * sections as there were combinations. A checkout kept straight in a catch-all
 * folder (~/src, ~/work, home) is its own project.
 */
export const projectOf = (repo?: string, repos?: string[]): { id: string; label: string; title: string } => {
  const paths = repos?.length ? repos : repo ? [repo] : [];
  if (!paths.length) return { id: "scratch", label: "scratch", title: "No repository" };
  const split = paths.map((p) => p.split("/").filter(Boolean));
  const dirs = split.map((p) => p.slice(0, -1));
  const common: string[] = [];
  for (let i = 0; dirs.every((d) => i < d.length && d[i] === dirs[0][i]); i++) common.push(dirs[0][i]);
  const generic = isHome(common) || GENERIC.has(common.at(-1)!);
  if (!generic) {
    return { id: "/" + common.join("/"), label: common.at(-1)!, title: "/" + common.join("/") };
  }
  if (paths.length === 1) return { id: paths[0], label: repoName(paths[0]), title: paths[0] };
  // checkouts from unrelated places: their own section, named by what they are
  const label = reposShort(undefined, paths);
  return { id: paths.slice().sort().join("|"), label, title: paths.join("\n") };
};

/**
 * The only shape a value may become a link in: metadata and refs are written
 * from inside containers, and `javascript:` in an href would be a container
 * reaching the daemon's API through the operator's browser.
 */
export const isHttp = (value: unknown): value is string =>
  typeof value === "string" && /^https?:\/\/\S+$/.test(value);

export const prLabel = (url: string) => {
  const m = url.match(/\/(?:pull|pulls|merge_requests|pull-requests)\/(\d+)/);
  return m ? `PR #${m[1]}` : "PR";
};

/** `pr` and `pr.<name>` are the task's PRs, `pr` first; mirrors prsOf() in src/store.ts */
export const isPrKey = (key: string) => key === "pr" || /^pr\.[A-Za-z0-9._-]+$/.test(key);
export const prsOf = (meta?: Record<string, string>): string[] => {
  const keys = Object.keys(meta ?? {}).filter(isPrKey).sort((a, b) =>
    a === "pr" ? -1 : b === "pr" ? 1 : a.localeCompare(b)
  );
  return [...new Set(keys.map((k) => meta![k]).filter(isHttp))];
};

/** "#12", or "repo#12" when PRs from more than one repo sit side by side */
export const prShort = (url: string, all: string[]) => {
  const repoOf = (u: string) => u.match(/^https?:\/\/[^/]+\/(?:[^/]+\/)*?([^/]+)\/(?:-\/)?(?:pull|pulls|merge_requests|pull-requests)\//)?.[1];
  const label = prLabel(url).replace(/^PR /, "");
  const repos = new Set(all.map(repoOf));
  return repos.size > 1 && repoOf(url) ? `${repoOf(url)}${label}` : label;
};

export const short = (value: unknown, length: number) => {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > length ? `${text.slice(0, length)}…` : text;
};

/** Mirrors contextWindow() in src/engine.ts. */
export function contextWindow(model?: string) {
  if (!model) return undefined;
  const id = model.replace(/^(?:us|eu|apac)\.|^anthropic\./, "");
  if (/\[1m\]$/.test(id)) return 1000000;
  if (/^claude-haiku/.test(id) || /^claude-3/.test(id)) return 200000;
  if (/^claude-(?:opus|sonnet)-4-[0-5]\b/.test(id)) return 200000;
  if (/^claude-(?:opus|sonnet|fable|mythos)-/.test(id)) return 1000000;
  return undefined;
}
