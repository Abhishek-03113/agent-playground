/*
 * window.claude for the local board. Bundled for the browser by the server
 * at startup and served as /claude-local.js.
 *
 * The board page was written for a Claude artifact, where window.claude.use()
 * hands it the artifact database, the viewer and an asset store. This file
 * provides the same calls on top of the local server:
 *
 *   use("db")     doc(path).get/set/update/delete/onSnapshot/acquire,
 *                 collection(name)[.where().orderBy().limit()].get/onSnapshot
 *   use("user")   id(), isOwner(), name()  (the local viewer is the owner)
 *   use("assets") upload(file) -> {id, url}
 *
 * Live updates come over server-sent events from /api/events.
 */

type Json = Record<string, unknown>;

interface ServerDoc { id: string; path: string; exists: boolean; data: Json | null; version: number }
interface ServerChange extends ServerDoc { collection: string }

interface DbError extends Error { code: string }

interface DocSnapshot {
  id: string;
  ref: string;
  exists: boolean;
  version: number;
  metadata: { fromCache: false; hasPendingWrites: false };
  data(): Json | undefined;
}
interface QuerySnapshot {
  docs: DocSnapshot[];
  size: number;
  empty: boolean;
  metadata: { fromCache: false; hasPendingWrites: false };
  forEach(f: (d: DocSnapshot) => void): void;
}

type OnError = (e: { code: string; message: string }) => void;
type Unsubscribe = () => void;

interface Listener {
  kind: "doc" | "col";
  key: string; // doc path or collection name
  onError?: OnError;
  refresh(): void;
  push(changes: ServerChange[]): void;
}

const META = { fromCache: false, hasPendingWrites: false } as const;

function dbError(code: string, message: string): DbError {
  return Object.assign(new Error(message), { code });
}

async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: {} };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const r = await fetch(url, init);
  const j = (await r.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
  if (!r.ok) throw dbError(j.error?.code ?? "unavailable", j.error?.message ?? `HTTP ${r.status}`);
  return j as T;
}

function docSnap(d: ServerDoc): DocSnapshot {
  return { id: d.id, ref: d.path, exists: !!d.exists, version: d.version || 0, metadata: META, data: () => (d.exists ? d.data ?? undefined : undefined) };
}
function querySnap(docs: ServerDoc[]): QuerySnapshot {
  const ds = docs.map(docSnap);
  return { docs: ds, size: ds.length, empty: !ds.length, metadata: META, forEach: (f) => ds.forEach(f) };
}

/* ---------------- live channel ---------------- */
let listeners: Listener[] = [];
let source: EventSource | null = null;
let wasOpen = false;

function subscribe(l: Listener): Unsubscribe {
  listeners.push(l);
  connectEvents();
  l.refresh();
  return () => { listeners = listeners.filter((x) => x !== l); };
}

function connectEvents(): void {
  if (source) return;
  source = new EventSource("/api/events");
  source.addEventListener("hello", () => {
    // after a reconnect, refetch everything so nothing missed while away is lost
    if (wasOpen) listeners.forEach((l) => l.refresh());
    wasOpen = true;
  });
  source.addEventListener("change", (ev) => {
    let changes: ServerChange[];
    try { changes = JSON.parse((ev as MessageEvent<string>).data) as ServerChange[]; } catch { return; }
    for (const l of listeners) {
      const mine = changes.filter((c) => (l.kind === "doc" ? c.path === l.key : c.collection === l.key));
      if (mine.length) l.push(mine);
    }
  });
  source.onerror = () => {
    listeners.forEach((l) => l.onError?.({ code: "unavailable", message: "Lost the connection to the local server" }));
  };
}

/* ---------------- documents ---------------- */
interface WriteOptions { ifVersion?: number; merge?: boolean }

class DocRef {
  readonly id: string;
  constructor(readonly path: string) { this.id = path.split("/").slice(1).join("/"); }

  get(): Promise<DocSnapshot> { return api<ServerDoc>("GET", "/api/doc/" + this.path).then(docSnap); }
  set(data: Json, opts: WriteOptions = {}) { return this.write(opts.merge ? "update" : "set", data, opts.ifVersion); }
  update(patch: Json, opts: WriteOptions = {}) { return this.write("update", patch, opts.ifVersion); }
  delete() { return api("POST", "/api/write", { ops: [{ op: "delete", path: this.path }] }); }
  acquire(o: { holder?: string; ttlMs?: number } = {}) { return api<{ acquired: boolean }>("POST", "/api/lock", { path: this.path, holder: o.holder, ttlMs: o.ttlMs }); }
  release(o: { holder?: string } = {}) { return api("DELETE", "/api/lock", { path: this.path, holder: o.holder }); }

  onSnapshot(next: (s: DocSnapshot) => void, error?: OnError): Unsubscribe {
    let live = true;
    const unsub = subscribe({
      kind: "doc", key: this.path, onError: error,
      push: (cs) => { if (live) next(docSnap(cs[cs.length - 1])); },
      refresh: () => { this.get().then((s) => { if (live) next(s); }, (e: DbError) => error?.(e)); },
    });
    return () => { live = false; unsub(); };
  }

  private write(op: "set" | "update", data: Json, ifVersion?: number) {
    return api("POST", "/api/write", { ops: [{ op, path: this.path, data, ifVersion }] });
  }
}

/* ---------------- collections ---------------- */
interface QueryState { where: Array<[string, string, unknown]>; orderBy?: string; direction?: "asc" | "desc"; limit?: number }

class Query {
  constructor(readonly collection: string, private readonly q: QueryState = { where: [] }) {}

  private with(patch: Partial<QueryState>): Query { return new Query(this.collection, { ...this.q, ...patch }); }
  where(field: string, op: string, value: unknown) { return this.with({ where: [...this.q.where, [field, op, value]] }); }
  orderBy(field: string, direction: "asc" | "desc" = "asc") { return this.with({ orderBy: field, direction }); }
  limit(n: number) { return this.with({ limit: n }); }
  doc(id: string) { return new DocRef(this.collection + "/" + id); }

  get(): Promise<QuerySnapshot> {
    return api<{ docs: ServerDoc[] }>("POST", "/api/query", { collection: this.collection, ...this.q }).then((r) => querySnap(r.docs));
  }

  onSnapshot(next: (s: QuerySnapshot) => void, error?: OnError): Unsubscribe {
    let live = true;
    let cache: Map<string, ServerDoc> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // a plain collection is patched in place; a filtered or ordered one is refetched
    const plain = !this.q.where.length && !this.q.orderBy && !this.q.limit;
    const emit = () => { if (live && cache) next(querySnap([...cache.values()])); };
    const refresh = () => {
      this.get().then((s) => {
        if (!live) return;
        if (!plain) return next(s);
        cache = new Map(s.docs.map((d) => [d.id, { id: d.id, path: d.ref, exists: true, data: d.data() ?? null, version: d.version }]));
        emit();
      }, (e: DbError) => error?.(e));
    };
    const unsub = subscribe({
      kind: "col", key: this.collection, onError: error, refresh,
      push: (changes) => {
        if (!plain || !cache) { clearTimeout(timer); timer = setTimeout(refresh, 60); return; }
        for (const c of changes) { if (c.exists) cache.set(c.id, c); else cache.delete(c.id); }
        emit();
      },
    });
    return () => { live = false; clearTimeout(timer); unsub(); };
  }
}

const db = {
  doc: (path: string) => new DocRef(path),
  collection: (name: string) => new Query(name),
  write: (ops: Json[]) => api("POST", "/api/write", { ops }),
  batch() {
    const ops: Json[] = [];
    const b = {
      set(ref: DocRef, data: Json) { ops.push({ op: "set", path: ref.path, data }); return b; },
      update(ref: DocRef, data: Json) { ops.push({ op: "update", path: ref.path, data }); return b; },
      delete(ref: DocRef) { ops.push({ op: "delete", path: ref.path }); return b; },
      commit: () => api("POST", "/api/write", { ops }),
    };
    return b;
  },
};

const user = {
  id: () => "owner",
  isOwner: () => true,
  name: () => "You",
};

const assets = {
  async upload(file: File): Promise<{ id: string; url: string }> {
    const r = await fetch("/api/assets", {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name || "") },
      body: file,
    });
    const j = (await r.json()) as { id: string; url: string; error?: { code: string; message: string } };
    if (!r.ok) throw dbError(j.error?.code ?? "unavailable", j.error?.message ?? "Upload failed");
    return j;
  },
};

const capabilities = { db, user, assets };
type Capability = keyof typeof capabilities;

declare global {
  interface Window {
    claude: { local: true; use(name: string): Promise<(typeof capabilities)[Capability]> };
  }
}

window.claude = {
  local: true,
  async use(name: string) {
    if (!(name in capabilities)) throw new Error(`Capability ${name} is not available in the local board`);
    // check the server is there before handing out the database
    if (name === "db") await api("GET", "/api/health");
    return capabilities[name as Capability];
  },
};
