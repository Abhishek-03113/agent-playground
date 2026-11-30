/*
 * Agent Command Center: preview runtime for Claude Design artboards (.dc.html).
 * Renders a copied artboard on its own: holes, attributes, events, sc-if, sc-for,
 * state and lifecycle. dc-import children show as placeholder boxes.
 */
(function () {
  "use strict";
  var EVENTS = { onclick: "click", ondoubleclick: "dblclick", onchange: "input", oninput: "input", onsubmit: "submit",
    onkeydown: "keydown", onkeyup: "keyup", onfocus: "focus", onblur: "blur", onmouseenter: "mouseenter", onmouseleave: "mouseleave",
    onmousedown: "mousedown", onmouseup: "mouseup", onmousemove: "mousemove", onpointerdown: "pointerdown", onpointermove: "pointermove",
    onpointerup: "pointerup", onpointerenter: "pointerenter", onpointerleave: "pointerleave", onwheel: "wheel", onscroll: "scroll" };
  var HOLE = /\{\{\s*([^}]+?)\s*\}\}/g, WHOLE = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/;

  function DCLogic(props) { this.props = props || {}; this.state = {}; }
  DCLogic.prototype.setState = function (p, cb) {
    var next = typeof p === "function" ? p(this.state, this.props) : p;
    this.state = Object.assign({}, this.state, next || {});
    schedule(); if (cb) setTimeout(cb, 0);
  };
  DCLogic.prototype.forceUpdate = function (cb) { schedule(); if (cb) setTimeout(cb, 0); };
  window.DCLogic = DCLogic;

  function lookup(path, scope) {
    path = path.trim();
    if (path === "true") return true; if (path === "false") return false; if (path === "null") return null;
    if (/^-?\d+(\.\d+)?$/.test(path)) return Number(path);
    if (/^(['"]).*\1$/.test(path)) return path.slice(1, -1);
    var parts = path.split("."), v = scope;
    for (var i = 0; i < parts.length; i++) { if (v == null) return undefined; v = v[parts[i]]; }
    return v;
  }
  function str(v) { return v == null || typeof v === "function" ? "" : typeof v === "object" ? "" : String(v); }
  function interp(s, scope) { return s.replace(HOLE, function (_, p) { return str(lookup(p, scope)); }); }

  var comp = null, tpl = null, mount = null, pending = false, mounted = false;
  function schedule() { if (pending) return; pending = true; requestAnimationFrame(function () { pending = false; render(); }); }

  function processNode(node, scope) {
    if (node.nodeType === 3) { if (node.nodeValue.indexOf("{{") >= 0) node.nodeValue = interp(node.nodeValue, scope); return [node]; }
    if (node.nodeType !== 1) return [node];
    var tag = node.tagName.toLowerCase();
    if (tag === "sc-for") {
      var list = lookup((node.getAttribute("list") || "").replace(/^\s*\{\{|\}\}\s*$/g, ""), scope) || [];
      var as = node.getAttribute("as") || "item", out = [];
      (Array.isArray(list) ? list : []).forEach(function (item, i) {
        var s = Object.create(scope); s[as] = item; s.$index = i;
        Array.prototype.forEach.call(node.childNodes, function (c) { out = out.concat(processNode(c.cloneNode(true), s)); });
      });
      return out;
    }
    if (tag === "sc-if") {
      var raw = node.getAttribute("value") || "", m = raw.match(WHOLE);
      var ok = m ? !!lookup(m[1], scope) : !!raw;
      if (!ok) return [];
      var kids = [];
      Array.prototype.forEach.call(node.childNodes, function (c) { kids = kids.concat(processNode(c.cloneNode(true), scope)); });
      return kids;
    }
    if (tag === "dc-import") {
      var box = document.createElement("div"), size = (node.getAttribute("hint-size") || "100%,80px").split(",");
      box.style.cssText = "width:" + size[0] + ";height:" + (size[1] || "80px") + ";border-radius:8px;background:#efefef;display:flex;align-items:center;justify-content:center;font:12px system-ui;color:#6c6d6a";
      box.textContent = (node.getAttribute("name") || "Component") + " (open in Claude to see it)";
      return [box];
    }
    Array.prototype.slice.call(node.attributes).forEach(function (a) {
      var name = a.name, val = a.value, low = name.toLowerCase();
      if (low.indexOf("hint-") === 0) { node.removeAttribute(name); return; }
      if (val.indexOf("{{") < 0) return;
      var whole = val.match(WHOLE);
      if (EVENTS[low] || (low.indexOf("on") === 0 && whole)) {
        node.removeAttribute(name);
        var fn = whole ? lookup(whole[1], scope) : null;
        if (typeof fn === "function") node.addEventListener(EVENTS[low] || low.slice(2), function (e) { try { fn(e); } catch (err) { console.warn(err); } });
        return;
      }
      if (low === "ref") { node.removeAttribute(name); var r = whole ? lookup(whole[1], scope) : null; if (r && typeof r === "object") r.current = node; else if (typeof r === "function") r(node); return; }
      if (whole) {
        var v = lookup(whole[1], scope);
        if (v === false || v == null) { node.removeAttribute(name); return; }
        if (v === true) { node.setAttribute(name, ""); return; }
        if (low === "value" && "value" in node) node.value = str(v);
        if (low === "checked") node.checked = !!v;
        node.setAttribute(name, str(v));
        return;
      }
      node.setAttribute(name, interp(val, scope));
    });
    var kidsOut = [];
    Array.prototype.slice.call(node.childNodes).forEach(function (c) {
      var res = processNode(c, scope);
      if (res.length === 1 && res[0] === c) return;
      res.forEach(function (n) { node.insertBefore(n, c); });
      node.removeChild(c);
    });
    return [node];
  }

  function render() {
    var vals = {};
    if (comp) { try { vals = comp.renderVals() || {}; } catch (e) { console.warn("renderVals failed", e); } }
    var scope = Object.assign({}, vals);
    var frag = tpl.content.cloneNode(true), out = [];
    Array.prototype.slice.call(frag.childNodes).forEach(function (c) { out = out.concat(processNode(c, scope)); });
    var active = document.activeElement && mount.contains(document.activeElement) ? document.activeElement.getAttribute("aria-label") : null;
    mount.textContent = "";
    out.forEach(function (n) { mount.appendChild(n); });
    if (active) { var again = mount.querySelector('[aria-label="' + active.replace(/"/g, "") + '"]'); if (again) again.focus(); }
    if (!mounted) { mounted = true; if (comp && comp.componentDidMount) try { comp.componentDidMount(); } catch (e) { console.warn(e); } }
    else if (comp && comp.componentDidUpdate) try { comp.componentDidUpdate(); } catch (e) { console.warn(e); }
  }

  function boot() {
    var x = document.querySelector("x-dc");
    if (!x) return;
    var helmet = x.querySelector("helmet");
    if (helmet) { Array.prototype.slice.call(helmet.childNodes).forEach(function (n) { document.head.appendChild(n); }); helmet.remove(); }
    tpl = document.createElement("template");
    tpl.innerHTML = x.innerHTML;
    mount = document.createElement("div");
    mount.setAttribute("data-dc-root", "");
    x.replaceWith(mount);
    var sc = document.querySelector("script[data-dc-script]"), props = {};
    if (sc) {
      try {
        var spec = JSON.parse(sc.getAttribute("data-props") || "{}");
        Object.keys(spec).forEach(function (k) { if (k.charAt(0) !== "$" && spec[k] && "default" in spec[k]) props[k] = spec[k].default; });
      } catch (e) { console.warn("data-props", e); }
      try {
        var Component = new Function("DCLogic", sc.textContent + "\n;return typeof Component !== 'undefined' ? Component : null;")(DCLogic);
        if (Component) { comp = new Component(props); comp.props = props; if (!comp.state) comp.state = {}; }
      } catch (e) { console.warn("Component failed", e); }
    }
    render();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
