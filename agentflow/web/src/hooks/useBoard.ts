import { useCallback, useEffect, useState } from "react";
import { requestJson } from "@/lib/api";
import type { TaskSummary } from "@/lib/types";

/** The task list, live off /api/board/events, and whether that stream is up. */
export function useBoard() {
  const [tasks, setTasks] = useState<TaskSummary[] | null>(null);
  const [live, setLive] = useState(false);

  const reload = useCallback(async () => {
    setTasks(await requestJson<TaskSummary[]>("/api/board"));
  }, []);

  useEffect(() => {
    reload().catch(() => setTasks([]));
    const source = new EventSource("/api/board/events");
    source.onopen = () => setLive(true);
    source.onerror = () => setLive(false);
    source.addEventListener("board", (event) => setTasks(JSON.parse((event as MessageEvent).data)));
    return () => source.close();
  }, [reload]);

  return { tasks, live, reload };
}
