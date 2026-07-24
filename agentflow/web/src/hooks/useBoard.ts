import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { postJson, requestJson } from "@/lib/api";
import { openLive } from "@/lib/live";
import type { TaskSummary } from "@/lib/types";

interface BoardFrame {
  /** this is every task, not only the changed ones */
  all: boolean;
  set: TaskSummary[];
  gone: string[];
  /** the projects as arranged, when that changed */
  order?: string[];
}

const newestFirst = (a: TaskSummary, b: TaskSummary) => b.createdAt.localeCompare(a.createdAt);

/** The task list, live off /api/board/live, and whether that stream is up. */
export function useBoard() {
  const [tasks, setTasks] = useState<TaskSummary[] | null>(null);
  const [live, setLive] = useState(false);
  const [order, setOrder] = useState<string[]>([]);

  const reload = useCallback(async () => {
    setTasks(await requestJson<TaskSummary[]>("/api/board"));
  }, []);

  useEffect(() =>
    openLive({
      url: () => "/api/board/live",
      onState: setLive,
      on: {
        board: ({ all, set, gone, order }: BoardFrame) => {
          if (order) setOrder(order);
          setTasks((prev) => {
            const next = new Map((all ? [] : prev ?? []).map((t) => [t.id, t]));
            for (const t of set) next.set(t.id, t);
            for (const id of gone) next.delete(id);
            return [...next.values()].sort(newestFirst);
          });
        },
      },
    }), []);

  /** shown at once, and kept by the daemon for every browser that looks at it */
  const arrange = useCallback((projects: string[]) => {
    setOrder(projects);
    postJson("/api/board/order", { projects }).catch((e) => toast.error((e as Error).message));
  }, []);

  return { tasks, live, reload, order, arrange };
}
