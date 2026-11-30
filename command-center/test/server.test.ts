import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_VERSION, type Operation } from "../acc-engine.js";
import { createServer, type Board } from "../src/server.ts";

let board: Board;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "acc-test-"));
  board = await createServer({ dataDir: dir, port: 0 });
});
afterAll(() => {
  board.stop();
  rmSync(dir, { recursive: true, force: true });
});

type Answer = { ok?: boolean; error?: { code: string }; [k: string]: any };

async function req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const raw = body instanceof Uint8Array;
  const r = await fetch(board.url + url, {
    method,
    headers: { ...(body !== undefined && !raw ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json: json as Answer, headers: r.headers };
}
const op = (o: Operation) => req("POST", "/api/op", { operation: o });
const A = "agent:frontend";

describe("local board", () => {
  test("first start sets up config, contracts and engine", async () => {
    const cfg = await req("GET", "/api/doc/board/config");
    expect(cfg.json.exists).toBe(true);
    expect(cfg.json.data.project_key).toBe("ACC");
    const cs = await req("GET", "/api/collection/contracts");
    expect(cs.json.docs.map((d: { id: string }) => d.id).sort()).toEqual(["blocked", "done", "in_progress", "in_review", "ready"]);
    const eng = await req("GET", "/api/doc/protocol/engine");
    expect(eng.json.data.version).toBe(ENGINE_VERSION);
  });

  test("the page and its scripts are served", async () => {
    const page = await req("GET", "/");
    expect(page.status).toBe(200);
    expect(String(page.json)).toContain('<script src="/claude-local.js"></script>');
    expect(String(page.json)).toContain('<script src="/acc-engine.js"></script>');
    const shim = await req("GET", "/claude-local.js");
    expect(shim.status).toBe(200);
    expect(String(shim.json)).toContain("window.claude");
    expect(String(shim.json)).not.toContain("interface "); // bundled to plain JS
    expect((await req("GET", "/acc-engine.js")).status).toBe(200);
    expect((await req("GET", "/previews/DS-1/support.js")).status).toBe(200);
    expect((await req("GET", "/previews/DS-1/..%2Fdb.json")).status).toBe(404);
  });

  test("a task goes from Ready to Done under the contracts", async () => {
    let r = await op({ op: "register_agent", actor: A, payload: { name: "Frontend", role: "UI work" } });
    expect(r.json.ok).toBe(true);
    r = await op({ op: "heartbeat", actor: A, payload: { status: "idle" } });
    expect(r.json.ok).toBe(true);

    r = await op({ op: "create_task", actor: "human:owner", payload: { title: "Add login form", priority: "high" } });
    expect(r.status).toBe(422); // Ready needs an objective and criteria
    expect(r.json.error?.code).toBe("CONTRACT_VIOLATION");
    expect((await req("GET", "/api/collection/rejections")).json.docs.length).toBe(1); // the refusal is recorded

    r = await op({ op: "create_task", actor: "human:owner", payload: { title: "Add login form", priority: "high", objective: "Users can sign in with email", acceptance_criteria: ["Form validates email"] } });
    expect(r.json.ok).toBe(true);
    const id = r.json.task_id as string;
    expect(id).toBe("ACC-1");

    r = await op({ op: "claim", actor: A, task_id: id, payload: { lease_seconds: 600 } });
    expect(r.json.to).toBe("in_progress");
    r = await op({ op: "claim", actor: "agent:other", task_id: id, payload: {} });
    expect(r.json.error?.code).toBe("LEASE_HELD");

    r = await op({ op: "add_deliverable", actor: A, task_id: id, payload: { name: "Login form PR", type: "pull_request", reference: "https://example.com/pr/1", status: "ready_for_review" } });
    expect(r.json.ok).toBe(true);

    const report = {
      summary: "Built the login form with email validation", approach: "Plain HTML form with checks", changes: ["Added form"], deliverable_ids: ["V1"],
      acceptance_criteria_results: [{ criterion: "Form validates email", met: true, evidence: "Tested by hand" }], remaining_concerns: [], next_steps: [],
    };
    r = await op({ op: "submit_review", actor: A, task_id: id, payload: { completion_report: report } });
    expect(r.json.error?.code).toBe("CONTRACT_VIOLATION"); // progress must be 100 first

    expect((await op({ op: "update_progress", actor: A, task_id: id, payload: { progress: 100 } })).json.ok).toBe(true);
    expect((await op({ op: "submit_review", actor: A, task_id: id, payload: { completion_report: report } })).json.ok).toBe(true);

    r = await op({ op: "approve", actor: A, task_id: id, payload: {} });
    expect(r.json.error?.code).toBe("ACTOR_NOT_PERMITTED"); // only humans approve
    expect((await op({ op: "approve", actor: "human:owner", task_id: id, payload: { note: "Looks good" } })).json.ok).toBe(true);

    const t = await req("GET", "/api/doc/tasks/" + id);
    expect(t.json.data.lane).toBe("done");
    expect(t.json.data.deliverables[0].status).toBe("approved");
  });

  test("ifVersion protects against stale writes", async () => {
    const d = await req("GET", "/api/doc/board/config");
    const write = (context: string) => req("POST", "/api/write", { ops: [{ op: "update", path: "board/config", data: { context }, ifVersion: d.json.version }] });
    expect((await write("x")).status).toBe(200);
    const stale = await write("y");
    expect(stale.status).toBe(409);
    expect(stale.json.error?.code).toBe("version_mismatch");
  });

  test("the id lock is released once its write lands", async () => {
    const take = (holder: string) => req("POST", "/api/lock", { path: "board/config", holder, ttlMs: 5000 });
    expect((await take("page-a")).json.acquired).toBe(true);
    expect((await take("page-b")).json.acquired).toBe(false);
    await req("POST", "/api/write", { ops: [{ op: "update", path: "board/config", data: { context: "z" } }] });
    expect((await take("page-b")).json.acquired).toBe(true);
    await req("DELETE", "/api/lock", { path: "board/config", holder: "page-b" });
  });

  test("designs get ids and link to tasks", async () => {
    await op({ op: "create_task", actor: "human:owner", payload: { title: "Style the form", priority: "medium", objective: "Match the design", acceptance_criteria: ["Matches"] } });
    const r = await op({ op: "add_design", actor: A, payload: { name: "Login screens", type: "prototype", reference: "https://example.com/proto", status: "in_review", task_ids: ["ACC-2"] } });
    expect(r.json.design_id).toBe("DS-1");
    expect(r.json.follow_up_results[0].ok).toBe(true);
    expect((await req("GET", "/api/doc/tasks/ACC-2")).json.data.design_refs).toEqual(["DS-1"]);
    expect((await op({ op: "review_design", actor: "human:owner", payload: { design_id: "DS-1", status: "approved" } })).json.ok).toBe(true);
  });

  test("images upload as assets and attach to a task", async () => {
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4520000000049454e44ae426082", "hex");
    const up = await req("POST", "/api/assets", new Uint8Array(png), { "Content-Type": "image/png" });
    expect(up.status).toBe(200);
    const blob = await fetch(board.url + up.json.url);
    expect(blob.headers.get("content-type")).toBe("image/png");
    expect((await blob.arrayBuffer()).byteLength).toBe(png.length);
    expect((await req("POST", "/api/assets", new Uint8Array([104, 105]), { "Content-Type": "text/html" })).status).toBe(400);
    const r = await op({ op: "add_images", actor: "human:owner", task_id: "ACC-2", payload: { images: [{ asset_id: up.json.id, caption: "Pixel" }] } });
    expect(r.json.ok).toBe(true);
  });

  test("changes stream over server-sent events", async () => {
    const ac = new AbortController();
    const res = await fetch(board.url + "/api/events", { signal: ac.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const got = (async () => {
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buf += dec.decode(value);
        const m = buf.match(/event: change\ndata: (.*)\n/);
        if (m) return JSON.parse(m[1]) as Array<{ path: string; data: any }>;
      }
    })();
    await Bun.sleep(50);
    await op({ op: "comment", actor: "human:owner", task_id: "ACC-2", payload: { text: "Ping" } });
    const changes = await got;
    ac.abort();
    expect(changes[0].path).toBe("tasks/ACC-2");
    expect(changes[0].data.history.at(-1).note).toBe("Ping");
  });

  test("export and import round trip", async () => {
    const ex = await req("GET", "/api/export");
    expect(ex.json.collections.tasks["ACC-1"]).toBeTruthy();
    const dir2 = mkdtempSync(join(tmpdir(), "acc-test2-"));
    const other = await createServer({ dataDir: dir2, port: 0 });
    try {
      const im = await fetch(other.url + "/api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ collections: ex.json.collections, mode: "replace" }) }).then((r) => r.json() as Promise<Answer>);
      expect(im.ok).toBe(true);
      const t = (await fetch(other.url + "/api/doc/tasks/ACC-1").then((r) => r.json())) as Answer;
      expect(t.data.lane).toBe("done");
    } finally {
      other.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  test("data survives a restart", async () => {
    board.store.flush();
    const again = await createServer({ dataDir: dir, port: 0 });
    expect(again.store.get("tasks/ACC-1").data?.lane).toBe("done");
    again.stop();
  });
});
