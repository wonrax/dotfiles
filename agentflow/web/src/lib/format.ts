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
