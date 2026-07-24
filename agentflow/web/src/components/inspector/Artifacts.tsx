import { useState } from "react";
import { useNow } from "@/hooks/useNow";
import { Download, ExternalLink, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, phoneDialog } from "@/components/ui/dialog";
import { taskPath } from "@/lib/api";
import { fmtBytes, relativeTime } from "@/lib/format";
import type { ArtifactFile, ArtifactListing, TaskRecord } from "@/lib/types";

const ago = (at: string) => {
  const t = relativeTime(at);
  return t === "now" ? "just now" : `${t} ago`;
};

const isImage = (path: string) => /\.(png|jpe?g|gif|webp|svg|avif)$/i.test(path);

export function ArtifactGrid({ task, listing }: { task: TaskRecord; listing: ArtifactListing | null }) {
  useNow();
  const [openPath, setOpenPath] = useState<string | null>(null);
  if (!listing) return <p className="p-6 text-center text-sm text-muted-foreground">Loading…</p>;
  if (!listing.files.length) {
    return (
      <p className="p-6 text-center text-sm text-muted-foreground">
        No artifacts yet. Whatever the agents write to $AF_ARTIFACTS shows up here, and it is kept after the workspace is
        cleaned.
      </p>
    );
  }
  // the version is in the address: an image already on the page is only drawn
  // again when its address changes, however fresh the file behind it is
  const href = (f: ArtifactFile) =>
    taskPath(task.id, `/artifacts/${f.path.split("/").map(encodeURIComponent).join("/")}`) +
    `?v=${encodeURIComponent(`${f.modifiedAt ?? ""}-${f.size}`)}`;
  // by path, so that a file overwritten while it is open shows its new version
  const open = listing.files.find((f) => f.path === openPath);
  // newest first: the screenshot that just landed is the one you came to see
  const files = [...listing.files].sort((a, b) => (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? ""));
  const images = files.filter((f) => isImage(f.path));
  const others = files.filter((f) => !isImage(f.path));
  const meta = (f: ArtifactFile) => `${fmtBytes(f.size)}${f.modifiedAt ? ` · ${ago(f.modifiedAt)}` : ""}`;

  return (
    <div className="flex flex-col gap-4 p-3">
      <p className="text-xs text-muted-foreground">
        {listing.files.length}{listing.truncated ? "+" : ""} files · kept after the workspace is cleaned
      </p>
      {images.length > 0 && (
        <section className="grid grid-cols-[repeat(auto-fill,minmax(min(150px,45%),1fr))] gap-2.5">
          {images.map((f) => (
            <button
              key={f.path}
              type="button"
              onClick={() => setOpenPath(f.path)}
              title={f.path}
              className="group flex flex-col overflow-hidden rounded-lg border bg-card text-left transition-shadow hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <span className="flex aspect-[4/3] items-center justify-center overflow-hidden bg-muted/60 bg-[conic-gradient(var(--muted)_25%,transparent_0_50%,var(--muted)_0_75%,transparent_0)] bg-[length:16px_16px]">
                <img
                  src={href(f)}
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
              href={href(f)}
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
      <Dialog open={!!open} onOpenChange={(o) => !o && setOpenPath(null)}>
        <DialogContent className={`flex max-h-[92vh] flex-col gap-3 md:max-w-[min(92vw,1400px)] ${phoneDialog}`}>
          <DialogTitle className="truncate pr-8 text-sm">{open?.path}</DialogTitle>
          <DialogDescription className="text-sm">{open && meta(open)}</DialogDescription>
          {open && (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-md bg-muted/50">
              <img src={href(open)} alt={open.path} className="max-h-[75vh] max-w-full object-contain" />
            </div>
          )}
          {open && (
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" asChild>
                <a href={href(open)} download={open.path.split("/").at(-1)}><Download />Download</a>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <a href={href(open)} target="_blank" rel="noopener"><ExternalLink />Open in new tab</a>
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
