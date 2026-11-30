/*
 * window.claude for the local board.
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
(function () {
  "use strict";

  function api(method, url, body) {
    var init = { method: method, headers: {} };
    if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
    return fetch(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = (j && j.error) || {}; var err = new Error(e.message || ("HTTP " + r.status)); err.code = e.code || "unavailable"; throw err; }
        return j;
      });
    });
  }

  function docSnap(d) {
    return { id: d.id, ref: d.path, exists: !!d.exists, version: d.version || 0, metadata: { fromCache: false, hasPendingWrites: false }, data: function () { return d.exists ? d.data : undefined; } };
  }
  function querySnap(docs) {
    var ds = docs.map(docSnap);
    return { docs: ds, size: ds.length, empty: !ds.length, metadata: { fromCache: false, hasPendingWrites: false }, forEach: function (f) { ds.forEach(f); } };
  }

  /* ---------------- live channel ---------------- */
  var listeners = [];     // { kind: "doc"|"col", path|collection, refresh() }
  var es = null, wasOpen = false;
  function connectEvents() {
    if (es) return;
    es = new EventSource("/api/events");
    es.addEventListener("hello", function () {
      // after a reconnect, refetch everything so nothing missed while away
      if (wasOpen) listeners.forEach(function (l) { l.refresh(); });
      wasOpen = true;
    });
    es.addEventListener("change", function (ev) {
      var changes = [];
      try { changes = JSON.parse(ev.data); } catch (e) { return; }
      var cols = {}, paths = {};
      changes.forEach(function (c) { cols[c.collection] = true; paths[c.path] = c; });
      listeners.forEach(function (l) {
        if (l.kind === "doc" && paths[l.path]) l.push(paths[l.path]);
        if (l.kind === "col" && cols[l.collection]) l.change(changes.filter(function (c) { return c.collection === l.collection; }));
      });
    });
    es.onerror = function () {
      listeners.forEach(function (l) { if (l.onError) l.onError({ code: "unavailable", message: "Lost the connection to the local server" }); });
    };
  }

  /* ---------------- documents ---------------- */
  function DocRef(path) { this.path = path; this.id = path.split("/").slice(1).join("/"); }
  DocRef.prototype.get = function () { return api("GET", "/api/doc/" + this.path).then(docSnap); };
  DocRef.prototype.set = function (data, opts) {
    return api("POST", "/api/write", { ops: [{ op: opts && opts.merge ? "update" : "set", path: this.path, data: data, ifVersion: opts && opts.ifVersion }] });
  };
  DocRef.prototype.update = function (patch, opts) {
    return api("POST", "/api/write", { ops: [{ op: "update", path: this.path, data: patch, ifVersion: opts && opts.ifVersion }] });
  };
  DocRef.prototype["delete"] = function () { return api("POST", "/api/write", { ops: [{ op: "delete", path: this.path }] }); };
  DocRef.prototype.acquire = function (o) { o = o || {}; return api("POST", "/api/lock", { path: this.path, holder: o.holder, ttlMs: o.ttlMs }); };
  DocRef.prototype.release = function (o) { o = o || {}; return api("DELETE", "/api/lock", { path: this.path, holder: o.holder }); };
  DocRef.prototype.onSnapshot = function (next, error) {
    var self = this, live = true;
    var l = {
      kind: "doc", path: self.path, onError: error,
      push: function (c) { if (live) next(docSnap(c)); },
      refresh: function () { self.get().then(function (s) { if (live) next(s); }, function (e) { if (error) error(e); }); }
    };
    listeners.push(l); connectEvents(); l.refresh();
    return function () { live = false; listeners = listeners.filter(function (x) { return x !== l; }); };
  };

  /* ---------------- collections ---------------- */
  function Query(collection, q) { this.collection = collection; this.q = q || { where: [] }; }
  function withQ(self, patch) { var q = JSON.parse(JSON.stringify(self.q)); Object.keys(patch).forEach(function (k) { q[k] = patch[k]; }); return new Query(self.collection, q); }
  Query.prototype.where = function (f, op, v) { var w = this.q.where.concat([[f, op, v]]); return withQ(this, { where: w }); };
  Query.prototype.orderBy = function (f, dir) { return withQ(this, { orderBy: f, direction: dir || "asc" }); };
  Query.prototype.limit = function (n) { return withQ(this, { limit: n }); };
  Query.prototype.doc = function (id) { return new DocRef(this.collection + "/" + id); };
  Query.prototype.get = function () {
    return api("POST", "/api/query", { collection: this.collection, where: this.q.where, orderBy: this.q.orderBy, direction: this.q.direction, limit: this.q.limit })
      .then(function (r) { return querySnap(r.docs); });
  };
  Query.prototype.onSnapshot = function (next, error) {
    var self = this, live = true, cache = null, timer = null;
    var plain = !self.q.where.length && !self.q.orderBy && !self.q.limit;
    function emit() { if (!live || !cache) return; var docs = Object.keys(cache).map(function (k) { return cache[k]; }); next(querySnap(docs)); }
    var l = {
      kind: "col", collection: self.collection, onError: error,
      refresh: function () {
        self.get().then(function (s) {
          if (!live) return;
          if (plain) { cache = {}; s.docs.forEach(function (d) { cache[d.id] = { id: d.id, path: d.ref, exists: true, data: d.data(), version: d.version }; }); emit(); }
          else next(s);
        }, function (e) { if (error) error(e); });
      },
      change: function (changes) {
        // a plain collection is patched in place; a filtered or ordered one is refetched
        if (!plain || !cache) { clearTimeout(timer); timer = setTimeout(l.refresh, 60); return; }
        changes.forEach(function (c) { if (c.exists) cache[c.id] = c; else delete cache[c.id]; });
        emit();
      }
    };
    listeners.push(l); connectEvents(); l.refresh();
    return function () { live = false; listeners = listeners.filter(function (x) { return x !== l; }); };
  };

  var db = {
    doc: function (path) { return new DocRef(path); },
    collection: function (name) { return new Query(name); },
    batch: function () {
      var ops = [];
      return {
        set: function (ref, data) { ops.push({ op: "set", path: ref.path, data: data }); return this; },
        update: function (ref, data) { ops.push({ op: "update", path: ref.path, data: data }); return this; },
        "delete": function (ref) { ops.push({ op: "delete", path: ref.path }); return this; },
        commit: function () { return api("POST", "/api/write", { ops: ops }); }
      };
    },
    write: function (ops) { return api("POST", "/api/write", { ops: ops }); }
  };

  var user = {
    id: function () { return "owner"; },
    isOwner: function () { return true; },
    name: function () { return "You"; }
  };

  var assets = {
    upload: function (file) {
      return fetch("/api/assets", { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name || "") }, body: file })
        .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error((j.error && j.error.message) || "Upload failed"); e.code = j.error && j.error.code; throw e; } return j; }); });
    }
  };

  var caps = { db: db, user: user, assets: assets };
  window.claude = {
    local: true,
    use: function (name) {
      if (!caps[name]) return Promise.reject(new Error("Capability " + name + " is not available in the local board"));
      // check the server is there before handing out the database
      if (name === "db") return api("GET", "/api/health").then(function () { return db; });
      return Promise.resolve(caps[name]);
    }
  };
})();
