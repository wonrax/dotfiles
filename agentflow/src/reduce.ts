/**
 * Built-in deterministic steps: join classifiers and `reduce` nodes. Nothing in
 * here runs a process or asks a model, which is the point of them. A decision
 * like "does this finding have a majority" is arithmetic, and handing it to a
 * model would put one model's judgement back over a panel that exists so that
 * no single model decides.
 */
import type { BranchResult, WorkflowDef } from "./model.ts";

/** what a join records in `task.data[joinId]` */
export interface JoinData {
  label: string;
  /** per branch head, what the branch ended on */
  branches: Record<string, BranchResult>;
  /** branch heads in the order the fork's edges list them */
  order: string[];
  /** whatever the join's classifier added */
  [extra: string]: unknown;
}

export interface Reduced {
  label: string;
  data: Record<string, unknown>;
}

/** session key of a branch head, which is how one reviewer is recognised across rounds */
type MemberKey = (head: string) => string;

const memberKeyOf = (wf: WorkflowDef): MemberKey => (head) => {
  const node = wf.nodes.find((n) => n.id === head);
  return node?.session && node.session !== "none" ? node.session : head;
};

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];

/* ------------------------------------------------------------------ Delphi */

/** one blocking problem a reviewer raised in the blind round, numbered for the cross-exam */
export interface Finding {
  id: string;
  text: string;
  /** the anonymous letter of the reviewer who raised it */
  by: string;
  /** that reviewer's session key; never shown to other reviewers */
  member: string;
}

/** a blind-round reply that can count: a verdict object, not a fallback */
const verdictOf = (b: BranchResult | undefined) => {
  const d = asRecord(b?.data);
  if (!d || (d.verdict !== "approve" && d.verdict !== "request_changes")) return undefined;
  return {
    verdict: d.verdict as string,
    summary: typeof d.summary === "string" ? d.summary : "",
    blocking: strings(d.blocking),
    remarks: strings(d.remarks),
  };
};

/**
 * The blind round's findings, numbered and anonymised. Letters follow the fork's
 * edge order and are assigned whether or not a reviewer answered, so a reviewer
 * keeps its letter in a round where another one failed.
 */
export const poolFindings = (join: JoinData, key: MemberKey) => {
  const letters: Record<string, string> = {};
  join.order.forEach((head, i) => letters[head] = String.fromCharCode(65 + i));
  const findings: Finding[] = [];
  for (const head of join.order) {
    const v = verdictOf(join.branches[head]);
    for (const text of v?.blocking ?? []) {
      findings.push({ id: `F${findings.length + 1}`, text, by: letters[head], member: key(head) });
    }
  }
  const answered = join.order.filter((h) => verdictOf(join.branches[h]) !== undefined);
  return { letters, findings, answered };
};

/**
 * Classifier for the blind round's join. "unanimous" lets the graph skip the
 * cross-exam, which has nothing to vote on; "fail" is fewer than two reviewers
 * answering, because a panel of one is not a panel and quietly carrying on
 * would hide the missing credential that is usually the cause.
 */
const delphiPool = (join: JoinData, wf: WorkflowDef) => {
  const key = memberKeyOf(wf);
  const { letters, findings, answered } = poolFindings(join, key);
  // What each reviewer's cross-exam prompt shows, keyed by its branch head.
  // Anonymous, so nobody defers to a model they rate. A reviewer's own findings
  // are in its thread from the turn just before, so they appear by position only.
  const shown: Record<string, string[]> = {};
  for (const head of join.order) {
    let n = 0;
    shown[head] = findings.map((f) =>
      f.member === key(head)
        ? `${f.id} (yours): your blocking item ${++n}`
        : `${f.id} (reviewer ${f.by}): ${f.text}`
    );
  }
  const extra = { letters, findings: shown, findingIds: findings.map((f) => f.id) };
  if (answered.length < 2) return { label: "fail", extra };
  const unanimous = answered.every((h) => verdictOf(join.branches[h])!.verdict === "approve") &&
    findings.length === 0;
  return { label: unanimous ? "unanimous" : "contested", extra };
};

interface Vote {
  vote: "uphold" | "reject" | "duplicate";
  of?: string;
  reason: string;
}

/** a cross-exam reply, keyed by finding id */
const ballotOf = (b: BranchResult | undefined) => {
  const d = asRecord(b?.data);
  if (!d || !Array.isArray(d.votes)) return undefined;
  const votes = new Map<string, Vote>();
  for (const raw of d.votes) {
    const v = asRecord(raw);
    if (!v || typeof v.id !== "string") continue;
    if (v.vote !== "uphold" && v.vote !== "reject" && v.vote !== "duplicate") continue;
    votes.set(v.id, {
      vote: v.vote,
      of: typeof v.of === "string" ? v.of : undefined,
      reason: typeof v.reason === "string" ? v.reason : "",
    });
  }
  return { votes, withdraw: new Set(strings(d.withdraw)) };
};

export interface TallyRow {
  id: string;
  text: string;
  by: string;
  member: string;
  votes: Record<string, { vote: string; reason: string }>;
  upheld: number;
  panel: number;
  outcome: "blocks" | "remark" | "merged";
  mergedInto?: string;
}

/**
 * The Delphi tally. Inputs, in order: the blind round's join, then (optionally)
 * the cross-exam's. A finding blocks when a strict majority of the panel upholds
 * it, the panel being every reviewer that answered the blind round. A reviewer
 * that does not vote counts as neither, so a dropout makes a finding harder to
 * uphold rather than easier. The author upholds its own finding unless it
 * withdrew it or voted it down. A finding a majority calls a duplicate of
 * another merges into it, bringing its supporters along.
 *
 * Findings that lose the vote are not dropped: they go to `remarks`, which reach
 * the polish pass, with the count that sank them.
 *
 * Without a usable cross-exam there was nothing to vote with, so every finding
 * blocks, which is what a single reviewer's verdict would have done.
 */
export const vote = (
  wf: WorkflowDef,
  inputs: { id: string; data: unknown }[],
): Reduced => {
  const key = memberKeyOf(wf);
  const pool = inputs[0]?.data as JoinData | undefined;
  if (!pool?.branches) {
    return {
      label: "fail",
      data: { verdict: "request_changes", summary: "the blind round left nothing to tally" },
    };
  }
  const { letters, findings, answered } = poolFindings(pool, key);
  const panel = answered.length;
  const verdicts = answered.map((h) => ({ head: h, v: verdictOf(pool.branches[h])! }));
  const remarks = [...new Set(verdicts.flatMap(({ v }) => v.remarks))];
  const opinions = verdicts.map(({ head, v }) => `Reviewer ${letters[head]}: ${v.summary}`);

  if (panel < 2) {
    return {
      label: "fail",
      data: {
        verdict: "request_changes",
        summary: `only ${panel} reviewer answered, and a panel needs at least two`,
        blocking: [],
        remarks,
        tally: [],
      },
    };
  }
  if (!findings.length) {
    return {
      label: "approve",
      data: {
        verdict: "approve",
        summary: `The panel of ${panel} approved unanimously.\n\n${opinions.join("\n\n")}`,
        blocking: [],
        remarks,
        tally: [],
      },
    };
  }

  const cross = inputs[1]?.data as JoinData | undefined;
  const ballots = new Map<string, NonNullable<ReturnType<typeof ballotOf>>>();
  for (const head of cross?.order ?? []) {
    const b = ballotOf(cross!.branches[head]);
    if (b) ballots.set(key(head), b);
  }
  if (!ballots.size) {
    const blocking = findings.map((f) => `[${f.id}] ${f.text}`);
    return {
      label: "request_changes",
      data: {
        verdict: "request_changes",
        summary: `The panel of ${panel} raised ${findings.length} blocking finding(s), and no ` +
          `cross-exam vote was available, so all of them stand.\n\n${opinions.join("\n\n")}`,
        blocking,
        upheld: findings.map((f) => f.id).join(", "),
        remarks,
        tally: findings.map((f): TallyRow => ({
          ...f,
          votes: {},
          upheld: 1,
          panel,
          outcome: "blocks",
        })),
      },
    };
  }

  const ids = new Set(findings.map((f) => f.id));
  const rows = new Map<string, TallyRow>();
  const upholders = new Map<string, Set<string>>();
  const rejecters = new Map<string, Set<string>>();
  const dupes = new Map<string, Map<string, Set<string>>>(); // finding -> target -> voters
  for (const f of findings) {
    const votes: TallyRow["votes"] = {};
    const up = new Set<string>();
    const down = new Set<string>();
    const own = ballots.get(f.member);
    const withdrawn = own?.withdraw.has(f.id) || own?.votes.get(f.id)?.vote === "reject";
    if (withdrawn) {
      down.add(f.member);
      votes[f.member] = {
        vote: "withdraw",
        reason: own?.votes.get(f.id)?.reason ?? "withdrawn by its author",
      };
    } else {
      up.add(f.member);
      votes[f.member] = { vote: "uphold", reason: own?.votes.get(f.id)?.reason ?? "raised it" };
    }
    for (const [member, ballot] of ballots) {
      if (member === f.member) continue;
      const v = ballot.votes.get(f.id);
      if (!v) continue;
      votes[member] = {
        vote: v.vote === "duplicate" ? `duplicate of ${v.of}` : v.vote,
        reason: v.reason,
      };
      if (v.vote === "uphold") up.add(member);
      else if (v.vote === "reject") down.add(member);
      else if (v.of && ids.has(v.of) && v.of !== f.id) {
        const byTarget = dupes.get(f.id) ?? new Map<string, Set<string>>();
        byTarget.set(v.of, (byTarget.get(v.of) ?? new Set()).add(member));
        dupes.set(f.id, byTarget);
      }
    }
    upholders.set(f.id, up);
    rejecters.set(f.id, down);
    rows.set(f.id, { ...f, votes, upheld: 0, panel, outcome: "remark" });
  }

  // a duplicate vote that does not merge counts as the voter's vote on the target
  const mergedInto = new Map<string, string>();
  for (const [id, byTarget] of dupes) {
    for (const [target, voters] of byTarget) {
      if (voters.size * 2 > panel && !mergedInto.has(target)) mergedInto.set(id, target);
      else {
        for (const v of voters) {
          if (upholders.get(target)?.has(v)) upholders.get(id)!.add(v);
          else if (rejecters.get(target)?.has(v)) rejecters.get(id)!.add(v);
        }
      }
    }
  }
  for (const [id, target] of mergedInto) {
    for (const m of upholders.get(id)!) upholders.get(target)!.add(m);
    const row = rows.get(id)!;
    row.outcome = "merged";
    row.mergedInto = target;
  }

  const blocking: string[] = [];
  const lost: string[] = [];
  for (const f of findings) {
    const row = rows.get(f.id)!;
    if (row.outcome === "merged") continue;
    row.upheld = upholders.get(f.id)!.size;
    const also = [...mergedInto].filter(([, t]) => t === f.id).map(([id]) => id);
    const text = also.length ? `${f.text} (also raised as ${also.join(", ")})` : f.text;
    if (row.upheld * 2 > panel) {
      row.outcome = "blocks";
      const why = Object.entries(row.votes)
        .filter(([m, v]) => m !== f.member && v.vote === "uphold" && v.reason)
        .map(([, v]) => v.reason);
      blocking.push(
        `[${f.id}] ${text} (upheld ${row.upheld}/${panel}${
          why.length ? `: ${why.join("; ")}` : ""
        })`,
      );
    } else {
      lost.push(`[${f.id}] ${text} (raised as blocking, upheld by ${row.upheld}/${panel})`);
    }
  }

  const verdict = blocking.length ? "request_changes" : "approve";
  return {
    label: verdict,
    data: {
      verdict,
      summary: `The panel of ${panel} voted on ${findings.length} finding(s): ${blocking.length} ` +
        `upheld, ${lost.length} demoted to remarks` +
        (mergedInto.size ? `, ${mergedInto.size} merged as duplicates` : "") +
        `.\n\n${opinions.join("\n\n")}`,
      blocking,
      // the ids alone: each reviewer's thread already has the findings' text
      upheld: [...rows.values()].filter((r) => r.outcome === "blocks").map((r) => r.id).join(", "),
      remarks: [...lost, ...remarks],
      tally: [...rows.values()],
    },
  };
};

/* --------------------------------------------------------------- registry */

/** what `reduce.fn` may name */
export const REDUCERS: Record<
  string,
  (
    wf: WorkflowDef,
    inputs: { id: string; data: unknown }[],
    options?: Record<string, unknown>,
  ) => Reduced
> = {
  collect: (_wf, inputs) => ({
    label: "ok",
    data: Object.fromEntries(inputs.map((i) => [i.id, i.data])),
  }),
  vote,
};

/** what `join.classify` may name */
export const CLASSIFIERS: Record<
  string,
  (join: JoinData, wf: WorkflowDef) => { label: string; extra?: Record<string, unknown> }
> = {
  delphi: delphiPool,
};

/**
 * What `outcome.check` may name. Each gets the validated reply and the data of
 * the node its contract names, and returns what is wrong with the reply.
 */
export const CHECKS: Record<string, (reply: unknown, input: unknown) => string[]> = {
  /** a cross-exam ballot: exactly one vote on every finding the pool listed */
  ballot: (reply, input) => {
    const ids = strings(asRecord(input)?.findingIds);
    const votes = Array.isArray(asRecord(reply)?.votes) ? asRecord(reply)!.votes as unknown[] : [];
    const seen = new Map<string, number>();
    const errors: string[] = [];
    for (const raw of votes) {
      const v = asRecord(raw);
      const id = typeof v?.id === "string" ? v.id : "";
      seen.set(id, (seen.get(id) ?? 0) + 1);
      if (!ids.includes(id)) {
        errors.push(`votes: "${id}" is not one of the findings (${ids.join(", ")})`);
      }
      if (
        v?.vote === "duplicate" && (typeof v.of !== "string" || !ids.includes(v.of) || v.of === id)
      ) {
        errors.push(`votes: ${id} is marked duplicate, so \`of\` must name another finding`);
      }
    }
    for (const id of ids) {
      const n = seen.get(id) ?? 0;
      if (n === 0) errors.push(`votes: no vote on ${id}; vote on every finding, your own included`);
      if (n > 1) errors.push(`votes: ${n} votes on ${id}; give each finding exactly one`);
    }
    return errors;
  },
};
