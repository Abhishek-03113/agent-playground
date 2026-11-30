/*
 * Board logic on top of the store: first-run setup, and running one engine
 * operation end to end (read fresh state, build ctx, run the contract engine,
 * write exactly what it returns, or record the refusal).
 *
 * Because this runs in one process and the store is synchronous, the read,
 * check and write of an operation cannot interleave with another one.
 */
import * as E from "../acc-engine.js";
import type { Agent, BoardConfig, Contract, Design, EngineCtx, EngineError, Operation, RunResult, Task, WriteOp } from "../acc-engine.js";
import type { Store } from "./store.ts";

export { E };

const nowIso = () => new Date().toISOString();

export interface SetupOptions { name?: string; projectKey?: string; description?: string }

/* Publish config, contracts and the engine version, like the page's "Set up board". */
export function setupBoard(store: Store, opts: SetupOptions = {}): string[] {
  const now = nowIso();
  const ops: WriteOp[] = [];
  const cfg = store.data<BoardConfig>("board/config");
  if (!cfg) {
    const c = E.defaultConfig(now);
    if (opts.name) c.name = opts.name;
    if (opts.projectKey) c.project_key = opts.projectKey;
    if (opts.description) c.description = opts.description;
    ops.push({ op: "set", path: "board/config", data: c });
  } else if (JSON.stringify(cfg.data.lanes) !== JSON.stringify(E.DEFAULT_LANES)) {
    ops.push({ op: "update", path: "board/config", data: { lanes: E.DEFAULT_LANES, engine_version: E.ENGINE_VERSION, updated_at: now } });
  }
  for (const k of Object.keys(E.CONTRACTS)) {
    const c = store.data<Contract>("contracts/" + k);
    if (!c || c.data.version !== E.CONTRACTS[k].version) {
      ops.push({ op: "set", path: "contracts/" + k, data: { ...structuredClone(E.CONTRACTS[k]), published_at: now } });
    }
  }
  const eng = store.data<{ version: string }>("protocol/engine");
  if (!eng || eng.data.version !== E.ENGINE_VERSION) {
    ops.push({
      op: "set", path: "protocol/engine", data: {
        version: E.ENGINE_VERSION, file: "acc-engine.js", published_at: now,
        usage: "Local board: GET /acc-engine.js, then bun acc-engine.js < request.json. Or let the server build the context: POST /api/op {operation}.",
      },
    });
  }
  if (ops.length) store.write(ops);
  return ops.map((o) => o.path);
}

/* Build the full ctx the engine wants for this operation, from fresh state. */
export function buildCtx(store: Store, op: Partial<Operation>): EngineCtx {
  const ctx: Required<Pick<EngineCtx, "now" | "contracts" | "tasks" | "designs">> & EngineCtx = {
    now: nowIso(), contracts: {}, tasks: {}, designs: {},
  };
  for (const d of store.list("contracts")) {
    const c = d.data as unknown as Contract | null;
    if (c?.schema) ctx.contracts[d.id] = c;
  }
  for (const d of store.list("tasks")) {
    const t = d.data as unknown as Task | null;
    if (t?.id) ctx.tasks[t.id] = { lane: t.lane, title: t.title };
  }
  for (const d of store.list("designs")) {
    const x = d.data as unknown as Design | null;
    if (x?.id) ctx.designs[x.id] = { status: x.status };
  }
  const cfg = store.data<BoardConfig>("board/config");
  if (cfg) { ctx.config = cfg.data; ctx.config_version = cfg.version; }

  if (op.task_id) {
    const t = store.data<Task>("tasks/" + op.task_id);
    if (t) { ctx.task = t.data; ctx.task_version = t.version; }
  }
  const designId = op.payload?.design_id;
  if ((op.op === "update_design" || op.op === "review_design") && typeof designId === "string") {
    const d = store.data<Design>("designs/" + designId);
    if (d) { ctx.design = d.data; ctx.design_version = d.version; }
  }
  if (typeof op.actor === "string" && op.actor.startsWith("agent:")) {
    const id = op.actor.slice(6);
    if (/^[a-z0-9][a-z0-9-]{1,40}$/.test(id)) {
      const a = store.data<Agent>("agents/" + id);
      if (a) { ctx.agent = a.data; ctx.agent_version = a.version; }
    }
  }
  return ctx;
}

export type OpResult = RunResult & {
  written?: ReturnType<Store["write"]>;
  follow_up_results?: Array<{ task_id: string; ok: boolean; error?: EngineError }>;
};

/*
 * Run one operation. Returns the engine's answer plus what was written.
 * add_design follow-ups (link_design for each task_id) run right after.
 */
export function runOp(store: Store, op: Operation): OpResult {
  const res: OpResult = E.run(op, buildCtx(store, op));
  if (!res.ok) {
    if (res.rejection_write) {
      try { store.write([res.rejection_write]); } catch { /* recording the refusal is best effort */ }
    }
    return res;
  }
  res.written = store.write(res.writes);
  if (res.follow_up?.length) {
    res.follow_up_results = res.follow_up.map((f) => {
      const r = runOp(store, { op: f.op, actor: op.actor, task_id: f.task_id, payload: f.payload });
      return { task_id: f.task_id, ok: r.ok, error: r.ok ? undefined : r.error };
    });
  }
  return res;
}
