/**
 * The request and graph types, read out of model.ts at runtime. Two consumers:
 * `af schema` prints them with their doc comments, and spawn refuses keys they
 * do not declare. Reading the source rather than keeping a second copy is the
 * point — a hand-written key list is exactly the thing that drifts from the
 * interface the engine actually reads, and then refuses a real field.
 *
 * This is a parser for the subset of TypeScript model.ts is written in, not
 * for TypeScript: exported interfaces and type aliases, members one per
 * declaration, inline object literals, unions, arrays, Record and Partial.
 * Anything it cannot follow is treated as "any value", so a gap here lets a
 * typo through rather than refusing a valid request.
 */

export interface Member {
  name: string;
  optional: boolean;
  type: string;
  doc?: string;
}

export interface Decl {
  name: string;
  kind: "interface" | "type";
  doc?: string;
  /** the declaration as written, doc comment included */
  source: string;
  /** an interface's body, or the alias's text */
  body: string;
}

const MODEL = new URL("./model.ts", import.meta.url);

let cache: Map<string, Decl> | undefined;

/** every exported declaration in model.ts, by name */
export const declarations = (): Map<string, Decl> => {
  if (cache) return cache;
  const text = Deno.readTextFileSync(MODEL);
  const out = new Map<string, Decl>();
  const re = /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*)?export (interface|type) (\w+)/g;
  for (const m of text.matchAll(re)) {
    const start = m.index! + (m[1]?.length ?? 0);
    const kind = m[2] as Decl["kind"];
    let end: number;
    let body: string;
    if (kind === "interface") {
      const open = text.indexOf("{", start);
      end = matching(text, open) + 1;
      body = text.slice(open + 1, end - 1);
    } else {
      const eq = text.indexOf("=", start);
      end = statementEnd(text, eq + 1);
      body = text.slice(eq + 1, end).trim().replace(/;$/, "");
    }
    out.set(m[3], {
      name: m[3],
      kind,
      doc: m[1] ? cleanDoc(m[1]) : undefined,
      source: text.slice(m.index!, end).trim(),
      body,
    });
  }
  return (cache = out);
};

const OPEN: Record<string, string> = { "{": "}", "(": ")", "[": "]", "<": ">" };

/** index of the bracket closing the one at `at`, skipping strings and comments */
const matching = (s: string, at: number): number => {
  const stack: string[] = [];
  for (let i = at; i < s.length; i++) {
    const c = s[i];
    if (c === "/" && s[i + 1] === "*") i = s.indexOf("*/", i + 2) + 1;
    else if (c === "/" && s[i + 1] === "/") i = s.indexOf("\n", i);
    else if (c === '"' || c === "'" || c === "`") i = s.indexOf(c, i + 1);
    else if (c in OPEN) stack.push(OPEN[c]);
    else if (c === "}" || c === ")" || c === "]" || (c === ">" && s[i - 1] !== "=")) {
      if (stack.at(-1) === c) stack.pop();
      if (!stack.length) return i;
    }
  }
  return s.length - 1;
};

/** end of a statement starting at `from`: the first `;` at depth zero */
const statementEnd = (s: string, from: number): number => {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "/" && s[i + 1] === "*") i = s.indexOf("*/", i + 2) + 1;
    else if (c === "/" && s[i + 1] === "/") i = s.indexOf("\n", i);
    else if (c === '"' || c === "'" || c === "`") i = s.indexOf(c, i + 1);
    else if (c === "{" || c === "(" || c === "[" || c === "<") depth++;
    else if (c === "}" || c === ")" || c === "]" || (c === ">" && s[i - 1] !== "=")) depth--;
    else if (c === ";" && depth === 0) return i + 1;
  }
  return s.length;
};

const cleanDoc = (raw: string) =>
  raw.trim().replace(/^\/\*\*\s?/, "").replace(/\s*\*\/$/, "")
    .split("\n").map((l) => l.replace(/^\s*\*\s?/, "")).join("\n").trim();

/** the members of an object type's body, with their doc comments */
export const members = (body: string): Member[] => {
  const out: Member[] = [];
  let doc: string | undefined;
  let i = 0;
  while (i < body.length) {
    const rest = body.slice(i);
    const ws = rest.match(/^[\s,;]+/);
    if (ws) {
      i += ws[0].length;
      continue;
    }
    if (rest.startsWith("/**")) {
      const end = body.indexOf("*/", i) + 2;
      doc = cleanDoc(body.slice(i, end));
      i = end;
      continue;
    }
    if (rest.startsWith("//")) {
      i = body.indexOf("\n", i) + 1 || body.length;
      continue;
    }
    const m = rest.match(/^(?:readonly\s+)?(\w+|"[^"]+")(\?)?\s*:/);
    if (!m) {
      // an index signature or something else this parser does not model
      i = statementEnd(body, i);
      doc = undefined;
      continue;
    }
    const typeStart = i + m[0].length;
    const end = statementEnd(body, typeStart);
    out.push({
      name: m[1].replace(/"/g, ""),
      optional: Boolean(m[2]),
      type: body.slice(typeStart, end).trim().replace(/;$/, ""),
      doc,
    });
    doc = undefined;
    i = end;
  }
  return out;
};

/** comments out of a type's text, so a `->` in one is not read as a bracket */
const stripComments = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** split at top-level `|` */
const alternatives = (raw: string): string[] => {
  const type = stripComments(raw);
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < type.length; i++) {
    const c = type[i];
    if (c === "{" || c === "(" || c === "[" || c === "<") depth++;
    if (c === "}" || c === ")" || c === "]" || (c === ">" && type[i - 1] !== "=")) depth--;
    if (c === "|" && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out.map((t) => t.trim()).filter(Boolean);
};

/** the last top-level generic argument: `Record<string, X>` → `X` */
const lastTypeArg = (t: string): string | undefined => {
  const open = t.indexOf("<");
  if (open < 0) return undefined;
  const inner = t.slice(open + 1, matching(t, open));
  let depth = 0;
  let cut = -1;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "{" || c === "(" || c === "[" || c === "<") depth++;
    if (c === "}" || c === ")" || c === "]" || (c === ">" && inner[i - 1] !== "=")) depth--;
    if (c === "," && depth === 0) cut = i;
  }
  return inner.slice(cut + 1).trim();
};

/**
 * What a value of `type` may hold as keys, for an object value: the members of
 * every object alternative, and for each the type to keep checking it against.
 * `undefined` means the type is not one this can check (a string, a map with
 * free keys, something it cannot follow) and the value passes.
 */
type Shape =
  | { kind: "object"; members: Map<string, string[]> }
  | { kind: "map"; value: string }
  | { kind: "array"; item: string };

const shapesOf = (type: string, seen = new Set<string>()): Shape[] => {
  const out: Shape[] = [];
  for (let alt of alternatives(type)) {
    alt = alt.replace(/^\((.*)\)$/s, "$1").trim();
    if (alt.endsWith("[]")) {
      out.push({ kind: "array", item: alt.slice(0, -2) });
    } else if (alt.startsWith("{")) {
      const ms = new Map<string, string[]>();
      for (const m of members(alt.slice(1, matching(alt, 0)))) ms.set(m.name, [m.type]);
      out.push({ kind: "object", members: ms });
    } else if (/^(Partial<)?Record</.test(alt)) {
      const inner = alt.startsWith("Partial<") ? lastTypeArg(alt)! : alt;
      out.push({ kind: "map", value: lastTypeArg(inner) ?? "unknown" });
    } else if (/^\w+$/.test(alt) && !seen.has(alt)) {
      const d = declarations().get(alt);
      if (!d) continue;
      seen.add(alt);
      if (d.kind === "interface") {
        const ms = new Map<string, string[]>();
        for (const m of members(d.body)) ms.set(m.name, [m.type]);
        out.push({ kind: "object", members: ms });
      } else out.push(...shapesOf(d.body, seen));
    }
  }
  // several object alternatives (a discriminated union) allow any of their keys
  const objects = out.filter((s): s is Extract<Shape, { kind: "object" }> => s.kind === "object");
  if (objects.length > 1) {
    const merged = new Map<string, string[]>();
    for (const o of objects) {
      for (const [k, v] of o.members) merged.set(k, [...(merged.get(k) ?? []), ...v]);
    }
    return [...out.filter((s) => s.kind !== "object"), { kind: "object", members: merged }];
  }
  return out;
};

export interface UnknownKey {
  /** dotted path to the object holding the key, e.g. `workflow.nodes[2]` */
  at: string;
  key: string;
  /** a declared key it is probably a typo of */
  suggestion?: string;
}

const distance = (a: string, b: string): number => {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0];
    d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return d[b.length];
};

const suggest = (key: string, known: Iterable<string>): string | undefined => {
  let best: string | undefined;
  let score = Infinity;
  for (const k of known) {
    const s = distance(key.toLowerCase(), k.toLowerCase());
    if (s < score) [best, score] = [k, s];
  }
  return best && score <= Math.max(2, Math.floor(key.length / 3)) ? best : undefined;
};

/**
 * Keys in `value` that `type` does not declare, at any depth this can follow.
 * Keys starting with `$` pass (`$schema`, comments-by-convention).
 */
export const unknownKeys = (value: unknown, type: string, at = ""): UnknownKey[] => {
  if (value === null || typeof value !== "object") return [];
  const shapes = shapesOf(type);
  if (Array.isArray(value)) {
    const arr = shapes.find((s) => s.kind === "array");
    if (!arr || arr.kind !== "array") return [];
    return value.flatMap((v, i) => unknownKeys(v, arr.item, `${at}[${i}]`));
  }
  const obj = shapes.find((s) => s.kind === "object");
  if (obj && obj.kind === "object") {
    const out: UnknownKey[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith("$")) continue;
      const types = obj.members.get(k);
      if (!types) {
        out.push({ at, key: k, suggestion: suggest(k, obj.members.keys()) });
        continue;
      }
      // the first type that can say anything about it; most have one
      const path = at ? `${at}.${k}` : k;
      out.push(...unknownKeys(v, types.join(" | "), path));
    }
    return out;
  }
  const map = shapes.find((s) => s.kind === "map");
  if (map && map.kind === "map") {
    return Object.entries(value).flatMap(([k, v]) =>
      unknownKeys(v, map.value, at ? `${at}.${k}` : k)
    );
  }
  return [];
};

/**
 * The declarations reachable from `roots`, in the order they are first
 * referenced: what `af schema` prints, so a reader meets SpawnRequest before
 * the types it is built from.
 */
export const reachable = (roots: string[]): Decl[] => {
  const decls = declarations();
  const out: Decl[] = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    const d = decls.get(name);
    if (!d || seen.has(name)) return;
    seen.add(name);
    out.push(d);
    for (const ref of stripComments(d.body).matchAll(/\b([A-Z]\w+)\b/g)) visit(ref[1]);
  };
  roots.forEach(visit);
  return out;
};

/** a declaration with its members, for `af schema --json` */
export const describe = (d: Decl) => ({
  name: d.name,
  kind: d.kind,
  doc: d.doc,
  source: d.source,
  members: d.kind === "interface" ? members(d.body) : undefined,
});
