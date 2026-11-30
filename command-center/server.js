#!/usr/bin/env node
"use strict";
/*
 * Agent Command Center, local edition.
 *
 * Serves the same board page as the Claude artifact, backed by a local
 * document store instead of the artifact database, and gives agents an HTTP
 * API (and the bin/acc CLI) in place of the claude-artifacts connector.
 *
 *   node server.js            # http://127.0.0.1:4317
 *   PORT=5000 ACC_DATA=~/acc node server.js
 *
 * No dependencies beyond Node 18+.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Store, StoreError, splitPath } = require("./lib/store");
const { setupBoard, runOp, E } = require("./lib/board");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");

function createServer(opts) {
  opts = opts || {};
  const dataDir = path.resolve(opts.dataDir || process.env.ACC_DATA || path.join(ROOT, "data"));
  const blobDir = path.join(dataDir, "blobs");
  const previewDir = path.join(dataDir, "previews");
  fs.mkdirSync(blobDir, { recursive: true });
  fs.mkdirSync(previewDir, { recursive: true });

  const store = new Store(path.join(dataDir, "db.json"));
  const setUp = setupBoard(store, { name: process.env.ACC_NAME, projectKey: process.env.ACC_PROJECT_KEY });

  /* ---------------- live updates (server-sent events) ---------------- */
  const clients = new Set();
  store.on("change", (changes) => {
    const msg = "event: change\ndata: " + JSON.stringify(changes) + "\n\n";
    clients.forEach((res) => res.write(msg));
  });
  const ping = setInterval(() => clients.forEach((res) => res.write(": ping\n\n")), 25000);
  ping.unref();

  /* ---------------- helpers ---------------- */
  function send(res, status, body, headers) {
    const json = typeof body !== "string" && !Buffer.isBuffer(body);
    res.writeHead(status, Object.assign({ "Content-Type": json ? "application/json; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "no-store" }, headers || {}));
    res.end(json ? JSON.stringify(body) : body);
  }
  function fail(res, e) {
    const code = (e && e.code) || "internal";
    const status = { invalid_argument: 400, not_found: 404, version_mismatch: 409, too_large: 413, bad_json: 400 }[code] || 500;
    if (status === 500) console.error(e);
    send(res, status, { ok: false, error: Object.assign({ code, message: (e && e.message) || String(e) }, e && e.path ? { path: e.path, expected: e.expected, actual: e.actual } : {}) });
  }
  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0;
      req.on("data", (c) => { n += c.length; if (n > limit) { reject(new StoreError("too_large", "Body is larger than " + limit + " bytes")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }
  async function readJson(req) {
    const b = await readBody(req, 8 * 1024 * 1024);
    if (!b.length) return {};
    try { return JSON.parse(b.toString("utf8")); } catch (e) { throw new StoreError("bad_json", "Body is not valid JSON: " + e.message); }
  }
  const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };
  function serveFile(res, file, type) {
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, "Not found");
      res.writeHead(200, { "Content-Type": type || TYPES[path.extname(file)] || "application/octet-stream", "Content-Length": st.size, "Cache-Control": "no-cache" });
      fs.createReadStream(file).pipe(res);
    });
  }
  const SAFE_NAME = /^[A-Za-z0-9._-]{1,120}$/;
  const IMAGE_TYPES = /^image\/(png|jpe?g|webp|gif|avif|svg\+xml)$/;
  const EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/jpg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif", "image/svg+xml": ".svg" };

  /* ---------------- routes ---------------- */
  async function handle(req, res) {
    const url = new URL(req.url, "http://local");
    const p = decodeURIComponent(url.pathname);
    const m = req.method;

    // page and static files
    if (m === "GET" && (p === "/" || p === "/index.html")) return serveFile(res, path.join(PUBLIC, "index.html"));
    if (m === "GET" && p === "/claude-local.js") return serveFile(res, path.join(PUBLIC, "claude-local.js"));
    if (m === "GET" && p === "/acc-engine.js") return serveFile(res, path.join(ROOT, "acc-engine.js"));
    if (m === "GET" && p === "/favicon.svg") return serveFile(res, path.join(PUBLIC, "favicon.svg"));

    // design previews: data/previews/DS-n/<file>
    let pm = p.match(/^\/previews\/(DS-[0-9]+)\/([^/]+)$/);
    if (pm && m === "GET") {
      if (!SAFE_NAME.test(pm[2])) return send(res, 404, "Not found");
      if (pm[2] === "support.js") return serveFile(res, path.join(PUBLIC, "preview-support.js"));
      return serveFile(res, path.join(previewDir, pm[1], pm[2]));
    }
    pm = p.match(/^\/api\/previews\/(DS-[0-9]+)\/([^/]+)$/);
    if (pm && m === "PUT") {
      if (!SAFE_NAME.test(pm[2]) || !/\.dc\.html$/.test(pm[2])) throw new StoreError("invalid_argument", "Preview files must be named <name>.dc.html");
      const body = await readBody(req, 4 * 1024 * 1024);
      fs.mkdirSync(path.join(previewDir, pm[1]), { recursive: true });
      fs.writeFileSync(path.join(previewDir, pm[1], pm[2]), body);
      return send(res, 200, { ok: true, path: "previews/" + pm[1] + "/" + pm[2], bytes: body.length });
    }

    // assets (images): the page and agents upload, the board serves /_blob/<id>
    if (m === "GET" && p.startsWith("/_blob/")) {
      const id = p.slice(7);
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) return send(res, 404, "Not found");
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(blobDir, id + ".json"), "utf8")); } catch (e) { return send(res, 404, "Not found"); }
      res.setHeader("X-Content-Type-Options", "nosniff");
      // an uploaded SVG can carry script; never let it run on the board's origin
      if (meta.type === "image/svg+xml") res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
      return serveFile(res, path.join(blobDir, id), meta.type);
    }
    if (m === "POST" && p === "/api/assets") {
      const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (!IMAGE_TYPES.test(type)) throw new StoreError("invalid_argument", "Upload an image (png, jpeg, webp, gif, avif or svg); got " + (type || "no Content-Type"));
      const body = await readBody(req, 15 * 1024 * 1024);
      if (!body.length) throw new StoreError("invalid_argument", "Empty upload");
      const id = crypto.randomBytes(12).toString("hex");
      fs.writeFileSync(path.join(blobDir, id), body);
      const meta = { id, type, bytes: body.length, name: String(req.headers["x-filename"] || "").slice(0, 200), uploaded_at: new Date().toISOString(), ext: EXT[type] };
      fs.writeFileSync(path.join(blobDir, id + ".json"), JSON.stringify(meta));
      return send(res, 200, { ok: true, id, url: "/_blob/" + id, type, bytes: body.length });
    }

    // live updates
    if (m === "GET" && p === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write("event: hello\ndata: " + JSON.stringify({ engine: E.ENGINE_VERSION }) + "\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    // database: the same shapes as the connector's db_get / db_list / db_query / db_write
    if (m === "GET" && p === "/api/health") return send(res, 200, { ok: true, engine: E.ENGINE_VERSION, data_dir: dataDir, collections: store.collections() });
    pm = p.match(/^\/api\/doc\/([^/]+)\/([^/]+)$/);
    if (pm && m === "GET") return send(res, 200, store.get(pm[1] + "/" + pm[2]));
    pm = p.match(/^\/api\/collection\/([^/]+)$/);
    if (pm && m === "GET") {
      const q = url.searchParams;
      let where = [];
      if (q.get("where")) { try { where = JSON.parse(q.get("where")); } catch (e) { throw new StoreError("invalid_argument", "where must be JSON like [[\"lane\",\"==\",\"ready\"]]"); } }
      const docs = store.list(pm[1], { where, orderBy: q.get("orderBy") || undefined, direction: q.get("direction") || undefined, limit: q.get("limit") ? Math.max(1, Math.min(1000, +q.get("limit") || 0)) : undefined });
      return send(res, 200, { collection: pm[1], docs });
    }
    if (m === "POST" && p === "/api/query") {
      const b = await readJson(req);
      if (!b.collection) throw new StoreError("invalid_argument", "collection is required");
      return send(res, 200, { collection: b.collection, docs: store.list(b.collection, { where: b.where || [], orderBy: b.orderBy, direction: b.direction, limit: b.limit }) });
    }
    if (m === "POST" && p === "/api/write") {
      const b = await readJson(req);
      return send(res, 200, { ok: true, written: store.write(Array.isArray(b) ? b : b.ops) });
    }
    if (m === "POST" && p === "/api/lock") {
      const b = await readJson(req);
      return send(res, 200, store.acquire(b.path, String(b.holder || "anon"), b.ttlMs));
    }
    if (m === "DELETE" && p === "/api/lock") {
      const b = await readJson(req);
      return send(res, 200, store.releaseLock(b.path, String(b.holder || "anon")));
    }

    // engine
    if (m === "POST" && p === "/api/op") {
      const b = await readJson(req);
      const op = b.operation || b;
      const r = runOp(store, op);
      return send(res, r.ok ? 200 : 422, r);
    }
    if (m === "POST" && p === "/api/engine") {
      // Pure engine run with a caller-built ctx, like `node acc-engine.js < request.json`. Writes nothing.
      const b = await readJson(req);
      let out;
      if (b.audit) out = E.auditTask(b.task, b.ctx || {});
      else if (b.contracts) out = { engine: E.ENGINE_VERSION, contracts: E.CONTRACTS, rules: E.RULE_TEXT };
      else out = E.run(b.operation, b.ctx || {});
      return send(res, 200, out);
    }
    if (m === "GET" && p === "/api/contracts") return send(res, 200, { engine: E.ENGINE_VERSION, contracts: E.CONTRACTS, rules: E.RULE_TEXT, ops: Object.keys(E.OPS) });
    if (m === "POST" && p === "/api/setup") return send(res, 200, { ok: true, written: setupBoard(store) });

    // backup and restore
    if (m === "GET" && p === "/api/export") {
      const out = { format: 1, exported_at: new Date().toISOString(), engine: E.ENGINE_VERSION, collections: {} };
      store.collections().forEach((c) => { out.collections[c] = {}; store.list(c).forEach((d) => { out.collections[c][d.id] = d.data; }); });
      return send(res, 200, out, { "Content-Disposition": 'attachment; filename="acc-export.json"' });
    }
    if (m === "POST" && p === "/api/import") {
      const b = await readJson(req);
      const cols = b.collections || b;
      const ops = [];
      if (b.mode === "replace") store.collections().forEach((c) => store.list(c).forEach((d) => ops.push({ op: "delete", path: d.path })));
      Object.keys(cols).forEach((c) => {
        const docs = cols[c];
        const entries = Array.isArray(docs) ? docs.map((d) => [d.id || (d.data && d.data.id), d.data || d]) : Object.keys(docs).map((id) => [id, docs[id]]);
        entries.forEach(([id, data]) => { if (id && data && typeof data === "object") ops.push({ op: "set", path: c + "/" + id, data }); });
      });
      let n = 0;
      for (let i = 0; i < ops.length; i += 500) { store.write(ops.slice(i, i + 500)); n += Math.min(500, ops.length - i); }
      setupBoard(store);
      return send(res, 200, { ok: true, imported: n });
    }

    return send(res, 404, { ok: false, error: { code: "not_found", message: "No route for " + m + " " + p } });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => fail(res, e));
  });
  server.on("close", () => { clearInterval(ping); store.flush(); });
  return { server, store, dataDir, setUp };
}

module.exports = { createServer };

if (require.main === module) {
  const port = +process.env.PORT || 4317;
  const host = process.env.HOST || "127.0.0.1";
  const { server, store, dataDir, setUp } = createServer();
  server.listen(port, host, () => {
    console.log("Agent Command Center (local) on http://" + (host === "0.0.0.0" ? "localhost" : host) + ":" + port);
    console.log("  data: " + dataDir + (setUp.length ? "  (set up: " + setUp.join(", ") + ")" : ""));
    console.log("  engine " + E.ENGINE_VERSION + ". Agents: bin/acc --help");
  });
  const stop = () => { store.flush(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
