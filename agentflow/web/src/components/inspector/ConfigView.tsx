import { useEffect, useState } from "react";
import { ArrowRight } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { postJson, taskPath } from "@/lib/api";
import { conversationWords, execOf, nodeKind, threadMates } from "@/lib/status";
import type { OutcomeContract, TaskRecord, WorkflowNode } from "@/lib/types";

function describeOutcome(outcome: OutcomeContract) {
  if (outcome.kind === "pattern") return `pattern /${outcome.pattern}/ · labels ${Object.values(outcome.map).join(", ")}`;
  const labels = outcome.schema?.properties?.[outcome.label]?.enum as string[] | undefined;
  return `schema routed on "${outcome.label}"${labels ? ` (${labels.join(" | ")})` : ""}`;
}

/**
 * The node's definition, with its run template and its follow-up editable. The
 * two are saved independently: they say different things on purpose (the
 * first visit's brief and what a revisit on the same thread is told), so
 * editing one never rewrites the other.
 */
export function ConfigView({ task, node, onSaved }: { task: TaskRecord; node: WorkflowNode; onSaved: (t: TaskRecord) => void }) {
  const [run, setRun] = useState(node.run ?? "");
  const [followUp, setFollowUp] = useState(node.followUp ?? "");
  // a different node, or someone else saving the graph, resets the drafts
  useEffect(() => {
    setRun(node.run ?? "");
    setFollowUp(node.followUp ?? "");
  }, [node.id, node.run, node.followUp]);

  const exec = execOf(node);
  const shell = exec === "shell";
  const agent = exec === "claude" || exec === "codex" || exec === "copilot";
  const dirty = run !== (node.run ?? "") || followUp !== (node.followUp ?? "");

  const save = async (interrupt: boolean) => {
    const workflow = structuredClone(task.workflow);
    const target = workflow.nodes.find((n) => n.id === node.id)!;
    target.run = run;
    if (followUp.trim()) target.followUp = followUp;
    else delete target.followUp;
    try {
      onSaved(await postJson<TaskRecord>(taskPath(task.id, "/workflow"), { workflow, interrupt }));
      toast.success(interrupt ? "Saved; node interrupted" : "Saved; applies at the next node boundary");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const edges = task.workflow.edges.filter((e) => e.from === node.id || e.to === node.id);
  const facts: [string, string][] = [
    ["Node", node.id],
    ["Execution", nodeKind(node)],
    ...(execOf(node) !== "wait" && execOf(node) !== "shell"
      ? [["Conversation", conversationWords(node)] as [string, string]]
      : []),
    ...(threadMates(task.workflow.nodes, node).length
      ? [["Shared with", threadMates(task.workflow.nodes, node).map((n) => n.label ?? n.id).join(", ")] as [string, string]]
      : []),
    ["Visit limit", node.maxVisits === 0 ? "none" : String(node.maxVisits ?? 10)],
    ...(node.accepts ? [["Accepts", node.accepts.join(", ")] as [string, string]] : []),
    ...(node.effects ? [["Effects", node.effects] as [string, string]] : []),
    ...(node.model || node.effort ? [["Model", [node.model, node.effort].filter(Boolean).join(" · ")] as [string, string]] : []),
  ];
  return (
    <div className="flex flex-col gap-4 p-3">
      {node.description && <p className="text-sm text-muted-foreground">{node.description}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        {facts.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-mono break-all">{v}</dd>
          </div>
        ))}
      </dl>
      {node.outcome && (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-medium">Outcome</h3>
          <p className="rounded-md bg-muted px-2.5 py-1.5 font-mono text-sm">{describeOutcome(node.outcome)}</p>
        </section>
      )}
      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-medium">Routing</h3>
        {edges.length
          ? edges.map((e, i) => (
            <div key={i} className="flex items-center gap-1.5 text-sm">
              <Badge variant="outline" className="font-mono">{e.from}</Badge>
              <span className="flex items-center gap-1 font-mono text-muted-foreground">
                {e.when ?? "ok"}<ArrowRight className="size-3" />
              </span>
              <Badge variant="outline" className="font-mono">{e.to}</Badge>
              <span className="ml-auto text-xs text-muted-foreground">{e.to === node.id ? "inbound" : "outbound"}</span>
            </div>
          ))
          : <span className="text-sm text-muted-foreground">No routes</span>}
      </section>
      <section className="flex flex-col gap-1.5">
        <Label htmlFor="configrun" className="text-sm">{shell ? "Command" : "Prompt template"}</Label>
        <Textarea
          id="configrun"
          value={run}
          onChange={(e) => setRun(e.target.value)}
          spellCheck={false}
          className="min-h-48 font-mono text-sm leading-relaxed"
        />
      </section>
      {agent && (
        <section className="flex flex-col gap-1.5">
          <Label htmlFor="configfollowup" className="text-sm">Follow-up prompt</Label>
          <p className="text-xs text-muted-foreground">
            What a revisit on the same session thread is told instead of the full template. Empty sends the template again.
          </p>
          <Textarea
            id="configfollowup"
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            spellCheck={false}
            placeholder={node.session && node.session !== "none" ? "No follow-up: revisits get the run template" : "Only used when the node shares a session"}
            className="min-h-32 font-mono text-sm leading-relaxed"
          />
        </section>
      )}
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={!dirty} onClick={() => save(false)}>Save</Button>
        <Button size="sm" variant="destructive" disabled={!dirty} onClick={() => save(true)}>Save + interrupt</Button>
        <span className="text-xs text-muted-foreground">Applies at the next node boundary.</span>
      </div>
    </div>
  );
}
