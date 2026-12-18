import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import solid from "@solidjs/vite-plugin";

/**
 * Build the service worker from src/pwa/sw.js: fill in every file the site needs
 * (so the first visit caches the whole game for offline play) and a version hash
 * of their contents (so each deploy installs a fresh cache).
 */
function serviceWorker(): Plugin {
  return {
    name: "blend-service-worker",
    apply: "build",
    enforce: "post",
    generateBundle(_, bundle) {
      const hash = createHash("sha256");
      const built: string[] = [];
      for (const [file, out] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        if (file.endsWith(".map")) continue;
        hash.update(file).update(out.type === "chunk" ? out.code : out.source);
        if (file !== "index.html") built.push(file);
      }
      const publicFiles = readdirSync("public", { recursive: true, withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => `${d.parentPath}/${d.name}`.replace(/\\/g, "/").replace(/^public\//, ""));
      for (const file of publicFiles) hash.update(file).update(readFileSync(`public/${file}`));
      const precache = ["./", ...[...built, ...publicFiles].sort().map((f) => `./${f}`)];
      const source = readFileSync("src/pwa/sw.js", "utf8")
        .replace('"__VERSION__"', JSON.stringify(hash.digest("hex").slice(0, 12)))
        .replace("__PRECACHE__", JSON.stringify(precache));
      this.emitFile({ type: "asset", fileName: "sw.js", source });
    },
  };
}

export default defineConfig({
  // Relative asset paths, so the build works under any sub-path (e.g. GitHub Pages /blend/).
  base: "./",
  plugins: [solid(), serviceWorker()],
  test: {
    // UI tests run in jsdom against Solid's browser build.
    environment: "node",
    server: { deps: { inline: [/solid-js/, /@solidjs/] } },
  },
  resolve: process.env.VITEST ? { conditions: ["browser", "development"] } : undefined,
} as any);
