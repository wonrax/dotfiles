import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, phoneDialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, postJson, requestJson } from "@/lib/api";
import { repoName } from "@/lib/format";
import { cn } from "@/lib/utils";

interface RepoRow { name: string; path: string; vcs: string; base: string }
interface Issue { field?: string; message: string }
interface CheckResult {
  ok: boolean;
  id?: string;
  issues: Issue[];
  repos: { path: string; vcs: string; base?: string }[];
  lints: string[];
  workflow?: { name: string; nodes: string[] };
  existing?: { id: string; status: string; action: string };
}

const blankRepo = (): RepoRow => ({ name: "", path: "", vcs: "", base: "" });

/**
 * Builds a request with the shape of a request file and asks the daemon what
 * it would do while it is written: the id, each repo and the commit it would be
 * cut from, every problem next to its field. The daemon is the only validator.
 */
export function SpawnDialog({ open, onClose, onStarted }: { open: boolean; onClose: () => void; onStarted: (id: string, joined: boolean) => void }) {
  const [workflows, setWorkflows] = useState<string[]>([]);
  const [f, setF] = useState({
    title: "", task: "", workflow: "implement-review", effort: "", model: "", gates: "", rubric: "",
    key: "", maxCostUsd: "", setup: "", setupRequired: false, gh: false,
  });
  const [repos, setRepos] = useState<RepoRow[]>([blankRepo()]);
  const [touched, setTouched] = useState(false);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (!open) return;
    setF((x) => ({ ...x, title: "", task: "" }));
    setRepos([blankRepo()]);
    setTouched(false);
    setCheck(null);
    requestJson<Record<string, unknown>>("/api/workflows").then((w) => setWorkflows(Object.keys(w))).catch(() => {});
  }, [open]);

  const request = () => {
    const t = (s: string) => s.trim() || undefined;
    const filled = repos.filter((r) => r.path.trim());
    // deno-lint-ignore no-explicit-any
    const req: Record<string, any> = {
      title: t(f.title), task: f.task, workflow: f.workflow || undefined, effort: f.effort || undefined,
      model: t(f.model), gates: t(f.gates), rubric: t(f.rubric), key: t(f.key),
      maxCostUsd: f.maxCostUsd === "" ? undefined : Number(f.maxCostUsd), gh: f.gh || undefined,
    };
    if (t(f.setup)) req.setup = f.setupRequired ? { run: f.setup.trim(), required: true } : f.setup.trim();
    if (repos.length === 1 && filled.length === 1) {
      Object.assign(req, { repo: filled[0].path.trim(), vcs: filled[0].vcs || undefined, base: t(filled[0].base) });
    } else if (filled.length) {
      req.repos = filled.map((r) => ({
        path: r.path.trim(),
        ...(r.name.trim() ? { name: r.name.trim() } : {}),
        ...(r.vcs ? { vcs: r.vcs } : {}),
        ...(r.base.trim() ? { base: r.base.trim() } : {}),
      }));
    }
    return JSON.parse(JSON.stringify(req));
  };

  const runCheck = async () => {
    const mine = ++seq.current;
    try {
      const result = await postJson<CheckResult>("/api/spawn/check", request());
      if (mine === seq.current) setCheck(result);
      return result;
    } catch (e) {
      const result = { ok: false, issues: [{ message: (e as Error).message }], repos: [], lints: [] };
      if (mine === seq.current) setCheck(result);
      return result;
    }
  };

  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(runCheck, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f, repos, open]);

  // repos are `repos.N` to the daemon only when there are several; one repo is `repo`
  const filledIdx = repos.map((r, i) => (r.path.trim() ? i : -1)).filter((i) => i >= 0);
  const issues = (check?.issues ?? []).filter((i) => i.field !== "task" || touched);
  const issueFor = (field: string, row?: number) =>
    issues.filter((i) => {
      if (row === undefined) return i.field === field || i.field?.split(".")[0] === field;
      const m = i.field?.match(/^repos\.(\d+)(?:\.(\w+))?$/);
      if (m) return filledIdx[Number(m[1])] === row && (m[2] ?? "path") === field;
      return repos.length === 1 && row === 0 && (i.field === (field === "path" ? "repo" : field));
    });
  const placed = new Set<Issue>();
  const err = (list: Issue[]) => {
    list.forEach((i) => placed.add(i));
    return list.length ? <span className="text-sm text-destructive">{list.map((i) => i.message).join("; ")}</span> : null;
  };

  const submit = async () => {
    setTouched(true);
    const result = await runCheck();
    if (!result.ok) return;
    setBusy(true);
    try {
      const { id, joined } = await postJson<{ id: string; joined: boolean }>("/api/spawn", request());
      onStarted(id, joined);
      onClose();
    } catch (e) {
      // the check and the spawn disagree only if the world moved in between
      setCheck({ ok: false, issues: [{ field: (e as ApiError).field, message: (e as Error).message }], repos: [], lints: [] });
    } finally {
      setBusy(false);
    }
  };

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const setRepo = (i: number, patch: Partial<RepoRow>) =>
    setRepos((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  const body = (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ftitle">Title</Label>
        <Input id="ftitle" value={f.title} onChange={(e) => set("title", e.target.value)} placeholder="Add export support" autoFocus />
        {err(issueFor("title"))}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ftask">Task <span className="text-destructive">*</span></Label>
        <Textarea
          id="ftask"
          value={f.task}
          onChange={(e) => {
            setTouched(true);
            set("task", e.target.value);
          }}
          className="min-h-28"
          placeholder="Describe the outcome, constraints, and the files that matter…"
          aria-invalid={issueFor("task").length > 0}
        />
        {err(issueFor("task"))}
      </div>
      <fieldset className="flex flex-col gap-2 rounded-lg border p-3">
        <legend className="px-1 text-sm font-medium">Repositories</legend>
        <div className="hidden grid-cols-[7rem_1fr_5.5rem_8rem_auto] gap-2 text-sm text-muted-foreground md:grid">
          <span>Name</span><span>Path on the daemon's machine</span><span>VCS</span><span>Base</span><span className="w-7" />
        </div>
        {repos.map((r, i) => {
          const resolved = check?.repos.find((x) => r.path.trim() && (x.path === r.path.trim() || x.path.endsWith(r.path.trim().replace(/^~/, ""))));
          const rowErrs = [...issueFor("name", i), ...issueFor("path", i), ...issueFor("vcs", i), ...issueFor("base", i)];
          return (
            <div key={i} className="flex flex-col gap-1">
              <div className="grid grid-cols-[1fr_1fr_auto] gap-2 not-first:mt-2 md:grid-cols-[7rem_1fr_5.5rem_8rem_auto] md:not-first:mt-0 max-md:[&>:nth-child(2)]:order-first max-md:[&>:nth-child(2)]:col-span-3 max-md:[&>:first-child]:col-span-3">
                <Input value={r.name} onChange={(e) => setRepo(i, { name: e.target.value })} placeholder={r.path ? repoName(r.path) : "name"} className="h-8" aria-label={`Repo ${i + 1} name`} />
                <Input value={r.path} onChange={(e) => setRepo(i, { path: e.target.value })} placeholder="~/work/repo or /abs/path" className="h-8 font-mono text-sm" aria-label={`Repo ${i + 1} path`} aria-invalid={issueFor("path", i).length > 0} />
                <Select value={r.vcs || "detect"} onValueChange={(v) => setRepo(i, { vcs: v === "detect" ? "" : v })}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="detect">detect</SelectItem>
                    <SelectItem value="jj">jj</SelectItem>
                    <SelectItem value="git">git</SelectItem>
                  </SelectContent>
                </Select>
                <Input value={r.base} onChange={(e) => setRepo(i, { base: e.target.value })} placeholder="where it stands" className="h-8 font-mono text-sm" aria-label={`Repo ${i + 1} base`} />
                <Button type="button" variant="ghost" size="icon" className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive" disabled={repos.length === 1} onClick={() => setRepos((rs) => rs.filter((_, j) => j !== i))} aria-label={`Remove repo ${i + 1}`} title="Remove this repo">
                  <Trash2 />
                </Button>
              </div>
              {resolved && (
                <span className="flex items-center gap-1 text-sm text-st-ok">
                  <Check className="size-3" />{resolved.vcs} · cut from {resolved.base ?? "where the checkout stands"}
                </span>
              )}
              {err(rowErrs)}
            </div>
          );
        })}
        <div className="flex items-center gap-3">
          <Button type="button" variant="outline" size="xs" onClick={() => setRepos((rs) => [...rs, blankRepo()])}><Plus />Add repo</Button>
          <span className="text-sm text-muted-foreground">
            {repos.length > 1
              ? "Checked out side by side under these names; nodes get $AF_BASE_<NAME> and $AF_DIFF."
              : filledIdx.length
              ? "The checkout is the working directory. Add another to span several repos."
              : "No repo: a scratch directory, for setup to clone into."}
          </span>
        </div>
      </fieldset>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label>Workflow</Label>
          <Select value={f.workflow} onValueChange={(v) => set("workflow", v)}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {(workflows.length ? workflows : ["implement-review"]).map((w) => <SelectItem key={w} value={w}>{w}</SelectItem>)}
            </SelectContent>
          </Select>
          {err(issueFor("workflow"))}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label>Reasoning effort</Label>
          <Select value={f.effort || "default"} onValueChange={(v) => set("effort", v === "default" ? "" : v)}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              {["default", "low", "medium", "high"].map((e) => <SelectItem key={e} value={e}>{e === "default" ? "Default" : e}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="fmodel">Model</Label>
          <Input id="fmodel" value={f.model} onChange={(e) => set("model", e.target.value)} placeholder="default" />
          {err(issueFor("model"))}
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="fgates">Verification command</Label>
          <Input id="fgates" value={f.gates} onChange={(e) => set("gates", e.target.value)} className="font-mono text-sm" placeholder="nix develop -c cargo test" />
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="frubric">Review rubric</Label>
        <Textarea id="frubric" value={f.rubric} onChange={(e) => set("rubric", e.target.value)} className="min-h-16" placeholder="What the reviewer should hold this to beyond the task" />
      </div>
      <Collapsible>
        <CollapsibleTrigger className="group flex items-center gap-1 text-sm font-medium">
          <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90" />More: key, ceiling, setup, token
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3 flex flex-col gap-3">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="fkey">Key</Label>
              <Input id="fkey" value={f.key} onChange={(e) => set("key", e.target.value)} className="font-mono text-sm" placeholder="pr:412" />
              {err(issueFor("key"))}
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="fcost">Cost ceiling (USD)</Label>
              <Input id="fcost" type="number" min="0" step="any" value={f.maxCostUsd} onChange={(e) => set("maxCostUsd", e.target.value)} placeholder="none" />
              {err(issueFor("maxCostUsd"))}
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="fsetup">Setup command</Label>
            <Input id="fsetup" value={f.setup} onChange={(e) => set("setup", e.target.value)} className="font-mono text-sm" placeholder="nix develop -c true" />
            {err(issueFor("setup"))}
          </div>
          <div className="flex flex-wrap gap-5 text-sm">
            <label className="flex items-center gap-2"><Checkbox checked={f.setupRequired} onCheckedChange={(v) => set("setupRequired", v === true)} />setup must succeed</label>
            <label className="flex items-center gap-2"><Checkbox checked={f.gh} onCheckedChange={(v) => set("gh", v === true)} />give it a GitHub token</label>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );

  const loose = issues.filter((i) => !placed.has(i));
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className={cn("max-h-[92vh] overflow-y-auto md:max-w-3xl", phoneDialog)}>
        <DialogHeader><DialogTitle>New task</DialogTitle></DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="flex flex-col gap-4"
        >
          {body}
          <div className="flex flex-col gap-1 rounded-lg bg-muted/60 p-3 text-sm">
            {check?.existing
              ? <span>Key held by <b>{check.existing.id}</b> ({check.existing.status}): starting would {check.existing.action} it instead of creating a task.</span>
              : check?.id
              ? (
                <span>
                  Starts <b className="font-mono">{check.id}</b>
                  {check.workflow ? ` · ${check.workflow.name}: ${check.workflow.nodes.join(" → ")}` : ""}
                </span>
              )
              : <span className="text-muted-foreground">Write the task to see what it would do.</span>}
            {check?.lints.map((l) => <span key={l} className="text-st-you">{l}</span>)}
            {loose.map((i, n) => <span key={n} className="text-destructive">{i.field ? `${i.field}: ` : ""}{i.message}</span>)}
          </div>
          <DialogFooter className="items-center">
            <span className={cn("mr-auto text-sm text-muted-foreground", issues.length && "text-destructive")}>
              {issues.length ? `${issues.length} problem${issues.length === 1 ? "" : "s"} to fix` : ""}
            </span>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? "Starting…" : "Start task"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
