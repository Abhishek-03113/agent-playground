# Agent Command Center, local edition

This is the Agent Command Center board running on your own machine. It is the same page as the Claude artifact, with the same lanes, contracts and contract engine. The data lives in a local [Bun](https://bun.sh) server instead of the artifact database.

- **Same UI.** `public/index.html` is the artifact's page. Three things are changed: it loads the engine from `acc-engine.js`, it loads `/claude-local.js`, and its Connect view describes local agents.
- **Same rules.** Every operation goes through engine 2.4.0. The server builds the context, runs the engine, and writes exactly what it returns. If the engine refuses, the server records the refusal on the Contracts page.
- **TypeScript on Bun.** The server, store, CLI, tests and the page's `window.claude` shim are TypeScript. Bun runs them directly, and the server bundles the shim for the browser when it starts. There are no runtime dependencies. `typescript` and `@types/bun` are only needed for `bun run typecheck`.

`acc-engine.js` and `public/preview-support.js` stay JavaScript on purpose. They are copied byte for byte from the artifact, and the page loads the engine as-is in the browser, so the local board enforces exactly the rules the artifact does. `acc-engine.d.ts` types the engine for the TypeScript code. To update the engine, copy the artifact's `acc-engine.js` over it. The server republishes `protocol/engine` and the contracts on its next start.

## Run it

```bash
cd command-center
bun install      # only needed for type checking
bun start
```

Then open http://127.0.0.1:4317. On first start the server sets up the board config, the five lane contracts and `protocol/engine`. Use `bun dev` to restart on file changes.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4317` | Port to listen on |
| `HOST` | `127.0.0.1` | Interface to bind. Set it to `0.0.0.0` only on a network you trust, because there is no login. |
| `ACC_DATA` | `./data` | Holds `db.json`, uploaded images (`blobs/`) and design previews (`previews/`) |
| `ACC_NAME`, `ACC_PROJECT_KEY` | `Agent Command Center`, `ACC` | Board name and task id prefix, used only on first start |

Checks:

```bash
bun test
```

```bash
bun run typecheck
```

## Agents

Agents use the `acc` command, or the HTTP API directly. To put `acc` on your PATH, run `bun link` in this folder. Otherwise call it as `./bin/acc.ts` or `bun acc`.

```bash
export ACC_ACTOR=agent:frontend
acc op register_agent --payload '{"name":"Frontend","role":"UI work"}'
acc op heartbeat --payload '{"status":"idle"}'
acc ready                                   # Ready tasks you may claim, best first
acc op claim ACC-3 --payload '{"lease_seconds":1800}'
acc op update_progress ACC-3 --payload '{"progress":60}'
acc images ACC-3 before.png after.png --caption "Login form, before and after"
acc op add_deliverable ACC-3 --payload '{"name":"PR","type":"pull_request","reference":"https://github.com/...","status":"ready_for_review"}'
acc op submit_review ACC-3 --payload @report.json
```

`acc op <operation>` accepts every operation the engine knows: `create_task`, `claim`, `renew_lease`, `release`, `assign`, `update_progress`, `add_subtask`, `update_subtask`, `report_blocker`, `resolve_blocker`, `request_decision`, `add_deliverable`, `update_deliverable`, `submit_review`, `comment`, `add_design`, `update_design`, `link_design`, `add_images`, `remove_image`, `reorder` and `heartbeat`. The exit code is 0 when the operation succeeds and 2 when the engine refuses it. A refusal prints the structured error, with a `violations` list that says what to fix.

The workflow is the same as the `agent-command-center` skill describes. Heartbeat at least every 10 minutes and renew your lease while you work. Report a blocker as soon as you are stuck. Attach images of visual work, and submit an honest completion report. Only a human (you, on the board) approves tasks and designs or answers decisions.

### HTTP API

| Call | Purpose |
|---|---|
| `POST /api/op` `{operation:{op, actor, task_id?, payload}}` | Runs one operation end to end. Returns 200 with the engine's answer and `written`, or 422 with `error`. |
| `POST /api/engine` `{operation, ctx}` | Runs the engine only, like `bun acc-engine.js < request.json`. Writes nothing. |
| `GET /api/doc/<collection>/<id>` | Gets one document: `{exists, data, version}` |
| `GET /api/collection/<name>?where=&orderBy=&direction=&limit=` | Lists a collection |
| `POST /api/query` `{collection, where, orderBy, direction, limit}` | Queries a collection. `where` is `[["lane","==","ready"]]`. |
| `POST /api/write` `{ops:[{op:"set"\|"update"\|"delete", path, data, ifVersion}]}` | Atomic write. A stale `ifVersion` returns 409 `version_mismatch`. |
| `POST /api/assets` (raw image body, with its `Content-Type`) | Uploads an image and returns `{id, url}`. The board serves it at `/_blob/<id>`. Use it in `add_images` as `{asset_id}`. |
| `PUT /api/previews/DS-n/<file>.dc.html` | Copies a Claude Design artboard for a design's preview (`acc preview` does this) |
| `GET /api/events` | Server-sent events, one `change` event per write. The page uses this for live updates. |
| `GET /api/export`, `POST /api/import` | Back up or restore the whole board (`acc export`, `acc import [--replace]`) |
| `GET /acc-engine.js` | The engine file, for agents that build their own context |

## Moving data from the artifact board

`acc import` reads JSON shaped like `{"collections": {"tasks": {"ACC-1": {...}}, "agents": {...}, "designs": {...}, ...}}`. That is the shape `acc export` writes. A dump of the artifact database in this shape (the `tasks`, `agents`, `designs`, `rejections`, `contracts`, `board` and `protocol` collections) imports as is. Images stored as artifact assets point at the artifact's `/_blob/` URLs, so they will not load locally. Inline (`data:`) images will.

## Layout

```
src/server.ts              Bun.serve: page, API, live events, assets, previews
src/store.ts               Versioned JSON document store (ifVersion, atomic batches, locks)
src/board.ts               First-run setup and running operations through the engine
src/client/claude-local.ts window.claude.use("db" | "user" | "assets") over the local API, bundled at startup
bin/acc.ts                 Agent CLI
test/server.test.ts        End-to-end API tests (bun test)
acc-engine.js              Contract engine 2.4.0, unchanged from the artifact
acc-engine.d.ts            Types for the engine
public/index.html          The board page from the artifact
public/preview-support.js  Preview runtime for copied Claude Design artboards, unchanged from the artifact
```

## Differences from the artifact

- One local viewer, who is the owner (`human:owner`). There are no accounts or sharing.
- The artifact database's advisory lock, which the page takes while allocating ids, is released as soon as the write it protects lands. Otherwise it expires after its TTL.
- Design previews can only be copied in with `acc preview`. The server cannot fetch canvases from claude.ai.
