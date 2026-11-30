"use strict";
/*
 * Board logic on top of the store: first-run setup, and running one engine
 * operation end to end (read fresh state, build ctx, run the contract engine,
 * write exactly what it returns, or record the refusal).
 *
 * Because this runs in one process and the store is synchronous, the read,
 * check and write of an operation cannot interleave with another one.
 */
const E = require("../acc-engine.js");

function nowIso() { return new Date().toISOString(); }

function setupBoard(store, opts) {
  opts = opts || {};
  const now = nowIso();
  const ops = [];
  const cfg = store.get("board/config");
  if (!cfg.exists) {
    const c = E.defaultConfig(now);
    if (opts.name) c.name = opts.name;
    if (opts.projectKey) c.project_key = opts.projectKey;
    if (opts.description) c.description = opts.description;
    ops.push({ op: "set", path: "board/config", data: c });
  } else if (JSON.stringify(cfg.data.lanes) !== JSON.stringify(E.DEFAULT_LANES)) {
    ops.push({ op: "update", path: "board/config", data: { lanes: E.DEFAULT_LANES, engine_version: E.ENGINE_VERSION, updated_at: now } });
  }
  Object.keys(E.CONTRACTS).forEach((k) => {
    const c = store.get("contracts/" + k);
    if (!c.exists || c.data.version !== E.CONTRACTS[k].version) {
      const d = JSON.parse(JSON.stringify(E.CONTRACTS[k]));
      d.published_at = now;
      ops.push({ op: "set", path: "contracts/" + k, data: d });
    }
  });
  const eng = store.get("protocol/engine");
  if (!eng.exists || eng.data.version !== E.ENGINE_VERSION) {
    ops.push({ op: "set", path: "protocol/engine", data: {
      version: E.ENGINE_VERSION, file: "acc-engine.js", published_at: now,
      usage: "Local board: GET /acc-engine.js, then node acc-engine.js < request.json. Or let the server build the context: POST /api/op {operation}."
    } });
  }
  if (ops.length) store.write(ops);
  return ops.map((o) => o.path);
}

function contractsCtx(store) {
  const o = {};
  store.list("contracts").forEach((d) => { if (d.data && d.data.schema) o[d.id] = d.data; });
  return o;
}

/* Build the full ctx the engine wants for this operation, from fresh state. */
function buildCtx(store, op) {
  const ctx = { now: nowIso(), contracts: contractsCtx(store), tasks: {}, designs: {} };
  store.list("tasks").forEach((d) => { if (d.data && d.data.id) ctx.tasks[d.data.id] = { lane: d.data.lane, title: d.data.title }; });
  store.list("designs").forEach((d) => { if (d.data && d.data.id) ctx.designs[d.data.id] = { status: d.data.status }; });
  const cfg = store.get("board/config");
  if (cfg.exists) { ctx.config = cfg.data; ctx.config_version = cfg.version; }
  if (op && op.task_id) {
    const t = store.get("tasks/" + op.task_id);
    if (t.exists) { ctx.task = t.data; ctx.task_version = t.version; }
  }
  const p = (op && op.payload) || {};
  if (op && (op.op === "update_design" || op.op === "review_design") && p.design_id) {
    const d = store.get("designs/" + p.design_id);
    if (d.exists) { ctx.design = d.data; ctx.design_version = d.version; }
  }
  if (op && typeof op.actor === "string" && op.actor.indexOf("agent:") === 0) {
    const id = op.actor.slice(6);
    if (/^[a-z0-9][a-z0-9-]{1,40}$/.test(id)) {
      const a = store.get("agents/" + id);
      if (a.exists) { ctx.agent = a.data; ctx.agent_version = a.version; }
    }
  }
  return ctx;
}

/*
 * Run one operation. Returns the engine's answer plus what was written.
 * add_design follow-ups (link_design for each task_id) run right after.
 */
function runOp(store, op) {
  const ctx = buildCtx(store, op);
  const res = E.run(op, ctx);
  if (!res.ok) {
    if (res.rejection_write) {
      try { store.write([res.rejection_write]); } catch (e) { /* recording the refusal is best effort */ }
    }
    return res;
  }
  res.written = store.write(res.writes);
  if (res.follow_up && res.follow_up.length) {
    res.follow_up_results = res.follow_up.map((f) => {
      const r = runOp(store, { op: f.op, actor: op.actor, task_id: f.task_id, payload: f.payload });
      return { task_id: f.task_id, ok: r.ok, error: r.ok ? undefined : r.error };
    });
  }
  return res;
}

module.exports = { setupBoard, buildCtx, runOp, E };
