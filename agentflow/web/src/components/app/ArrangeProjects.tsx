import { useEffect, useRef, useState } from "react";
import { GripVertical } from "lucide-react";
import { cn } from "@/lib/utils";

export interface Project {
  id: string;
  label: string;
}

/** a drag under way: which project, and where the pointer took hold of the page */
export interface Grab {
  id: string;
  y: number;
}

const ROW = 40;

/**
 * The projects as a bare list while one is dragged. Sections are screens long
 * once open, so dragging them as they are would mean dragging past thirty rows
 * to move up one; here every project is one row and all of them are in reach.
 */
export function ArrangeProjects(
  { projects, grab, onDone }: { projects: Project[]; grab: Grab; onDone: (ids: string[]) => void },
) {
  const box = useRef<HTMLDivElement>(null);
  const [order, setOrder] = useState(() => projects.map((p) => p.id));
  const [y, setY] = useState(grab.y);
  /** where the list starts, so that the row picked up is already under the pointer */
  const [top, setTop] = useState<number | null>(null);
  const from = useRef(projects.findIndex((p) => p.id === grab.id));
  const latest = useRef(order);
  latest.current = order;

  useEffect(() => {
    const el = box.current!;
    const rect = el.getBoundingClientRect();
    const height = projects.length * ROW;
    const wanted = grab.y - rect.top - (from.current + 0.5) * ROW;
    const start = Math.max(8, Math.min(wanted, rect.height - height - 8));
    setTop(start);
    const move = (e: PointerEvent) => {
      setY(e.clientY);
      const over = e.clientY - rect.top - start + el.scrollTop;
      const at = Math.max(0, Math.min(projects.length - 1, Math.floor(over / ROW)));
      setOrder((held) => {
        if (held[at] === grab.id) return held;
        const next = held.filter((id) => id !== grab.id);
        next.splice(at, 0, grab.id);
        return next;
      });
      // more projects than fit: the edges scroll
      if (e.clientY < rect.top + 32) el.scrollTop -= 12;
      else if (e.clientY > rect.bottom - 32) el.scrollTop += 12;
    };
    const stop = (save: boolean) => () => onDone(save ? latest.current : projects.map((p) => p.id));
    const drop = stop(true), cancel = stop(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && cancel();
    addEventListener("pointermove", move);
    addEventListener("pointerup", drop);
    addEventListener("pointercancel", cancel);
    addEventListener("keydown", key);
    return () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", drop);
      removeEventListener("pointercancel", cancel);
      removeEventListener("keydown", key);
    };
    // the drag is over when this unmounts; what it started with does not change under it
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rect = box.current?.getBoundingClientRect();
  const labels = new Map(projects.map((p) => [p.id, p.label]));
  return (
    <div ref={box} className="absolute inset-0 z-20 cursor-grabbing overflow-y-auto bg-sidebar select-none">
      {top !== null && (
        <div className="relative mx-2" style={{ height: projects.length * ROW, marginTop: top }}>
          {projects.map(({ id }) => {
            const held = id === grab.id;
            const at = held && rect
              ? y - rect.top - top + box.current!.scrollTop - ROW / 2
              : order.indexOf(id) * ROW;
            return (
              <div
                key={id}
                className={cn(
                  "absolute inset-x-0 top-0 flex items-center gap-2 rounded-md px-2.5 text-sm font-medium",
                  held
                    ? "z-10 bg-background shadow-md ring-1 ring-border"
                    : "text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
                )}
                style={{ height: ROW, transform: `translateY(${at}px)` }}
              >
                <span className="min-w-0 flex-1 truncate">{labels.get(id)}</span>
                <GripVertical className="size-4 shrink-0 text-muted-foreground" />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
