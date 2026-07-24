import { cn } from "@/lib/utils";
import { type Tone, toneBg } from "@/lib/status";

/** A status dot that sits on the text's centre line; `pulse` for something working now. */
export function StatusDot({ tone, pulse, className }: { tone: Tone; pulse?: boolean; className?: string }) {
  return (
    <span className={cn("relative inline-flex size-2 shrink-0", className)} aria-hidden>
      {pulse && <span className={cn("absolute inset-0 animate-ping rounded-full opacity-60", toneBg[tone])} />}
      <span className={cn("relative inline-flex size-2 rounded-full", toneBg[tone])} />
    </span>
  );
}
