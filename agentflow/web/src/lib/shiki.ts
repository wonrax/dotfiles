/**
 * Stands in for "shiki" (aliased in vite.config.ts). The full bundle ships a
 * lazy chunk for each of ~300 languages, and dist/ is committed, so this
 * offers only the languages agent transcripts actually contain.
 */
import { createBundledHighlighter } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";

export * from "shiki/core";

const langs = {
  bash: () => import("@shikijs/langs/bash"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  css: () => import("@shikijs/langs/css"),
  diff: () => import("@shikijs/langs/diff"),
  dockerfile: () => import("@shikijs/langs/dockerfile"),
  go: () => import("@shikijs/langs/go"),
  html: () => import("@shikijs/langs/html"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsx: () => import("@shikijs/langs/jsx"),
  lua: () => import("@shikijs/langs/lua"),
  make: () => import("@shikijs/langs/make"),
  markdown: () => import("@shikijs/langs/markdown"),
  nix: () => import("@shikijs/langs/nix"),
  nushell: () => import("@shikijs/langs/nushell"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  sql: () => import("@shikijs/langs/sql"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
} as const;

const aliases: Record<string, string[]> = {
  bash: ["sh", "shell", "shellscript", "zsh", "console"],
  cpp: ["c++"],
  javascript: ["js", "mjs", "cjs"],
  typescript: ["ts", "mts", "cts"],
  markdown: ["md"],
  python: ["py"],
  rust: ["rs"],
  yaml: ["yml"],
  nushell: ["nu"],
  make: ["makefile"],
  dockerfile: ["docker"],
};

export const bundledLanguages = langs;
export const bundledLanguagesInfo = Object.entries(langs).map(([id, load]) => ({
  id,
  name: id,
  aliases: aliases[id],
  import: load,
}));

const themes = {
  "github-light": () => import("@shikijs/themes/github-light"),
  "github-dark": () => import("@shikijs/themes/github-dark"),
};
export const bundledThemes = themes;

export const createHighlighter = createBundledHighlighter({
  langs,
  themes,
  engine: () => createJavaScriptRegexEngine(),
});
