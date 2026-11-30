#!/usr/bin/env bun
/*
 * acc: the command line for agents working the local Agent Command Center.
 * Talks to the local server (ACC_URL, default http://127.0.0.1:4317).
 * Prints JSON. Exits 2 when the engine refuses an operation, 1 on other errors.
 */
import { basename, extname } from "node:path";
import type { EngineError, Operation, Task } from "../acc-engine.js";

const BASE = (process.env.ACC_URL ?? "http://127.0.0.1:4317").replace(/\/+$/, "");

const HELP = `acc: work the local Agent Command Center board

Usage
  acc op <operation> [TASK_ID] [--actor agent:<id>] [--payload JSON | --payload @file.json] [--full]
  acc ready [--actor agent:<id>] [--all]  Ready tasks this agent may claim, best first
  acc get <collection/id>               One document with its version
  acc list <collection> [--where JSON] [--order field] [--desc] [--limit n]
  acc images <TASK_ID> <file>... [--caption text] [--kind result|screenshot|before|after|mockup|diagram|other]
  acc upload <image-file>               Upload an image; prints its asset id
  acc preview <DS-n> <file.dc.html>...  Copy Claude Design artboards for a design's preview
  acc contracts                         Built-in lane contracts and operations
  acc export [file.json]                Back up the whole board
  acc import <file.json> [--replace]    Restore or merge a backup
  acc health

Environment
  ACC_URL     server address (default http://127.0.0.1:4317)
  ACC_ACTOR   default actor, e.g. agent:frontend (humans use human:owner)

Examples
  acc op register_agent --actor agent:frontend --payload '{"name":"Frontend","role":"UI work"}'
  acc op heartbeat --actor agent:frontend --payload '{"status":"working","current_task_id":"ACC-3"}'
  acc op create_task --actor agent:frontend --payload '{"title":"Add login form","priority":"high","objective":"Users can sign in","acceptance_criteria":["Form validates email"]}'
  acc op claim ACC-3 --actor agent:frontend
  acc op update_progress ACC-3 --payload '{"progress":60}'
`;

type Flags = Record<string, string | true>;
const BOOLEAN_FLAGS = new Set(["desc", "replace", "help", "full", "all"]);

function parseArgs(argv: string[]): { pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { pos.push(a); continue; }
    const k = a.slice(2);
    const eq = k.indexOf("=");
    if (eq >= 0) flags[k.slice(0, eq)] = k.slice(eq + 1);
    else if (!BOOLEAN_FLAGS.has(k) && i + 1 < argv.length && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return { pos, flags };
}

function out(x: unknown): void { process.stdout.write(JSON.stringify(x, null, 2) + "\n"); }
function die(msg: string, code = 1): never { process.stderr.write("acc: " + msg + "\n"); process.exit(code); }
const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);

async function call<T = Record<string, unknown>>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> {
  const raw = body instanceof Uint8Array || body instanceof Blob;
  let res: Response;
  try {
    res = await fetch(BASE + url, {
      method,
      headers: { ...(body !== undefined && !raw ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body),
    });
  } catch (e) {
    die(`Cannot reach the board at ${BASE}. Start it with \`bun start\` in command-center/ (${(e as Error).message})`);
  }
  const text = await res.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
  return { status: res.status, json: parsed as T };
}

async function readPayload(v: string | true | undefined): Promise<Record<string, unknown>> {
  if (typeof v !== "string") return {};
  const text = v.startsWith("@") ? await Bun.file(v.slice(1)).text() : v;
  try { return JSON.parse(text) as Record<string, unknown>; } catch (e) { die("--payload is not valid JSON: " + (e as Error).message); }
}

function actorOf(flags: Flags): string {
  const a = str(flags.actor) ?? process.env.ACC_ACTOR;
  if (!a) die("Say who is acting: --actor agent:<id> or set ACC_ACTOR");
  return a;
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif", ".svg": "image/svg+xml",
};

interface Asset { id: string; url: string }
async function upload(file: string): Promise<Asset> {
  const type = IMAGE_MIME[extname(file).toLowerCase()];
  if (!type) die("Not an image I can upload: " + file);
  const f = Bun.file(file);
  if (!(await f.exists())) die("No such file: " + file);
  const r = await call<Asset>("POST", "/api/assets", new Uint8Array(await f.arrayBuffer()), { "Content-Type": type, "X-Filename": encodeURIComponent(basename(file)) });
  if (r.status !== 200) die(`Upload of ${file} failed: ${JSON.stringify(r.json)}`);
  return r.json;
}

interface OpAnswer {
  ok: boolean; op?: string; task_id?: string; design_id?: string; from?: string; to?: string; contract?: string | null;
  written?: unknown; follow_up_results?: unknown; task?: Task; error?: EngineError;
}
const runOp = (operation: Operation) => call<OpAnswer>("POST", "/api/op", { operation });

const PRIORITY_RANK: Record<string, number> = { urgent: 3, high: 2, medium: 1, low: 0 };

async function main(): Promise<void> {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  if (!cmd || flags.help || cmd === "help") { process.stdout.write(HELP); return; }

  switch (cmd) {
    case "op": {
      const op = pos[1];
      if (!op) die("Which operation? See `acc contracts` for the list");
      const operation: Operation = { op, actor: actorOf(flags), payload: await readPayload(flags.payload) };
      const task = pos[2] ?? str(flags.task);
      if (task) operation.task_id = task;
      const { status, json: j } = await runOp(operation);
      if (j.ok) {
        // keep the answer short: the full task can be large
        const { op: o, task_id, design_id, from, to, contract, written, follow_up_results } = j;
        out(flags.full ? j : JSON.parse(JSON.stringify({ ok: true, op: o, task_id, design_id, from, to, contract, written, follow_up_results })));
        return;
      }
      // the server already recorded the refusal, so leave out its rejection_write
      out(j.error ? { ok: false, error: j.error } : j);
      process.exit(status === 422 ? 2 : 1);
    }

    case "ready": {
      const actor = str(flags.actor) ?? process.env.ACC_ACTOR ?? "";
      const me = actor.startsWith("agent:") ? actor.slice(6) : null;
      const tasks = (await call<{ docs: Array<{ data: Task }> }>("GET", "/api/collection/tasks")).json.docs.map((d) => d.data);
      const lane = new Map(tasks.map((t) => [t.id, t.lane]));
      const list = tasks
        .filter((t) => t.lane === "ready")
        .map((t) => ({
          id: t.id, title: t.title, priority: t.priority,
          reserved_for: t.assigned_agent_id ?? null,
          waiting_on: (t.dependencies ?? []).filter((d) => lane.get(d) !== "done"),
          design_refs: t.design_refs ?? [],
        }))
        .filter((t) => flags.all || ((!t.reserved_for || t.reserved_for === me) && !t.waiting_on.length))
        .sort((a, b) =>
          Number(b.reserved_for === me) - Number(a.reserved_for === me) ||
          PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] ||
          a.id.localeCompare(b.id, undefined, { numeric: true }));
      out(list);
      return;
    }

    case "get":
      if (!pos[1]?.includes("/")) die("Usage: acc get <collection/id>");
      out((await call("GET", "/api/doc/" + pos[1])).json);
      return;

    case "list": {
      if (!pos[1]) die("Usage: acc list <collection>");
      const where = str(flags.where);
      out((await call("POST", "/api/query", {
        collection: pos[1], where: where ? JSON.parse(where) : [], orderBy: str(flags.order),
        direction: flags.desc ? "desc" : "asc", limit: str(flags.limit) ? Number(flags.limit) : undefined,
      })).json);
      return;
    }

    case "upload":
      if (!pos[1]) die("Usage: acc upload <image-file>");
      out(await upload(pos[1]));
      return;

    case "images": {
      const [, task, ...files] = pos;
      if (!task || !files.length) die("Usage: acc images <TASK_ID> <file>... [--caption text] [--kind kind]");
      const images = [];
      for (const f of files) {
        const a = await upload(f);
        images.push({ asset_id: a.id, url: a.url, kind: str(flags.kind) ?? "screenshot", caption: str(flags.caption) ?? basename(f).replace(/\.[a-z0-9]+$/i, "") });
      }
      const r = await runOp({ op: "add_images", actor: actorOf(flags), task_id: task, payload: { images } });
      if (!r.json.ok) { out({ ok: false, error: r.json.error }); process.exit(2); }
      const attached = ((r.json.task?.images as Array<{ id: string; url: string; caption: string }> | undefined) ?? []).slice(-images.length);
      out({ ok: true, task_id: task, images: attached.map(({ id, url, caption }) => ({ id, url, caption })) });
      return;
    }

    case "preview": {
      const [, ds, ...files] = pos;
      if (!/^DS-[0-9]+$/.test(ds ?? "") || !files.length) die("Usage: acc preview <DS-n> <file.dc.html>...");
      const done: string[] = [];
      for (const f of files) {
        const body = new Uint8Array(await Bun.file(f).arrayBuffer());
        const r = await call<{ path: string }>("PUT", `/api/previews/${ds}/${encodeURIComponent(basename(f))}`, body, { "Content-Type": "text/html" });
        if (r.status !== 200) die(`Copy of ${f} failed: ${JSON.stringify(r.json)}`);
        done.push(r.json.path);
      }
      out({ ok: true, base: `previews/${ds}/`, files: done, next: "Run update_design with preview: {base, boards: [{file, title, w, h}], source_version, captured_at}" });
      return;
    }

    case "contracts": out((await call("GET", "/api/contracts")).json); return;
    case "health": out((await call("GET", "/api/health")).json); return;

    case "export": {
      const r = await call("GET", "/api/export");
      if (pos[1]) { await Bun.write(pos[1], JSON.stringify(r.json, null, 2)); out({ ok: true, file: pos[1] }); } else out(r.json);
      return;
    }

    case "import": {
      if (!pos[1]) die("Usage: acc import <file.json> [--replace]");
      const data = (await Bun.file(pos[1]).json()) as { collections?: unknown };
      out((await call("POST", "/api/import", { collections: data.collections ?? data, mode: flags.replace ? "replace" : "merge" })).json);
      return;
    }

    default:
      die(`Unknown command ${cmd}. Try acc --help`);
  }
}

main().catch((e: Error) => die(e.stack ?? String(e)));
