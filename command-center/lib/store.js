"use strict";
/*
 * A small document store that behaves like the artifact database the board
 * runs on in Claude: documents live at "collection/id", every write bumps the
 * document's integer version, and a write carrying ifVersion is refused when
 * the document changed since it was read. Batches are all or nothing.
 *
 * Everything is kept in memory and saved to one JSON file (atomic rename).
 */
const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");

const PATH_RE = /^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_.@-]{1,128}$/;

class StoreError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    Object.assign(this, extra || {});
  }
}

function clone(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }

function splitPath(p) {
  if (typeof p !== "string" || !PATH_RE.test(p)) throw new StoreError("invalid_argument", "Document path must look like collection/id, got " + JSON.stringify(p));
  const i = p.indexOf("/");
  return [p.slice(0, i), p.slice(i + 1)];
}

class Store extends EventEmitter {
  constructor(file) {
    super();
    this.file = file;
    this.cols = {};          // { collection: { id: { data, version, updated_at } } }
    this.locks = {};         // { path: { holder, until } }
    this._saveTimer = null;
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
    this.cols = raw.collections || {};
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.flush(); }, 50);
  }

  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ format: 1, saved_at: new Date().toISOString(), collections: this.cols }));
    fs.renameSync(tmp, this.file);
  }

  _rec(p) { const [c, id] = splitPath(p); return (this.cols[c] || {})[id]; }

  get(p) {
    const [, id] = splitPath(p);
    const r = this._rec(p);
    return r ? { id, path: p, exists: true, data: clone(r.data), version: r.version } : { id, path: p, exists: false, data: null, version: 0 };
  }

  list(collection, opts) {
    opts = opts || {};
    const col = this.cols[collection] || {};
    let docs = Object.keys(col).map((id) => ({ id, path: collection + "/" + id, exists: true, data: clone(col[id].data), version: col[id].version }));
    (opts.where || []).forEach((w) => {
      const [field, op, value] = w;
      docs = docs.filter((d) => compare(getField(d.data, field), op, value));
    });
    if (opts.orderBy) {
      const f = opts.orderBy, dir = opts.direction === "desc" ? -1 : 1;
      docs.sort((a, b) => {
        const x = getField(a.data, f), y = getField(b.data, f);
        return (x < y ? -1 : x > y ? 1 : 0) * dir;
      });
    }
    if (opts.limit) docs = docs.slice(0, opts.limit);
    return docs;
  }

  collections() { return Object.keys(this.cols); }

  /*
   * ops: [{ op: "set" | "update" | "delete", path, data, ifVersion }]
   * Checks every op first, then applies them together.
   */
  write(ops) {
    if (!Array.isArray(ops) || !ops.length) throw new StoreError("invalid_argument", "ops must be a non-empty array");
    if (ops.length > 500) throw new StoreError("invalid_argument", "At most 500 ops per write");
    const staged = new Map();
    const cur = (p) => (staged.has(p) ? staged.get(p) : (this._rec(p) || null));
    ops.forEach((o, i) => {
      if (!o || typeof o !== "object") throw new StoreError("invalid_argument", "op " + i + " is not an object");
      splitPath(o.path);
      const before = cur(o.path);
      if (o.ifVersion !== undefined && o.ifVersion !== null) {
        const have = before ? before.version : 0;
        if (have !== o.ifVersion) throw new StoreError("version_mismatch", o.path + " is at version " + have + ", not " + o.ifVersion + ". Re-read it and retry.", { path: o.path, expected: o.ifVersion, actual: have });
      }
      const version = (before ? before.version : 0) + 1;
      if (o.op === "set") {
        if (!o.data || typeof o.data !== "object" || Array.isArray(o.data)) throw new StoreError("invalid_argument", "set needs an object in data (" + o.path + ")");
        staged.set(o.path, { data: clone(o.data), version });
      } else if (o.op === "update") {
        if (!o.data || typeof o.data !== "object" || Array.isArray(o.data)) throw new StoreError("invalid_argument", "update needs an object in data (" + o.path + ")");
        const merged = Object.assign({}, before ? clone(before.data) : {}, clone(o.data));
        staged.set(o.path, { data: merged, version });
      } else if (o.op === "delete") {
        staged.set(o.path, null);
      } else {
        throw new StoreError("invalid_argument", "Unknown op " + JSON.stringify(o.op) + " (use set, update or delete)");
      }
    });
    const now = new Date().toISOString();
    const changes = [];
    staged.forEach((rec, p) => {
      // the write a lock was taken for has landed, so the lock has done its job
      delete this.locks[p];
      const [c, id] = splitPath(p);
      if (rec === null) {
        if (this.cols[c]) delete this.cols[c][id];
        changes.push({ path: p, collection: c, id, exists: false, data: null, version: 0 });
      } else {
        rec.updated_at = now;
        (this.cols[c] = this.cols[c] || {})[id] = rec;
        changes.push({ path: p, collection: c, id, exists: true, data: clone(rec.data), version: rec.version });
      }
    });
    this.save();
    this.emit("change", changes);
    return changes.map((x) => ({ path: x.path, exists: x.exists, version: x.version }));
  }

  /* A short advisory lock, used by the page to allocate task and design ids. */
  acquire(p, holder, ttlMs) {
    splitPath(p);
    const now = Date.now(), l = this.locks[p];
    if (l && l.until > now && l.holder !== holder) return { acquired: false, holder: l.holder, until: new Date(l.until).toISOString() };
    this.locks[p] = { holder, until: now + Math.max(500, Math.min(ttlMs || 5000, 60000)) };
    return { acquired: true, until: new Date(this.locks[p].until).toISOString() };
  }
  releaseLock(p, holder) {
    if (this.locks[p] && this.locks[p].holder === holder) delete this.locks[p];
    return { released: true };
  }
}

function getField(obj, field) {
  if (field === "__id__") return obj && obj.id;
  return String(field).split(".").reduce((v, k) => (v == null ? undefined : v[k]), obj);
}

function compare(a, op, b) {
  switch (op) {
    case "==": return JSON.stringify(a) === JSON.stringify(b);
    case "!=": return JSON.stringify(a) !== JSON.stringify(b);
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    case ">=": return a >= b;
    case "in": return Array.isArray(b) && b.some((x) => JSON.stringify(x) === JSON.stringify(a));
    case "not-in": return Array.isArray(b) && !b.some((x) => JSON.stringify(x) === JSON.stringify(a));
    case "array-contains": return Array.isArray(a) && a.some((x) => JSON.stringify(x) === JSON.stringify(b));
    default: throw new StoreError("invalid_argument", "Unknown where operator " + op);
  }
}

module.exports = { Store, StoreError, splitPath };
