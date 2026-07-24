import { useEffect, useState } from "react";
import { useNow } from "@/hooks/useNow";
import { Download, ExternalLink, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { requestJson, taskPath } from "@/lib/api";
import { fmtBytes, relativeTime } from "@/lib/format";
import type { TaskRecord } from "@/lib/types";

export interface ArtifactFile { path: string; size: number; modifiedAt?: string }
interface Listing { files: ArtifactFile[]; truncated?: boolean }

const isImage = (path: string) => /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(path);

/**
 * The task's artifacts directory, refetched when an agent announces a file and
 * at every node boundary. Fetched rather than carried on the record: the
 * listing is a directory walk, so the record never grows with its files.
 */
export function useArtifacts(task: TaskRecord | null, tick: number) {
  const [listing, setListing] = useState<Listing | null>(null);
  const id = task?.id;
  const runsDone = task?.runs.filter((r) => r.status !== "running").length ?? 0;
  useEffect(() => setListing(null), [id]);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    requestJson<Listing>(taskPath(id, "/artifacts")).then((l) => alive && setListing(l)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [id, tick, runsDone]);
  return listing;
}

export function ArtifactGrid({ task, listing }: { task: TaskRecord; listing: Listing | null }) {
  useNow();
  const [open, setOpen] = useState<ArtifactFile | null>(null);
  if (!listing) return <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;
  if (!listing.files.length) {
    return (
      <p className="p-6 text-center text-sm text-muted-foreground">
        No artifacts yet. Whatever the agents write to $AF_ARTIFACTS shows up here, and it is kept after the workspace is
        cleaned.
      </p>
    );
  }
  const href = (path: string) => taskPath(task.id, `/artifacts/${path.split("/").map(encodeURIComponent).join("/")}`);
  // newest first: the screenshot that just landed is the one you came to see
  const files = [...listing.files].sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
  const images = files.filter((f) => isImage(f.path));
  const others = files.filter((f) => !isImage(f.path));
  const meta = (f: ArtifactFile) => `${fmtBytes(f.size)}${f.modifiedAt ? ` · ${relativeTime(f.modifiedAt)} ago` : ""}`;

  return (
    <div className="flex flex-col gap-4 p-3">
      <p className="text-xs text-muted-foreground">
        {listing.files.length}{listing.truncated ? "+" : ""} files · kept after the workspace is cleaned
      </p>
      {images.length > 0 && (
        <section className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2.5">
          {images.map((f) => (
            <button
              key={f.path}
              type="button"
              onClick={() => setOpen(f)}
              title={f.path}
              className="group flex flex-col overflow-hidden rounded-lg border bg-card text-left transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <span className="flex aspect-[4/3] items-center justify-center overflow-hidden bg-muted/60 bg-[conic-gradient(var(--muted)_25%,transparent_0_50%,var(--muted)_0_75%,transparent_0)] bg-[length:16px_16px]">
                <img
                  src={href(f.path)}
                  loading="lazy"
                  alt={f.path}
                  className="max-h-full max-w-full object-contain transition-transform group-hover:scale-[1.02]"
                />
              </span>
              <span className="flex flex-col gap-0.5 border-t px-2 py-1.5">
                <span className="truncate text-sm font-medium">{f.path}</span>
                <span className="text-xs text-muted-foreground">{meta(f)}</span>
              </span>
            </button>
          ))}
        </section>
      )}
      {others.length > 0 && (
        <section className="flex flex-col gap-1.5">
          {images.length > 0 && <h3 className="text-sm font-medium">Other files</h3>}
          {others.map((f) => (
            <a
              key={f.path}
              href={href(f.path)}
              target="_blank"
              rel="noopener"
              title={f.path}
              className="flex items-center gap-2.5 rounded-lg border bg-card px-2.5 py-2 transition-colors hover:bg-muted"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted">
                <FileText className="size-4 text-muted-foreground" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-medium">{f.path}</span>
                <span className="text-xs text-muted-foreground">{meta(f)}</span>
              </span>
              <span className="shrink-0 rounded bg-muted px-1.5 font-mono text-[11px] text-muted-foreground uppercase">
                {f.path.split(".").at(-1)?.slice(0, 5) ?? "file"}
              </span>
            </a>
          ))}
        </section>
      )}
      <Dialog open={!!open} onOpenChange={(o) => !o && setOpen(null)}>
        <DialogContent className="flex max-h-[92vh] flex-col gap-3 sm:max-w-[min(92vw,1400px)]">
          <DialogTitle className="truncate pr-8 text-sm">{open?.path}</DialogTitle>
          <DialogDescription className="text-sm">{open && meta(open)}</DialogDescription>
          {open && (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-md bg-muted/50">
              <img src={href(open.path)} alt={open.path} className="max-h-[75vh] max-w-full object-contain" />
            </div>
          )}
          {open && (
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" asChild>
                <a href={href(open.path)} download={open.path.split("/").at(-1)}><Download />Download</a>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <a href={href(open.path)} target="_blank" rel="noopener"><ExternalLink />Open in new tab</a>
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
