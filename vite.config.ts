import path from "node:path";
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite-plus";

const repositoryRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(repositoryRoot, "src/editor/ui"),
  base: "/editor-next/",
  plugins: [svelte()],
  resolve: process.env.VITEST ? { conditions: ["browser"] } : undefined,
  build: {
    outDir: path.join(repositoryRoot, "dist/editor"),
    emptyOutDir: true,
  },
  test: {
    include: [
      path.join(repositoryRoot, "src/editor/ui/**/*.vitest.ts"),
      path.join(repositoryRoot, "src/editor/shared/**/*.vitest.ts"),
      path.join(repositoryRoot, "src/editor/server/**/*.vitest.ts"),
    ],
    environment: "happy-dom",
  },
});
