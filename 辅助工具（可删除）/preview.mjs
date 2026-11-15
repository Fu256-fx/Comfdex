import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../Comfdex/webview",
);
const allowed = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/app.css", ["app.css", "text/css; charset=utf-8"]],
]);
export function createPreviewServer() {
  return createServer(async (req, res) => {
    const entry = allowed.get(new URL(req.url, "http://127.0.0.1").pathname);
    if (!entry) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const bytes = await readFile(path.join(root, entry[0]));
      res.writeHead(200, {
        "Content-Type": entry[1],
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(bytes);
    } catch {
      res.writeHead(500);
      res.end("Build required.");
    }
  });
}
const port = Number(process.env.COMFDEX_PREVIEW_PORT || 4173);
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  createPreviewServer().listen(port, "127.0.0.1", () =>
    console.log(
      `Comfdex UI preview: http://127.0.0.1:${port} (Ctrl+C to stop)`,
    ),
  );
