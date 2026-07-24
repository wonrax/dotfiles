import { useCallback, useEffect, useState } from "react";

export type Tab = "overview" | "node" | "events" | "artifacts" | "details";
const TABS: Tab[] = ["overview", "node", "events", "artifacts", "details"];

/** where the app is, kept in the address as #task/tab/node so a reload and the back gesture both work */
export interface Route {
  task: string | null;
  tab: Tab;
  node: string | null;
}

const read = (): Route => {
  const [task, tab, node] = location.hash.slice(1).split("/").map(decodeURIComponent);
  return { task: task || null, tab: TABS.includes(tab as Tab) ? tab as Tab : "overview", node: node || null };
};

const write = ({ task, tab, node }: Route) => {
  if (!task) return location.pathname;
  const parts = [task, ...(tab === "overview" && !node ? [] : [tab]), ...(node ? [node] : [])];
  return `#${parts.map(encodeURIComponent).join("/")}`;
};

export function useRoute() {
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onMove = () => setRoute(read());
    addEventListener("popstate", onMove);
    addEventListener("hashchange", onMove);
    return () => {
      removeEventListener("popstate", onMove);
      removeEventListener("hashchange", onMove);
    };
  }, []);
  /** `push` makes it a step the back gesture undoes */
  const go = useCallback((to: Partial<Route>, push = false) => {
    const next = { ...read(), ...to };
    history[push ? "pushState" : "replaceState"]({ app: true }, "", write(next));
    setRoute(next);
  }, []);
  return { route, go };
}
