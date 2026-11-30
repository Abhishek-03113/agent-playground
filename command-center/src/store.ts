/*
 * A small document store that behaves like the artifact database the board
 * runs on in Claude: documents live at "collection/id", every write bumps the
 * document's integer version, and a write carrying ifVersion is refused when
 * the document changed since it was read. Batches are all or nothing.
 *
 * Everything is kept in memory and saved to one JSON file (atomic rename).
 */
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { WriteOp } from "../acc-engine.js";

export type Json = Record<string, unknown>;

export interface DocRecord { data: Json; version: number; updated_at?: string }

export interface Doc {
  id: string;
  path: string;
  exists: boolean;
  data: Json | null;
  version: number;
}

export interface Change extends Doc { collection: string }

export type WhereOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "array-contains";
export type Where = [field: string, op: WhereOp, value: unknown];

export interface ListOptions {
  where?: Where[];
  orderBy?: string;
  direction?: "asc" | "desc";
  limit?: number;
}

export type StoreErrorCode = "invalid_argument" | "version_mismatch" | "not_found" | "too_large" | "bad_json";

export class StoreError extends Error {
  path?: string;
  expected?: number;
  actual?: number;
  constructor(public code: StoreErrorCode, message: string, extra?: { path?: string; expected?: number; actual?: number }) {
    super(message);
    Object.assign(this, extra);
  }
}

const PATH_RE = /^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.@-]{1,128}$/;

function clone<T>(x: T): T {
  return x === undefined ? x : (JSON.parse(JSON.stringify(x)) as T);
}

export function splitPath(p: unknown): [collection: string, id: string] {
  if (typeof p !== "string" || !PATH_RE.test(p)) {
    throw new StoreError("invalid_argument", "Document path must look like collection/id, got " + JSON.stringify(p));
  }
  const i = p.indexOf("/");
  return [p.slice(0, i), p.slice(i + 1)];
}

export interface StoreEvents { change: [changes: Change[]] }

export class Store extends EventEmitter<StoreEvents> {
  private cols: Record<string, Record<string, DocRecord>> = {};
  private locks: Record<string, { holder: string; until: number }> = {};
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly file: string) {
    super();
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    const raw = JSON.parse(readFileSync(this.file, "utf8")) as { collections?: Store["cols"] };
    this.cols = raw.collections ?? {};
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 50);
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ format: 1, saved_at: new Date().toISOString(), collections: this.cols }));
    renameSync(tmp, this.file);
  }

  private rec(p: string): DocRecord | undefined {
    const [c, id] = splitPath(p);
    return this.cols[c]?.[id];
  }

  get(p: string): Doc {
    const [, id] = splitPath(p);
    const r = this.rec(p);
    return r
      ? { id, path: p, exists: true, data: clone(r.data), version: r.version }
      : { id, path: p, exists: false, data: null, version: 0 };
  }

  /* Typed read of a document's data, for callers that know its shape. */
  data<T>(p: string): { data: T; version: number } | null {
    const d = this.get(p);
    return d.exists ? { data: d.data as T, version: d.version } : null;
  }

  list(collection: string, opts: ListOptions = {}): Doc[] {
    const col = this.cols[collection] ?? {};
    let docs: Doc[] = Object.keys(col).map((id) => ({
      id, path: collection + "/" + id, exists: true, data: clone(col[id].data), version: col[id].version,
    }));
    for (const [field, op, value] of opts.where ?? []) {
      docs = docs.filter((d) => compare(getField(d.data, field), op, value));
    }
    if (opts.orderBy) {
      const f = opts.orderBy;
      const dir = opts.direction === "desc" ? -1 : 1;
      docs.sort((a, b) => {
        const x = getField(a.data, f) as string | number, y = getField(b.data, f) as string | number;
        return (x < y ? -1 : x > y ? 1 : 0) * dir;
      });
    }
    if (opts.limit) docs = docs.slice(0, opts.limit);
    return docs;
  }

  collections(): string[] {
    return Object.keys(this.cols);
  }

  /* Checks every op first, then applies them together. */
  write(ops: WriteOp[]): Array<{ path: string; exists: boolean; version: number }> {
    if (!Array.isArray(ops) || !ops.length) throw new StoreError("invalid_argument", "ops must be a non-empty array");
    if (ops.length > 500) throw new StoreError("invalid_argument", "At most 500 ops per write");
    const staged = new Map<string, DocRecord | null>();
    const cur = (p: string): DocRecord | null => (staged.has(p) ? staged.get(p)! : this.rec(p) ?? null);

    ops.forEach((o, i) => {
      if (!o || typeof o !== "object") throw new StoreError("invalid_argument", "op " + i + " is not an object");
      splitPath(o.path);
      const before = cur(o.path);
      if (o.ifVersion !== undefined && o.ifVersion !== null) {
        const have = before ? before.version : 0;
        if (have !== o.ifVersion) {
          throw new StoreError("version_mismatch", `${o.path} is at version ${have}, not ${o.ifVersion}. Re-read it and retry.`,
            { path: o.path, expected: o.ifVersion, actual: have });
        }
      }
      const version = (before ? before.version : 0) + 1;
      const isObject = (x: unknown): x is Json => !!x && typeof x === "object" && !Array.isArray(x);
      if (o.op === "set") {
        if (!isObject(o.data)) throw new StoreError("invalid_argument", "set needs an object in data (" + o.path + ")");
        staged.set(o.path, { data: clone(o.data), version });
      } else if (o.op === "update") {
        if (!isObject(o.data)) throw new StoreError("invalid_argument", "update needs an object in data (" + o.path + ")");
        staged.set(o.path, { data: { ...(before ? clone(before.data) : {}), ...clone(o.data) }, version });
      } else if (o.op === "delete") {
        staged.set(o.path, null);
      } else {
        throw new StoreError("invalid_argument", "Unknown op " + JSON.stringify((o as { op: unknown }).op) + " (use set, update or delete)");
      }
    });

    const now = new Date().toISOString();
    const changes: Change[] = [];
    staged.forEach((rec, p) => {
      // the write a lock was taken for has landed, so the lock has done its job
      delete this.locks[p];
      const [c, id] = splitPath(p);
      if (rec === null) {
        if (this.cols[c]) delete this.cols[c][id];
        changes.push({ path: p, collection: c, id, exists: false, data: null, version: 0 });
      } else {
        rec.updated_at = now;
        (this.cols[c] ??= {})[id] = rec;
        changes.push({ path: p, collection: c, id, exists: true, data: clone(rec.data), version: rec.version });
      }
    });
    this.save();
    this.emit("change", changes);
    return changes.map(({ path, exists, version }) => ({ path, exists, version }));
  }

  /* A short advisory lock, used by the page to allocate task and design ids. */
  acquire(p: string, holder: string, ttlMs?: number): { acquired: boolean; holder?: string; until: string } {
    splitPath(p);
    const now = Date.now();
    const l = this.locks[p];
    if (l && l.until > now && l.holder !== holder) return { acquired: false, holder: l.holder, until: new Date(l.until).toISOString() };
    const until = now + Math.max(500, Math.min(ttlMs || 5000, 60000));
    this.locks[p] = { holder, until };
    return { acquired: true, until: new Date(until).toISOString() };
  }

  releaseLock(p: string, holder: string): { released: true } {
    if (this.locks[p]?.holder === holder) delete this.locks[p];
    return { released: true };
  }
}

function getField(obj: unknown, field: string): unknown {
  return field.split(".").reduce<unknown>((v, k) => (v == null ? undefined : (v as Json)[k]), obj);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function compare(a: unknown, op: WhereOp, b: unknown): boolean {
  switch (op) {
    case "==": return same(a, b);
    case "!=": return !same(a, b);
    case "<": return (a as number) < (b as number);
    case "<=": return (a as number) <= (b as number);
    case ">": return (a as number) > (b as number);
    case ">=": return (a as number) >= (b as number);
    case "in": return Array.isArray(b) && b.some((x) => same(x, a));
    case "not-in": return Array.isArray(b) && !b.some((x) => same(x, a));
    case "array-contains": return Array.isArray(a) && a.some((x) => same(x, b));
    default: throw new StoreError("invalid_argument", "Unknown where operator " + String(op));
  }
}
