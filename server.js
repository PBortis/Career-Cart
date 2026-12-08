// Small server: holds the API key, serves the page, exposes two endpoints.
// The browser never sees GEMINI_API_KEY.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize as normPath } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchPosting } from "./lib/fetchPosting.js";
import { extractKeywords, AIUnavailableError } from "./lib/extract.js";
import { matchAll } from "./lib/match.js";

const PORT = Number(process.env.PORT) || 3000;
const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC = join(ROOT, "public");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".txt": "text/plain" };

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let data = "";
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 200_000) throw new Error("too_large");
  }
  return JSON.parse(data || "{}");
}

async function serveStatic(req, res) {
  const urlPath = new URL(req.url, "http://x").pathname;
  const rel = urlPath === "/" ? "index.html" : urlPath.slice(1);
  const base = rel.startsWith("samples/") ? ROOT : PUBLIC;
  const file = normPath(join(base, rel));
  if (!file.startsWith(base)) return send(res, 403, { error: "forbidden" });
  try {
    const body = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream" });
    res.end(body);
  } catch {
    send(res, 404, { error: "not found" });
  }
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/fetch") {
      const { url } = await readJson(req);
      return send(res, 200, await fetchPosting(url));
    }

    if (req.method === "POST" && req.url === "/api/analyze") {
      const { posting, resume } = await readJson(req);
      const ac = new AbortController();
      req.on("close", () => { if (!res.writableEnded) ac.abort(); }); // user pressed Cancel
      try {
        const result = await extractKeywords(posting, { signal: ac.signal });
        return send(res, 200, { ok: true, ...matchAll(result, resume || "") });
      } catch (err) {
        if (ac.signal.aborted) return;
        console.error("[analyze]", err.message);
        const unavailable = err instanceof AIUnavailableError || err?.name === "TimeoutError";
        return send(res, 503, {
          ok: false,
          reason: unavailable ? "unavailable" : "error",
          message: "Sorry, the keyword analysis isn't available right now. Your posting and resume are still here. Try again in a minute.",
        });
      }
    }

    if (req.method === "GET") return serveStatic(req, res);
    send(res, 405, { error: "method not allowed" });
  } catch (err) {
    send(res, 400, { ok: false, message: "Bad request." });
  }
});

server.listen(PORT, () => {
  console.log(`Posting analysis running at http://localhost:${PORT}`);
  if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY.startsWith("paste")) {
    console.warn("Warning: GEMINI_API_KEY is not set in .env, so analysis will show the 'unavailable' state.");
  }
});
