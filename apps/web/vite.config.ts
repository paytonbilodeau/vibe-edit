import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const library = fileURLToPath(new URL("../../library/", import.meta.url));
const gsap = createRequire(import.meta.url).resolve("gsap/dist/gsap.min.js");
const viewerPath = "templates/viewer.html";
const viewer = () =>
  readFileSync(join(library, viewerPath), "utf8").replace(
    "<!-- motion-runtime -->",
    '<script src="../vendor/gsap.min.js"></script>',
  );
const types: Record<string, string> = {
  ".js": "application/javascript",
  ".html": "text/html",
  ".json": "application/json",
};
export default defineConfig({
  plugins: [
    react(),
    tailwind(),
    {
      name: "open-motion-library",
      configureServer(server) {
        server.middlewares.use("/library", (req, res) => {
          const path = (req.url || "/").split("?")[0].slice(1);
          const vendor = path === "vendor/gsap.min.js";
          if (
            !vendor &&
            !/^(?:catalog\.json|kit\.js|templates\/(?:viewer\.html|scenes\.js)|styles\/[a-z0-9-]+\.json)$/.test(
              path,
            )
          ) {
            res.statusCode = 404;
            res.end();
            return;
          }
          try {
            const content =
              path === viewerPath
                ? viewer()
                : readFileSync(vendor ? gsap : join(library, path));
            res.setHeader("Content-Type", types[extname(path)]);
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.end(content);
          } catch {
            res.statusCode = 404;
            res.end();
          }
        });
      },
      writeBundle() {
        cpSync(library, "dist/library", { recursive: true });
        cpSync(gsap, "dist/library/vendor/gsap.min.js");
        writeFileSync(join("dist/library", viewerPath), viewer());
      },
    },
  ],
  server: {
    proxy: {
      "/api": "http://127.0.0.1:4174",
      "/ws": { target: "ws://127.0.0.1:4174", ws: true },
    },
  },
});
