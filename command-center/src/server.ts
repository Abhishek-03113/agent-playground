#!/usr/bin/env bun
/*
 * Agent Command Center, local edition.
 *
 * Serves the same board page as the Claude artifact, backed by a local
 * document store instead of the artifact database, and gives agents an HTTP
 * API (and the bin/acc.ts CLI) in place of the claude-artifacts connector.
 *
 *   bun start                 # http://127.0.0.1:4317
 *   PORT=5000 ACC_DATA=~/acc bun start
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { Server } from "bun";
import type { Operation, WriteOp } from "../acc-engine.js";
import { E, runOp, setupBoard } from "./board.ts";
import { Store, StoreError, type Change, type Json, type Where } from "./store.ts";

const ROOT = resolve(import.meta.dir, "..");
const PUBLIC = join(ROOT, "public");

export interface ServerOptions {
  dataDir?: string;
  port?: number;
  hostname?: string;
  name?: string;
  projectKey?: string;
}

export interface Board {
  server: Server<undefined>;
  store: Store;
  dataDir: string;
  url: string;
  setUp: string[];
  stop(): void;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png",
};
const IMAGE_TYPES = /^image\/(png|jpe?g|webp|gif|avif|svg\+xml)$/;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,120}$/;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

const notFound = () => new Response("Not found", { status: 404 });

async function fileResponse(path: string, type?: string, headers: Record<string, string> = {}): Promise<Response> {
  const f = Bun.file(path);
  if (!(await f.exists())) return notFound();
  return new Response(f, { headers: { "Content-Type": type ?? MIME[extname(path)] ?? "application/octet-stream", "Cache-Control": "no-cache", ...headers } });
}

async function readBytes(req: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > limit) throw new StoreError("too_large", `Body is larger than ${limit} bytes`);
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > limit) throw new StoreError("too_large", `Body is larger than ${limit} bytes`);
  return buf;
}

async function readJson<T = Json>(req: Request): Promise<T> {
  const text = new TextDecoder().decode(await readBytes(req, 8 * 1024 * 1024));
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new StoreError("bad_json", "Body is not valid JSON: " + (e as Error).message);
  }
}

function errorResponse(e: unknown): Response {
  const err = e as Partial<StoreError>;
  const code = err?.code ?? "internal";
  const status = ({ invalid_argument: 400, not_found: 404, version_mismatch: 409, too_large: 413, bad_json: 400 } as Record<string, number>)[code] ?? 500;
  if (status === 500) console.error(e);
  return json({
    ok: false,
    error: { code, message: err?.message ?? String(e), ...(err?.path ? { path: err.path, expected: err.expected, actual: err.actual } : {}) },
  }, status);
}

/* The page's window.claude shim is TypeScript; bundle it for the browser once at startup. */
async function buildClientShim(): Promise<string> {
  const out = await Bun.build({ entrypoints: [join(ROOT, "src/client/claude-local.ts")], target: "browser", format: "iife" });
  if (!out.success) throw new AggregateError(out.logs, "Could not build claude-local.ts");
  return await out.outputs[0].text();
}

export async function createServer(opts: ServerOptions = {}): Promise<Board> {
  const dataDir = resolve(opts.dataDir ?? process.env.ACC_DATA ?? join(ROOT, "data"));
  const blobDir = join(dataDir, "blobs");
  const previewDir = join(dataDir, "previews");
  mkdirSync(blobDir, { recursive: true });
  mkdirSync(previewDir, { recursive: true });

  const store = new Store(join(dataDir, "db.json"));
  const setUp = setupBoard(store, { name: opts.name ?? process.env.ACC_NAME, projectKey: opts.projectKey ?? process.env.ACC_PROJECT_KEY });
  const shim = await buildClientShim();

  /* ---------------- live updates (server-sent events) ---------------- */
  const enc = new TextEncoder();
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const broadcast = (chunk: string) => {
    const bytes = enc.encode(chunk);
    for (const c of clients) {
      try { c.enqueue(bytes); } catch { clients.delete(c); }
    }
  };
  store.on("change", (changes: Change[]) => broadcast("event: change\ndata: " + JSON.stringify(changes) + "\n\n"));
  const ping = setInterval(() => broadcast(": ping\n\n"), 25_000);

  function events(req: Request, server: Server<undefined>): Response {
    server.timeout(req, 0); // an event stream is idle by design
    let ctrl: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
        clients.add(c);
        c.enqueue(enc.encode("event: hello\ndata: " + JSON.stringify({ engine: E.ENGINE_VERSION }) + "\n\n"));
      },
      cancel() { clients.delete(ctrl); },
    });
    req.signal.addEventListener("abort", () => clients.delete(ctrl));
    return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" } });
  }

  /* ---------------- routes ---------------- */
  async function handle(req: Request, server: Server<undefined>): Promise<Response> {
    const url = new URL(req.url);
    const p = decodeURIComponent(url.pathname);
    const m = req.method;
    let pm: RegExpMatchArray | null;

    // page and static files
    if (m === "GET") {
      if (p === "/" || p === "/index.html") return fileResponse(join(PUBLIC, "index.html"));
      if (p === "/claude-local.js") return new Response(shim, { headers: { "Content-Type": MIME[".js"], "Cache-Control": "no-cache" } });
      if (p === "/acc-engine.js") return fileResponse(join(ROOT, "acc-engine.js"));
      if (p === "/favicon.svg") return fileResponse(join(PUBLIC, "favicon.svg"));
    }

    // design previews: data/previews/DS-n/<file>
    if (m === "GET" && (pm = p.match(/^\/previews\/(DS-[0-9]+)\/([^/]+)$/))) {
      if (!SAFE_NAME.test(pm[2])) return notFound();
      if (pm[2] === "support.js") return fileResponse(join(PUBLIC, "preview-support.js"));
      return fileResponse(join(previewDir, pm[1], pm[2]));
    }
    if (m === "PUT" && (pm = p.match(/^\/api\/previews\/(DS-[0-9]+)\/([^/]+)$/))) {
      if (!SAFE_NAME.test(pm[2]) || !pm[2].endsWith(".dc.html")) throw new StoreError("invalid_argument", "Preview files must be named <name>.dc.html");
      const body = await readBytes(req, 4 * 1024 * 1024);
      mkdirSync(join(previewDir, pm[1]), { recursive: true });
      await Bun.write(join(previewDir, pm[1], pm[2]), body);
      return json({ ok: true, path: `previews/${pm[1]}/${pm[2]}`, bytes: body.length });
    }

    // assets (images): the page and agents upload, the board serves /_blob/<id>
    if (m === "GET" && p.startsWith("/_blob/")) {
      const id = p.slice(7);
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) return notFound();
      const metaFile = Bun.file(join(blobDir, id + ".json"));
      if (!(await metaFile.exists())) return notFound();
      const meta = (await metaFile.json()) as { type: string };
      const headers: Record<string, string> = { "X-Content-Type-Options": "nosniff" };
      // an uploaded SVG can carry script; never let it run on the board's origin
      if (meta.type === "image/svg+xml") headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'";
      return fileResponse(join(blobDir, id), meta.type, headers);
    }
    if (m === "POST" && p === "/api/assets") {
      const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!IMAGE_TYPES.test(type)) throw new StoreError("invalid_argument", "Upload an image (png, jpeg, webp, gif, avif or svg); got " + (type || "no Content-Type"));
      const body = await readBytes(req, 15 * 1024 * 1024);
      if (!body.length) throw new StoreError("invalid_argument", "Empty upload");
      const id = randomBytes(12).toString("hex");
      await Bun.write(join(blobDir, id), body);
      await Bun.write(join(blobDir, id + ".json"), JSON.stringify({
        id, type, bytes: body.length, name: (req.headers.get("x-filename") ?? "").slice(0, 200), uploaded_at: new Date().toISOString(),
      }));
      return json({ ok: true, id, url: "/_blob/" + id, type, bytes: body.length });
    }

    // live updates
    if (m === "GET" && p === "/api/events") return events(req, server);

    // database: the same shapes as the connector's db_get / db_list / db_query / db_write
    if (m === "GET" && p === "/api/health") return json({ ok: true, engine: E.ENGINE_VERSION, runtime: "bun " + Bun.version, data_dir: dataDir, collections: store.collections() });
    if (m === "GET" && (pm = p.match(/^\/api\/doc\/([^/]+)\/([^/]+)$/))) return json(store.get(pm[1] + "/" + pm[2]));
    if (m === "GET" && (pm = p.match(/^\/api\/collection\/([^/]+)$/))) {
      const q = url.searchParams;
      let where: Where[] = [];
      if (q.get("where")) {
        try { where = JSON.parse(q.get("where")!); } catch { throw new StoreError("invalid_argument", 'where must be JSON like [["lane","==","ready"]]'); }
      }
      const limit = q.get("limit") ? Math.max(1, Math.min(1000, Number(q.get("limit")) || 0)) : undefined;
      const direction = q.get("direction") === "desc" ? "desc" : "asc";
      return json({ collection: pm[1], docs: store.list(pm[1], { where, orderBy: q.get("orderBy") ?? undefined, direction, limit }) });
    }
    if (m === "POST" && p === "/api/query") {
      const b = await readJson<{ collection?: string; where?: Where[]; orderBy?: string; direction?: "asc" | "desc"; limit?: number }>(req);
      if (!b.collection) throw new StoreError("invalid_argument", "collection is required");
      return json({ collection: b.collection, docs: store.list(b.collection, { where: b.where ?? [], orderBy: b.orderBy, direction: b.direction, limit: b.limit }) });
    }
    if (m === "POST" && p === "/api/write") {
      const b = await readJson<{ ops?: WriteOp[] } | WriteOp[]>(req);
      return json({ ok: true, written: store.write(Array.isArray(b) ? b : b.ops ?? []) });
    }
    if (p === "/api/lock" && (m === "POST" || m === "DELETE")) {
      const b = await readJson<{ path: string; holder?: string; ttlMs?: number }>(req);
      const holder = String(b.holder ?? "anon");
      return json(m === "POST" ? store.acquire(b.path, holder, b.ttlMs) : store.releaseLock(b.path, holder));
    }

    // engine
    if (m === "POST" && p === "/api/op") {
      const b = await readJson<{ operation?: Operation } & Operation>(req);
      const r = runOp(store, b.operation ?? b);
      return json(r, r.ok ? 200 : 422);
    }
    if (m === "POST" && p === "/api/engine") {
      // Pure engine run with a caller-built ctx, like `bun acc-engine.js < request.json`. Writes nothing.
      const b = await readJson<{ audit?: boolean; contracts?: boolean; task?: never; operation?: Operation; ctx?: object }>(req);
      if (b.audit) return json(E.auditTask(b.task!, b.ctx ?? {}));
      if (b.contracts) return json({ engine: E.ENGINE_VERSION, contracts: E.CONTRACTS, rules: E.RULE_TEXT });
      return json(E.run(b.operation!, b.ctx ?? {}));
    }
    if (m === "GET" && p === "/api/contracts") return json({ engine: E.ENGINE_VERSION, contracts: E.CONTRACTS, rules: E.RULE_TEXT, ops: Object.keys(E.OPS) });
    if (m === "POST" && p === "/api/setup") return json({ ok: true, written: setupBoard(store) });

    // backup and restore
    if (m === "GET" && p === "/api/export") {
      const collections: Record<string, Record<string, Json | null>> = {};
      for (const c of store.collections()) {
        collections[c] = {};
        for (const d of store.list(c)) collections[c][d.id] = d.data;
      }
      return json({ format: 1, exported_at: new Date().toISOString(), engine: E.ENGINE_VERSION, collections }, 200,
        { "Content-Disposition": 'attachment; filename="acc-export.json"' });
    }
    if (m === "POST" && p === "/api/import") {
      type Dump = Record<string, Record<string, Json> | Array<{ id?: string; data?: Json } & Json>>;
      const b = await readJson<{ collections?: Dump; mode?: "merge" | "replace" }>(req);
      const cols: Dump = b.collections ?? (b as Dump);
      const ops: WriteOp[] = [];
      if (b.mode === "replace") for (const c of store.collections()) for (const d of store.list(c)) ops.push({ op: "delete", path: d.path });
      for (const [c, docs] of Object.entries(cols)) {
        if (!docs || typeof docs !== "object") continue;
        const entries: Array<[unknown, unknown]> = Array.isArray(docs)
          ? docs.map((d) => [d.id ?? (d.data as Json | undefined)?.id, d.data ?? d])
          : Object.entries(docs);
        for (const [id, data] of entries) {
          if (typeof id === "string" && id && data && typeof data === "object") ops.push({ op: "set", path: c + "/" + id, data: data as Json });
        }
      }
      for (let i = 0; i < ops.length; i += 500) store.write(ops.slice(i, i + 500));
      setupBoard(store);
      return json({ ok: true, imported: ops.filter((o) => o.op === "set").length });
    }

    return json({ ok: false, error: { code: "not_found", message: `No route for ${m} ${p}` } }, 404);
  }

  const server = Bun.serve({
    port: opts.port ?? (Number(process.env.PORT) || 4317),
    hostname: opts.hostname ?? process.env.HOST ?? "127.0.0.1",
    maxRequestBodySize: 16 * 1024 * 1024,
    fetch: (req, srv) => handle(req, srv).catch(errorResponse),
  });

  return {
    server, store, dataDir, setUp,
    url: `http://${server.hostname}:${server.port}`,
    stop() {
      clearInterval(ping);
      for (const c of clients) { try { c.close(); } catch { /* already closed */ } }
      clients.clear();
      server.stop(true);
      store.flush();
    },
  };
}

if (import.meta.main) {
  const board = await createServer();
  const shown = board.server.hostname === "0.0.0.0" ? `http://localhost:${board.server.port}` : board.url;
  console.log(`Agent Command Center (local) on ${shown}`);
  console.log(`  data: ${board.dataDir}${board.setUp.length ? `  (set up: ${board.setUp.join(", ")})` : ""}`);
  console.log(`  engine ${E.ENGINE_VERSION} on bun ${Bun.version}. Agents: bun bin/acc.ts --help`);
  const stop = () => { board.stop(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

