// Vitest config — cutover-era.
// WHY THIS EXISTS: vite 5.4's builtin-module list predates node:sqlite, so its
// transform strips "node:sqlite" to a bare "sqlite" and then fails to resolve
// it ("Failed to load url sqlite"). The alias hands the real specifier back;
// vite-node then externalizes it to native node, where the module exists
// (node22.5+/node24; run tests under the node24 toolchain).
// Production is untouched: the esbuild bundle never goes through vite.
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      { find: /^sqlite$/, replacement: "node:sqlite" },
    ],
  },
  test: {
    server: {
      deps: {
        // vite-node's own builtin check is as stale as vite's resolver: even
        // with the id corrected to node:sqlite it tries to load it as a FILE
        // and fails. external hands BOTH spellings to native node (which has
        // the module under node24 + --experimental-sqlite).
        external: [/^sqlite$/, /^node:sqlite$/],
      },
    },
  },
});
