"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { createServer } = require("../server");

let srv, base, dir;

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-test-"));
  srv = createServer({ dataDir: dir });
  await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + srv.server.address().port;
});
test.after(() => { srv.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

async function req(method, url, body, headers) {
  const r = await fetch(base + url, { method, headers: Object.assign(body && !Buffer.isBuffer(body) ? { "Content-Type": "application/json" } : {}, headers || {}), body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch (e) { json = text; }
  return { status: r.status, json, headers: r.headers };
}
const op = (o) => req("POST", "/api/op", { operation: o });
const A = "agent:frontend";

test("first start sets up config, contracts and engine", async () => {
  const cfg = await req("GET", "/api/doc/board/config");
  assert.equal(cfg.json.exists, true);
  assert.equal(cfg.json.data.project_key, "ACC");
  const cs = await req("GET", "/api/collection/contracts");
  assert.deepEqual(cs.json.docs.map((d) => d.id).sort(), ["blocked", "done", "in_progress", "in_review", "ready"]);
  const eng = await req("GET", "/api/doc/protocol/engine");
  assert.equal(eng.json.data.version, require("../acc-engine.js").ENGINE_VERSION);
});

test("the page and its scripts are served", async () => {
  const page = await req("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.json, /<script src="\/claude-local.js"><\/script>/);
  assert.match(page.json, /<script src="\/acc-engine.js"><\/script>/);
  assert.equal((await req("GET", "/acc-engine.js")).status, 200);
  assert.equal((await req("GET", "/claude-local.js")).status, 200);
  assert.equal((await req("GET", "/previews/DS-1/support.js")).status, 200);
  assert.equal((await req("GET", "/previews/DS-1/..%2Fdb.json")).status, 404);
});

test("a task goes from Ready to Done under the contracts", async () => {
  let r = await op({ op: "register_agent", actor: A, payload: { name: "Frontend", role: "UI work" } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  r = await op({ op: "heartbeat", actor: A, payload: { status: "idle" } });
  assert.equal(r.json.ok, true);

  r = await op({ op: "create_task", actor: "human:owner", payload: { title: "Add login form", priority: "high" } });
  assert.equal(r.status, 422, "Ready needs an objective and criteria");
  assert.equal(r.json.error.code, "CONTRACT_VIOLATION");
  const rej = await req("GET", "/api/collection/rejections");
  assert.equal(rej.json.docs.length, 1, "the refusal is recorded");

  r = await op({ op: "create_task", actor: "human:owner", payload: { title: "Add login form", priority: "high", objective: "Users can sign in with email", acceptance_criteria: ["Form validates email"] } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  const id = r.json.task_id;
  assert.equal(id, "ACC-1");

  r = await op({ op: "claim", actor: A, task_id: id, payload: { lease_seconds: 600 } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.to, "in_progress");

  r = await op({ op: "claim", actor: "agent:other", task_id: id, payload: {} });
  assert.equal(r.json.error.code, "LEASE_HELD");

  r = await op({ op: "add_deliverable", actor: A, task_id: id, payload: { name: "Login form PR", type: "pull_request", reference: "https://example.com/pr/1", status: "ready_for_review" } });
  assert.equal(r.json.ok, true);

  const report = { summary: "Built the login form with email validation", approach: "Plain HTML form with checks", changes: ["Added form"], deliverable_ids: ["V1"], acceptance_criteria_results: [{ criterion: "Form validates email", met: true, evidence: "Tested by hand" }], remaining_concerns: [], next_steps: [] };
  r = await op({ op: "submit_review", actor: A, task_id: id, payload: { completion_report: report } });
  assert.equal(r.json.error.code, "CONTRACT_VIOLATION", "progress must be 100 first");

  r = await op({ op: "update_progress", actor: A, task_id: id, payload: { progress: 100 } });
  assert.equal(r.json.ok, true);
  r = await op({ op: "submit_review", actor: A, task_id: id, payload: { completion_report: report } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));

  r = await op({ op: "approve", actor: A, task_id: id, payload: {} });
  assert.equal(r.json.error.code, "ACTOR_NOT_PERMITTED", "only humans approve");
  r = await op({ op: "approve", actor: "human:owner", task_id: id, payload: { note: "Looks good" } });
  assert.equal(r.json.ok, true);
  const t = await req("GET", "/api/doc/tasks/" + id);
  assert.equal(t.json.data.lane, "done");
  assert.equal(t.json.data.deliverables[0].status, "approved");
});

test("ifVersion protects against stale writes", async () => {
  const d = await req("GET", "/api/doc/board/config");
  let r = await req("POST", "/api/write", { ops: [{ op: "update", path: "board/config", data: { context: "x" }, ifVersion: d.json.version }] });
  assert.equal(r.status, 200);
  r = await req("POST", "/api/write", { ops: [{ op: "update", path: "board/config", data: { context: "y" }, ifVersion: d.json.version }] });
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, "version_mismatch");
});

test("designs get ids and link to tasks", async () => {
  await op({ op: "create_task", actor: "human:owner", payload: { title: "Style the form", priority: "medium", objective: "Match the design", acceptance_criteria: ["Matches"] } });
  const r = await op({ op: "add_design", actor: A, payload: { name: "Login screens", type: "prototype", reference: "https://example.com/proto", status: "in_review", task_ids: ["ACC-2"] } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.design_id, "DS-1");
  assert.equal(r.json.follow_up_results[0].ok, true);
  const t = await req("GET", "/api/doc/tasks/ACC-2");
  assert.deepEqual(t.json.data.design_refs, ["DS-1"]);
  const rv = await op({ op: "review_design", actor: "human:owner", payload: { design_id: "DS-1", status: "approved" } });
  assert.equal(rv.json.ok, true);
});

test("images upload as assets and attach to a task", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4520000000049454e44ae426082", "hex");
  const up = await req("POST", "/api/assets", png, { "Content-Type": "image/png" });
  assert.equal(up.status, 200);
  const blob = await fetch(base + up.json.url);
  assert.equal(blob.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await blob.arrayBuffer()).length, png.length);
  const bad = await req("POST", "/api/assets", Buffer.from("hi"), { "Content-Type": "text/html" });
  assert.equal(bad.status, 400);
  const r = await op({ op: "add_images", actor: "human:owner", task_id: "ACC-2", payload: { images: [{ asset_id: up.json.id, caption: "Pixel" }] } });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
});

test("changes stream over server-sent events", async () => {
  const got = new Promise((resolve, reject) => {
    const rq = http.get(base + "/api/events", (res) => {
      let buf = "";
      res.on("data", (c) => {
        buf += c;
        const m = buf.match(/event: change\ndata: (.*)\n/);
        if (m) { rq.destroy(); resolve(JSON.parse(m[1])); }
      });
    });
    rq.on("error", () => {});
    setTimeout(() => reject(new Error("no event")), 3000);
  });
  await new Promise((r) => setTimeout(r, 100));
  await op({ op: "comment", actor: "human:owner", task_id: "ACC-2", payload: { text: "Ping" } });
  const changes = await got;
  assert.equal(changes[0].path, "tasks/ACC-2");
  assert.equal(changes[0].data.history.slice(-1)[0].note, "Ping");
});

test("export and import round trip", async () => {
  const ex = await req("GET", "/api/export");
  assert.ok(ex.json.collections.tasks["ACC-1"]);
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "acc-test2-"));
  const s2 = createServer({ dataDir: dir2 });
  await new Promise((r) => s2.server.listen(0, "127.0.0.1", r));
  const b2 = "http://127.0.0.1:" + s2.server.address().port;
  const im = await fetch(b2 + "/api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ collections: ex.json.collections, mode: "replace" }) }).then((r) => r.json());
  assert.equal(im.ok, true);
  const t = await fetch(b2 + "/api/doc/tasks/ACC-1").then((r) => r.json());
  assert.equal(t.data.lane, "done");
  s2.server.close(); fs.rmSync(dir2, { recursive: true, force: true });
});

test("data survives a restart", async () => {
  srv.store.flush();
  const again = createServer({ dataDir: dir });
  assert.equal(again.store.get("tasks/ACC-1").data.lane, "done");
  again.server.close();
});
