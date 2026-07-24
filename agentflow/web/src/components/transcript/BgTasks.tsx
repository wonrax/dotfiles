import { useEffect, useRef, useState } from "react";
import { BotIcon, ChevronUpIcon, TerminalIcon, WrenchIcon } from "lucide-react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { StatusDot } from "@/components/app/StatusDot";
import { fmtTokens, formatDuration } from "@/lib/format";
import { useNow } from "@/hooks/useNow";
import { cn } from "@/lib/utils";
import { type BgTask, isLive } from "./parse";
import { PromptMessage, shortDuration, ToolInputView, ToolOutputView, TranscriptItems } from "./Transcript";

const kindIcon = (t: BgTask) => (t.kind === "agent" ? BotIcon : t.kind === "shell" ? TerminalIcon : WrenchIcon);

const tally = (t: BgTask) =>
  [
    t.progress?.toolUses ? `${t.progress.toolUses} tools` : null,
    t.progress?.tokens ? `${fmtTokens(t.progress.tokens)} tok` : null,
    t.progress?.durationMs ? formatDuration(t.progress.durationMs) : null,
  ].filter(Boolean).join(" · ");

/**
 * What the running turn has going beside it, as the top edge of the note box:
 * a background subagent's work happens far above, under the call that started
 * it, or nowhere in this visit at all when an earlier one started it and this
 * one only woke it with SendMessage.
 */
export function BackgroundStrip({ tasks, onOpen }: { tasks: BgTask[]; onOpen: (id: string) => void }) {
  const now = useNow();
  const [open, setOpen] = useState(false);
  if (!tasks.length) return null;
  return (
    <div className="border-b bg-muted/50 text-[13px]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left leading-5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        <StatusDot tone="run" pulse />
        {tasks.length === 1 ? "1 task" : `${tasks.length} tasks`} in the background
        <ChevronUpIcon className={cn("ml-auto size-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="flex max-h-44 flex-col overflow-y-auto overscroll-contain px-1 pb-1.5">
          {tasks.map((t) => {
            const Icon = kindIcon(t);
            const ms = t.startedAt ? now - t.startedAt : t.progress?.durationMs;
            return (
              <button
                key={t.id}
                type="button"
                title={tally(t)}
                onClick={() => onOpen(t.id)}
                className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left leading-5 text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <Icon className="size-3.5 shrink-0" />
                <span className={cn("truncate font-medium text-foreground", t.progress?.step ? "max-w-[60%] shrink-0" : "min-w-0 flex-1")}>
                  {t.description || t.id}
                </span>
                {t.progress?.step ? <span className="min-w-0 flex-1 truncate">{t.progress.step}</span> : null}
                {ms !== undefined ? <span className="shrink-0 font-mono text-xs tabular-nums">{shortDuration(Math.max(0, ms))}</span> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** one background task or subagent, every call on it in order: the spawn, then each resume */
export function BgTaskSheet(
  { task, running, onClose }: { task?: BgTask; running: boolean; onClose: () => void },
) {
  const pane = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const open = task !== undefined;
  useEffect(() => {
    if (!open) return;
    pinned.current = true;
    // the content mounts inside a portal a frame after open flips
    let ro: ResizeObserver | undefined;
    const frame = requestAnimationFrame(() => {
      const el = pane.current, body = inner.current;
      if (!el || !body) return;
      const follow = () => {
        if (pinned.current) el.scrollTop = el.scrollHeight;
      };
      follow();
      ro = new ResizeObserver(follow);
      ro.observe(body);
    });
    return () => {
      cancelAnimationFrame(frame);
      ro?.disconnect();
    };
  }, [open, task?.id]);

  const live = task ? isLive(task) && running : false;
  const Icon = task ? kindIcon(task) : BotIcon;
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent>
        {task && (
          <>
            <SheetHeader>
              <SheetTitle className="flex items-center gap-2">
                <Icon className="size-4 text-muted-foreground" />
                {task.description || task.id}
              </SheetTitle>
              <SheetDescription className="flex items-center gap-1.5 font-mono">
                {live ? <StatusDot tone="run" pulse /> : null}
                <span>{live ? "running" : task.status === "running" ? "ended with the visit" : task.status}</span>
                {tally(task) ? <span>· {tally(task)}</span> : null}
                <span className="truncate">· {task.id}</span>
              </SheetDescription>
            </SheetHeader>
            <div
              ref={pane}
              className="min-h-0 flex-1 overflow-y-auto"
              onScroll={(e) => {
                const el = e.currentTarget;
                pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
              }}
            >
              <div ref={inner} className="flex flex-col gap-3 p-4 text-sm">
                {task.calls.map((call, i) => {
                  // deno-lint-ignore no-explicit-any
                  const input = (call.input ?? {}) as any;
                  const last = i === task.calls.length - 1;
                  return (
                    <section key={call.id} className="flex flex-col gap-2">
                      {i > 0 && <Marker text={`Resumed · call ${i + 1}`} />}
                      {call.name === "SendMessage" && typeof input.message === "string"
                        ? <PromptMessage prompt={input.message} label="Resumed with" />
                        : typeof input.prompt === "string"
                        ? <PromptMessage prompt={input.prompt} label={input.subagent_type ? `Brief · ${input.subagent_type}` : "Brief"} />
                        : <ToolInputView tool={call} />}
                      {call.children?.length
                        ? <TranscriptItems items={call.children} running={live && last} />
                        : (
                          <p className="text-xs text-muted-foreground">
                            {live && last
                              ? <Shimmer as="span">Working… its steps stream here as it reports them</Shimmer>
                              : "Nothing of its own work reached this log."}
                          </p>
                        )}
                      {call.output !== undefined && !(task.kind === "agent" && call.children?.length && !call.isError)
                        ? <ToolOutputView text={call.output} error={call.isError} />
                        : null}
                    </section>
                  );
                })}
                {task.summary
                  ? (
                    <div className={cn("rounded-md border bg-muted/40 px-3 py-2 text-sm")}>
                      <div className="mb-1 font-medium text-xs text-muted-foreground uppercase tracking-wide">
                        Ended · {task.status}
                      </div>
                      {task.summary}
                    </div>
                  )
                  : null}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function Marker({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border" />
      <span className="shrink-0">{text}</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}
