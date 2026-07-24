import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `npm run dev` serves on 5173 against the running daemon; `npm run build`
// writes dist/, which is what the daemon serves and what gets committed.
const daemon = process.env.AGENTFLOW_URL ?? "http://127.0.0.1:4200";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
      // a curated language set; see src/lib/shiki.ts
      { find: /^shiki$/, replacement: path.resolve(__dirname, "./src/lib/shiki.ts") },
    ],
  },
  server: { proxy: { "/api": daemon, "/sdk.ts": daemon } },
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 4000 },
});
