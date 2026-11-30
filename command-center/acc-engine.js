/*
 * Agent Command Center: contract engine v1.0.0
 *
 * The one place where lane contracts and operation rules live.
 * The board page runs it for human actions. Agents in any Claude session
 * fetch it from the board database (protocol/engine, field "source"),
 * save it as acc-engine.js and run it before every write:
 *
 *   node acc-engine.js < request.json
 *
 * request.json is {"operation": {...}, "ctx": {...}} or {"audit": true, "task": {...}, "ctx": {...}}.
 * The answer is JSON. On success it carries "writes": pass them unchanged as the
 * ops of one db_write call. On rejection it carries a structured "error" and a
 * "rejection_write" to record the refused attempt.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ACC = api;
  if (typeof require === "function" && typeof module === "object" && require.main === module) api._cli();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var ENGINE_VERSION = "2.4.0";
  var HISTORY_CAP = 150;

  var DEFAULT_LANES = [
    { id: "ready", name: "Ready" },
    { id: "in_progress", name: "In Progress" },
    { id: "blocked", name: "Blocked" },
    { id: "in_review", name: "In Review" },
    { id: "done", name: "Done" }
  ];

  var PRIORITIES = ["low", "medium", "high", "urgent"];
  var DELIVERABLE_TYPES = ["design", "prototype", "doc", "code", "pull_request", "report", "test_report", "screenshot", "link", "other"];
  var DELIVERABLE_STATUS = ["not_started", "in_progress", "ready_for_review", "approved", "changes_requested"];
  var DESIGN_TYPES = ["design", "prototype"];
  var DESIGN_STATUS = ["draft", "in_review", "approved", "changes_requested"];
  var CLAUDE_ARTIFACT_RE = "^https://claude\\.ai/artifact/[A-Za-z0-9_-]+";
  var UUID_RE = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
  function designSource(ref) { return new RegExp(CLAUDE_ARTIFACT_RE).test(ref || "") ? "claude" : "external"; }
  var IMAGE_KINDS = ["result", "screenshot", "before", "after", "mockup", "diagram", "other"];
  var IMAGE_DATA_RE = /^data:image\/(png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+\/=]+$/;
  var IMAGE_DATA_MAX = 200000, IMAGE_DATA_TASK_MAX = 220000;
  var AGENT_STATUS = ["idle", "working", "waiting", "blocked", "failed", "offline"];
  var ACTOR_RE = "^(agent:[a-z0-9][a-z0-9-]{1,40}|human:[A-Za-z0-9_.@-]{1,64})$";
  var AGENT_ID_RE = "^[a-z0-9][a-z0-9-]{1,40}$";

  /* ------------------------------------------------------------------ */
  /* Lane contracts. JSON Schema (draft 2020-12 subset) plus named rules */
  /* ------------------------------------------------------------------ */

  var base = {
    id: { type: "string", pattern: "^[A-Z][A-Z0-9]{1,7}-[0-9]+$" },
    title: { type: "string", minLength: 3, maxLength: 120 },
    description: { type: "string", maxLength: 4000 },
    lane: { type: "string" },
    priority: { enum: PRIORITIES },
    labels: { type: "array", items: { type: "string", maxLength: 32 }, maxItems: 12 },
    created_by: { type: "string", pattern: ACTOR_RE },
    dependencies: { type: "array", items: { type: "string" } },
    assigned_agent_id: { type: ["string", "null"] },
    design_refs: { type: "array", items: { type: "string", pattern: "^DS-[0-9]+$" } }
  };

  function ext(extra) {
    var o = {};
    Object.keys(base).forEach(function (k) { o[k] = base[k]; });
    Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }

  var completionReportSchema = {
    type: "object",
    required: ["summary", "approach", "changes", "deliverable_ids", "acceptance_criteria_results", "remaining_concerns", "next_steps"],
    properties: {
      summary: { type: "string", minLength: 20, description: "What was completed" },
      approach: { type: "string", minLength: 10, description: "How it was done" },
      changes: { type: "array", minItems: 1, items: { type: "string", minLength: 3 }, description: "What changed" },
      deliverable_ids: { type: "array", minItems: 1, items: { type: "string" } },
      acceptance_criteria_results: {
        type: "array", minItems: 1,
        items: {
          type: "object", required: ["criterion", "met", "evidence"],
          properties: { criterion: { type: "string" }, met: { type: "boolean" }, evidence: { type: "string", minLength: 3 } }
        }
      },
      deviations: { type: "string", description: "Required when any criterion is not met" },
      remaining_concerns: { type: "array", items: { type: "string" } },
      next_steps: { type: "array", items: { type: "string" } }
    }
  };

  var CONTRACTS = {
    ready: {
      lane: "ready", version: "2.0.0",
      summary: "Actionable work any permitted agent can claim",
      from: ["(create)", "in_progress", "blocked", "in_review", "done"],
      actors: ["agent", "human"],
      schema: {
        type: "object",
        required: ["id", "title", "priority", "created_by", "objective", "acceptance_criteria"],
        properties: ext({
          objective: { type: "string", minLength: 10 },
          acceptance_criteria: { type: "array", minItems: 1, items: { type: "string", minLength: 3 } }
        })
      },
      rules: ["no_lease", "dependencies_exist"]
    },
    in_progress: {
      lane: "in_progress", version: "1.0.0",
      summary: "Claimed by one agent holding a live lease",
      from: ["ready"],
      actors: ["agent"],
      schema: {
        type: "object",
        required: ["id", "title", "priority", "created_by", "objective", "acceptance_criteria", "assigned_agent_id", "lease"],
        properties: ext({
          objective: { type: "string", minLength: 10 },
          acceptance_criteria: { type: "array", minItems: 1, items: { type: "string", minLength: 3 } },
          assigned_agent_id: { type: "string", pattern: AGENT_ID_RE },
          lease: {
            type: "object", required: ["agent_id", "expires_at"],
            properties: { agent_id: { type: "string" }, expires_at: { type: "string" } }
          }
        })
      },
      rules: ["dependencies_done", "lease_matches_assignee", "lease_live"]
    },
    blocked: {
      lane: "blocked", version: "1.0.0",
      summary: "Cannot progress until an open blocker is resolved",
      from: ["ready", "in_progress"],
      actors: ["agent", "human"],
      schema: {
        type: "object",
        required: ["id", "title", "priority", "created_by", "objective", "acceptance_criteria", "blocker"],
        properties: ext({
          objective: { type: "string", minLength: 10 },
          acceptance_criteria: { type: "array", minItems: 1, items: { type: "string", minLength: 3 } },
          blocker: {
            type: "object",
            required: ["id", "status", "description", "reason", "resolution_required", "resolver", "needs_decision", "reported_by", "return_lane"],
            properties: {
              status: { const: "open" },
              description: { type: "string", minLength: 5 },
              reason: { type: "string", minLength: 5 },
              resolution_required: { type: "string", minLength: 5 },
              resolver: { type: "string", pattern: "^(human|agent:[a-z0-9-]+|task:[A-Z0-9]+-[0-9]+)$" },
              needs_decision: { type: "boolean" },
              return_lane: { enum: ["ready", "in_progress"] }
            }
          }
        })
      },
      rules: ["no_lease"]
    },
    in_review: {
      lane: "in_review", version: "1.0.0",
      summary: "Finished by the agent, waiting for human review",
      from: ["in_progress"],
      actors: ["agent"],
      schema: {
        type: "object",
        required: ["id", "title", "priority", "created_by", "objective", "acceptance_criteria", "assigned_agent_id", "completion_report", "deliverables"],
        properties: ext({
          assigned_agent_id: { type: "string", pattern: AGENT_ID_RE },
          deliverables: { type: "array", minItems: 1 },
          completion_report: completionReportSchema
        })
      },
      rules: ["subtasks_done", "no_open_blocker", "no_open_decision", "deliverable_ready", "progress_complete", "criteria_covered", "report_deliverables_exist"]
    },
    done: {
      lane: "done", version: "1.0.0",
      summary: "Approved by a human with a complete report",
      from: ["in_review"],
      actors: ["agent", "human"],
      schema: {
        type: "object",
        required: ["id", "title", "priority", "created_by", "completion_report", "approval"],
        properties: ext({
          completion_report: completionReportSchema,
          approval: {
            type: "object", required: ["status", "by", "at"],
            properties: { status: { const: "approved" }, by: { type: "string", pattern: "^human:" }, at: { type: "string" } }
          }
        })
      },
      rules: ["criteria_covered", "report_deliverables_exist", "deliverables_approved"]
    }
  };

  var RULE_TEXT = {
    no_lease: "No agent may hold an execution lease",
    dependencies_exist: "Every dependency must name an existing task",
    dependencies_done: "Every dependency must be in Done",
    lease_matches_assignee: "The lease holder must be the assigned agent",
    lease_live: "The lease must not have expired",
    subtasks_done: "Every subtask must be done",
    no_open_blocker: "No blocker may be open",
    no_open_decision: "No decision request may be waiting for an answer",
    deliverable_ready: "At least one deliverable must be ready for review or approved",
    progress_complete: "Progress must be 100",
    criteria_covered: "Every acceptance criterion needs a result; unmet criteria need deviations",
    report_deliverables_exist: "The report may only cite deliverables attached to the task",
    deliverables_approved: "Every deliverable cited in the report must be approved"
  };

  /* ---------------------- JSON Schema subset ------------------------ */

  function typeOf(v) {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
    return typeof v;
  }
  function typeMatches(v, t) {
    var actual = typeOf(v);
    return actual === t || (t === "number" && actual === "integer");
  }
  function short(v) {
    var s = JSON.stringify(v);
    if (s === undefined) return "undefined";
    return s.length > 80 ? s.slice(0, 77) + "..." : s;
  }

  function validateSchema(value, schema, path, out) {
    path = path || "";
    out = out || [];
    if (!schema) return out;
    if (schema.type !== undefined) {
      var types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(function (t) { return typeMatches(value, t); })) {
        out.push({ path: path || "/", rule: "type", message: "Must be " + types.join(" or "), expected: types.join("|"), received: typeOf(value) });
        return out;
      }
    }
    if (schema.const !== undefined && value !== schema.const)
      out.push({ path: path || "/", rule: "const", message: "Must equal " + short(schema.const), expected: schema.const, received: short(value) });
    if (schema.enum && schema.enum.indexOf(value) < 0)
      out.push({ path: path || "/", rule: "enum", message: "Must be one of " + schema.enum.join(", "), expected: schema.enum, received: short(value) });
    if (typeof value === "string") {
      if (schema.minLength !== undefined && value.trim().length < schema.minLength && !(value === "" && /\/[^/]+$/.test(path)))
        out.push({ path: path, rule: "minLength", message: "Needs at least " + schema.minLength + " characters", expected: schema.minLength, received: value.trim().length });
      if (schema.maxLength !== undefined && value.length > schema.maxLength)
        out.push({ path: path, rule: "maxLength", message: "At most " + schema.maxLength + " characters", expected: schema.maxLength, received: value.length });
      if (schema.pattern && !new RegExp(schema.pattern).test(value))
        out.push({ path: path, rule: "pattern", message: "Does not match " + schema.pattern, expected: schema.pattern, received: short(value) });
    }
    if (typeof value === "number") {
      if (schema.minimum !== undefined && value < schema.minimum)
        out.push({ path: path, rule: "minimum", message: "Must be at least " + schema.minimum, expected: schema.minimum, received: value });
      if (schema.maximum !== undefined && value > schema.maximum)
        out.push({ path: path, rule: "maximum", message: "Must be at most " + schema.maximum, expected: schema.maximum, received: value });
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems)
        out.push({ path: path, rule: "minItems", message: "Needs at least " + schema.minItems + " item" + (schema.minItems === 1 ? "" : "s"), expected: schema.minItems, received: value.length });
      if (schema.maxItems !== undefined && value.length > schema.maxItems)
        out.push({ path: path, rule: "maxItems", message: "At most " + schema.maxItems + " items", expected: schema.maxItems, received: value.length });
      if (schema.items) value.forEach(function (v, i) { validateSchema(v, schema.items, path + "/" + i, out); });
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      (schema.required || []).forEach(function (k) {
        if (value[k] === undefined || value[k] === null || value[k] === "")
          out.push({ path: path + "/" + k, rule: "required", message: "Required field is missing", expected: "present", received: value[k] === undefined ? "missing" : short(value[k]) });
      });
      var props = schema.properties || {};
      Object.keys(props).forEach(function (k) {
        if (value[k] !== undefined && value[k] !== null) validateSchema(value[k], props[k], path + "/" + k, out);
        else if (value[k] === null && props[k].type && [].concat(props[k].type).indexOf("null") < 0 && (schema.required || []).indexOf(k) < 0) { /* optional null ok */ }
      });
    }
    return out;
  }

  /* --------------------------- Rules -------------------------------- */

  function v(rule, path, message, expected, received) {
    return { path: path, rule: rule, message: message || RULE_TEXT[rule], expected: expected, received: received };
  }

  var RULES = {
    no_lease: function (t) { return t.lease ? [v("no_lease", "/lease", null, null, short(t.lease))] : []; },
    dependencies_exist: function (t, ctx) {
      var idx = ctx.tasks || {};
      return (t.dependencies || []).filter(function (d) { return !idx[d] && d !== t.id; })
        .map(function (d) { return v("dependencies_exist", "/dependencies", "Unknown task " + d, "existing task id", d); });
    },
    dependencies_done: function (t, ctx) {
      var idx = ctx.tasks || {};
      return (t.dependencies || []).filter(function (d) { return !idx[d] || idx[d].lane !== "done"; })
        .map(function (d) { return v("dependencies_done", "/dependencies", d + " is " + (idx[d] ? "in " + idx[d].lane : "unknown"), "done", idx[d] ? idx[d].lane : "unknown"); });
    },
    lease_matches_assignee: function (t) {
      if (!t.lease) return [];
      return t.lease.agent_id === t.assigned_agent_id ? [] : [v("lease_matches_assignee", "/lease/agent_id", null, t.assigned_agent_id, t.lease.agent_id)];
    },
    lease_live: function (t, ctx, opts) {
      if (!t.lease || (opts && opts.ignoreLeaseExpiry)) return [];
      return Date.parse(t.lease.expires_at) > Date.parse(ctx.now) ? [] : [v("lease_live", "/lease/expires_at", null, "after " + ctx.now, t.lease.expires_at)];
    },
    subtasks_done: function (t) {
      return (t.subtasks || []).filter(function (s) { return s.status !== "done"; })
        .map(function (s) { return v("subtasks_done", "/subtasks/" + s.id, "Subtask " + s.id + " is " + s.status, "done", s.status); });
    },
    no_open_blocker: function (t) { return t.blocker && t.blocker.status === "open" ? [v("no_open_blocker", "/blocker", null, "resolved or none", "open")] : []; },
    no_open_decision: function (t) {
      return (t.decisions || []).filter(function (d) { return d.status === "open"; })
        .map(function (d) { return v("no_open_decision", "/decisions/" + d.id, "Decision " + d.id + " is waiting for an answer", "answered", "open"); });
    },
    deliverable_ready: function (t) {
      var ok = (t.deliverables || []).some(function (d) { return d.status === "ready_for_review" || d.status === "approved"; });
      return ok ? [] : [v("deliverable_ready", "/deliverables", null, "ready_for_review", (t.deliverables || []).map(function (d) { return d.status; }).join(",") || "none")];
    },
    progress_complete: function (t) { return t.progress === 100 ? [] : [v("progress_complete", "/progress", null, 100, t.progress)]; },
    criteria_covered: function (t) {
      var r = t.completion_report;
      if (!r || !Array.isArray(r.acceptance_criteria_results)) return [];
      var out = [];
      var results = r.acceptance_criteria_results;
      (t.acceptance_criteria || []).forEach(function (c, i) {
        if (!results.some(function (x) { return x && x.criterion === c; }))
          out.push(v("criteria_covered", "/completion_report/acceptance_criteria_results", "No result for criterion " + (i + 1) + ": " + c, c, "missing"));
      });
      if (results.some(function (x) { return x && x.met === false; }) && !(r.deviations && r.deviations.trim().length >= 10))
        out.push(v("criteria_covered", "/completion_report/deviations", "A criterion is not met, so deviations must explain why", "text of 10 or more characters", short(r.deviations)));
      return out;
    },
    report_deliverables_exist: function (t) {
      var r = t.completion_report;
      if (!r || !Array.isArray(r.deliverable_ids)) return [];
      var ids = (t.deliverables || []).map(function (d) { return d.id; });
      return r.deliverable_ids.filter(function (id) { return ids.indexOf(id) < 0; })
        .map(function (id) { return v("report_deliverables_exist", "/completion_report/deliverable_ids", "Deliverable " + id + " is not attached", "one of " + ids.join(","), id); });
    },
    deliverables_approved: function (t) {
      var r = t.completion_report;
      if (!r || !Array.isArray(r.deliverable_ids)) return [];
      return (t.deliverables || []).filter(function (d) { return r.deliverable_ids.indexOf(d.id) >= 0 && d.status !== "approved"; })
        .map(function (d) { return v("deliverables_approved", "/deliverables/" + d.id, "Deliverable " + d.id + " is " + d.status, "approved", d.status); });
    }
  };

  function contractsFrom(ctx) { return (ctx && ctx.contracts && Object.keys(ctx.contracts).length) ? ctx.contracts : CONTRACTS; }

  function checkContract(task, contract, ctx, opts) {
    var out = validateSchema(task, contract.schema, "", []);
    (contract.rules || []).forEach(function (r) {
      if (RULES[r]) out = out.concat(RULES[r](task, ctx, opts));
      else out.push(v("unknown_rule", "/", "Contract names a rule this engine does not know: " + r, "known rule", r));
    });
    return out;
  }

  /* Audit a stored task against the contract of the lane it sits in. */
  function auditTask(task, ctx) {
    ctx = ctx || {};
    var c = contractsFrom(ctx)[task.lane];
    if (!c) return { ok: false, contract: null, violations: [v("unknown_lane", "/lane", "Lane has no contract", "a configured lane", task.lane)], warnings: [] };
    var violations = checkContract(task, c, ctx, { ignoreLeaseExpiry: true });
    var warnings = [];
    if (task.lane === "in_progress" && task.lease && ctx.now && Date.parse(task.lease.expires_at) <= Date.parse(ctx.now))
      warnings.push(v("lease_live", "/lease/expires_at", "Lease expired; another agent may take over", "after " + ctx.now, task.lease.expires_at));
    if (task.contract && task.contract !== c.lane + "@" + c.version)
      warnings.push(v("contract_version", "/contract", "Entered under " + task.contract + "; current is " + c.lane + "@" + c.version, c.lane + "@" + c.version, task.contract));
    return { ok: violations.length === 0, contract: c.lane + "@" + c.version, violations: violations, warnings: warnings };
  }

  /* ------------------------ Operations ------------------------------ */

  var S = {
    str: function (min, max) { var s = { type: "string" }; if (min) s.minLength = min; if (max) s.maxLength = max; return s; },
    strs: function (min) { var s = { type: "array", items: { type: "string", minLength: 1 } }; if (min) s.minItems = min; return s; }
  };

  var OPS = {
    register_agent: { task: false, actor: ["agent"], payload: { type: "object", required: ["name", "role"], properties: { name: S.str(2, 40), role: S.str(2, 60), description: S.str(0, 400), capabilities: S.strs() } } },
    heartbeat: { task: false, actor: ["agent"], payload: { type: "object", required: ["status"], properties: { status: { enum: AGENT_STATUS }, current_task_id: { type: ["string", "null"] }, note: S.str(0, 200) } } },
    create_task: {
      task: false, actor: ["agent", "human"],
      payload: { type: "object", required: ["title", "priority"], properties: {
        title: S.str(3, 120), description: S.str(0, 4000), priority: { enum: PRIORITIES }, lane: { enum: ["ready"] },
        objective: S.str(0, 2000), acceptance_criteria: S.strs(), labels: S.strs(), dependencies: S.strs(), parent_task_id: { type: ["string", "null"] }, assigned_agent_id: { type: ["string", "null"] }, design_refs: S.strs()
      } }
    },
    update_task: { task: true, actor: ["agent", "human"], payload: { type: "object", properties: { title: S.str(3, 120), description: S.str(0, 4000), priority: { enum: PRIORITIES }, objective: S.str(0, 2000), acceptance_criteria: S.strs(), labels: S.strs(), dependencies: S.strs() } } },
    move: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["to"], properties: { to: { type: "string" }, note: S.str(0, 400) } } },
    claim: { task: true, actor: ["agent"], payload: { type: "object", properties: { lease_seconds: { type: "integer", minimum: 60, maximum: 14400 } } } },
    renew_lease: { task: true, actor: ["agent"], payload: { type: "object", properties: { lease_seconds: { type: "integer", minimum: 60, maximum: 14400 } } } },
    release: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["reason"], properties: { reason: S.str(3, 400), keep_assignment: { type: "boolean" } } } },
    assign: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["agent_id"], properties: { agent_id: { type: ["string", "null"] }, note: S.str(0, 400) } } },
    update_progress: { task: true, actor: ["agent"], payload: { type: "object", properties: { progress: { type: "integer", minimum: 0, maximum: 100 }, note: S.str(0, 400) } } },
    add_subtask: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["title"], properties: { title: S.str(3, 120), agent_id: { type: ["string", "null"] }, depends_on: S.strs() } } },
    update_subtask: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["subtask_id"], properties: { subtask_id: S.str(1), status: { enum: ["todo", "doing", "done"] }, title: S.str(3, 120), agent_id: { type: ["string", "null"] } } } },
    report_blocker: {
      task: true, actor: ["agent", "human"],
      payload: { type: "object", required: ["description", "reason", "resolution_required", "resolver", "needs_decision"], properties: {
        description: S.str(5, 400), reason: S.str(5, 1000), resolution_required: S.str(5, 1000),
        resolver: { type: "string", pattern: "^(human|agent:[a-z0-9-]+|task:[A-Z0-9]+-[0-9]+)$" }, depends_on_task: { type: ["string", "null"] }, needs_decision: { type: "boolean" }
      } }
    },
    resolve_blocker: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["resolution"], properties: { resolution: S.str(3, 1000) } } },
    request_decision: {
      task: true, actor: ["agent"],
      payload: { type: "object", required: ["question", "context", "why", "options", "recommendation"], properties: {
        question: S.str(5, 300), context: S.str(5, 2000), why: S.str(5, 1000), recommendation: S.str(1, 1000),
        options: { type: "array", minItems: 2, maxItems: 6, items: { type: "object", required: ["id", "label"], properties: { id: S.str(1, 24), label: S.str(1, 200), consequence: S.str(0, 600) } } }
      } }
    },
    respond_decision: { task: true, actor: ["human"], payload: { type: "object", required: ["decision_id", "option_id"], properties: { decision_id: S.str(1), option_id: S.str(1), note: S.str(0, 1000) } } },
    add_deliverable: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["name", "type", "reference"], properties: { name: S.str(2, 120), type: { enum: DELIVERABLE_TYPES }, reference: S.str(1, 2000), description: S.str(0, 1000), status: { enum: ["not_started", "in_progress", "ready_for_review"] } } } },
    update_deliverable: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["deliverable_id"], properties: { deliverable_id: S.str(1), status: { enum: DELIVERABLE_STATUS }, reference: S.str(1, 2000), name: S.str(2, 120), description: S.str(0, 1000), note: S.str(0, 1000) } } },
    submit_review: { task: true, actor: ["agent"], payload: { type: "object", required: ["completion_report"], properties: { completion_report: { type: "object" } } } },
    approve: { task: true, actor: ["human"], payload: { type: "object", properties: { note: S.str(0, 1000) } } },
    request_changes: { task: true, actor: ["human"], payload: { type: "object", required: ["note"], properties: { note: S.str(3, 1000), deliverable_ids: S.strs() } } },
    complete: { task: true, actor: ["agent", "human"], payload: { type: "object" } },
    reopen: { task: true, actor: ["human"], payload: { type: "object", required: ["reason"], properties: { reason: S.str(3, 1000) } } },
    comment: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["text"], properties: { text: S.str(1, 2000) } } },
    add_images: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["images"], properties: { images: { type: "array", minItems: 1, maxItems: 12 } } } },
    remove_image: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["image_id"], properties: { image_id: { type: "string", pattern: "^I[0-9]+$" } } } },
    reorder: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["rank"], properties: { rank: { type: "number" } } } },
    link_design: { task: true, actor: ["agent", "human"], payload: { type: "object", required: ["design_id"], properties: { design_id: { type: "string", pattern: "^DS-[0-9]+$" }, unlink: { type: "boolean" } } } },
    add_design: { task: false, actor: ["agent", "human"], payload: { type: "object", required: ["name", "type", "reference"], properties: { name: S.str(2, 120), type: { enum: DESIGN_TYPES }, reference: { type: "string", pattern: "^https?://", maxLength: 2000 }, artifact_slug: { type: "string", pattern: UUID_RE }, artifact_type: S.str(1, 40), description: S.str(0, 1000), version: S.str(1, 24), status: { enum: ["draft", "in_review", "approved"] }, task_ids: S.strs(), preview: { type: "object", required: ["base", "boards"], properties: { base: { type: "string", pattern: "^previews/DS-[0-9]+/$" }, boards: { type: "array", maxItems: 80, items: { type: "object", required: ["file", "title", "w", "h"], properties: { file: { type: "string", pattern: "^[A-Za-z0-9._-]+\\.dc\\.html$" }, title: S.str(1, 160), w: { type: "integer", minimum: 100, maximum: 4000 }, h: { type: "integer", minimum: 100, maximum: 20000 } } } }, source_version: S.str(1, 40), captured_at: S.str(1, 40) } } } } },
    update_design: { task: false, actor: ["agent", "human"], payload: { type: "object", required: ["design_id"], properties: { design_id: { type: "string", pattern: "^DS-[0-9]+$" }, name: S.str(2, 120), reference: { type: "string", pattern: "^https?://", maxLength: 2000 }, artifact_slug: { type: "string", pattern: UUID_RE }, artifact_type: S.str(1, 40), description: S.str(0, 1000), version: S.str(1, 24), status: { enum: ["draft", "in_review"] }, note: S.str(0, 400), preview: { type: "object", required: ["base", "boards"], properties: { base: { type: "string", pattern: "^previews/DS-[0-9]+/$" }, boards: { type: "array", maxItems: 80, items: { type: "object", required: ["file", "title", "w", "h"], properties: { file: { type: "string", pattern: "^[A-Za-z0-9._-]+\\.dc\\.html$" }, title: S.str(1, 160), w: { type: "integer", minimum: 100, maximum: 4000 }, h: { type: "integer", minimum: 100, maximum: 20000 } } } }, source_version: S.str(1, 40), captured_at: S.str(1, 40) } } } } },
    review_design: { task: false, actor: ["human"], payload: { type: "object", required: ["design_id", "status"], properties: { design_id: { type: "string", pattern: "^DS-[0-9]+$" }, status: { enum: ["approved", "changes_requested"] }, note: S.str(0, 1000) } } }
  };

  function clone(x) { return x === undefined ? undefined : JSON.parse(JSON.stringify(x)); }
  function parseActor(a) {
    if (typeof a !== "string" || !new RegExp(ACTOR_RE).test(a)) return null;
    var i = a.indexOf(":");
    return { kind: a.slice(0, i), id: a.slice(i + 1), raw: a };
  }
  function addSeconds(iso, s) { return new Date(Date.parse(iso) + s * 1000).toISOString(); }
  function laneName(id, ctx) {
    var lanes = (ctx.config && ctx.config.lanes) || DEFAULT_LANES;
    var l = lanes.filter(function (x) { return x.id === id; })[0];
    return l ? l.name : id;
  }
  function nextSeq(task, key, prefix) {
    task.seq = task.seq || {};
    task.seq[key] = (task.seq[key] || 0) + 1;
    return prefix + task.seq[key];
  }
  function autoProgress(task) {
    var subs = task.subtasks || [];
    if (subs.length) task.progress = Math.round(100 * subs.filter(function (s) { return s.status === "done"; }).length / subs.length);
  }
  function randId(n) {
    var c = "abcdefghijklmnopqrstuvwxyz0123456789", s = "";
    for (var i = 0; i < (n || 12); i++) s += c[Math.floor(Math.random() * c.length)];
    return s;
  }

  function fail(code, message, op, ctx, violations, contract) {
    var error = {
      code: code, message: message, engine: ENGINE_VERSION,
      operation: op && op.op, task_id: (op && op.task_id) || null, actor: (op && op.actor) || null,
      contract: contract || null, violations: violations || []
    };
    var at = (ctx && ctx.now) || new Date().toISOString();
    return {
      ok: false, error: error,
      rejection_write: { op: "set", path: "rejections/" + at.replace(/[^0-9]/g, "").slice(0, 14) + "-" + randId(6), data: { at: at, actor: error.actor, operation: error.operation, task_id: error.task_id, error: error } }
    };
  }

  /*
   * run(operation, ctx)
   * operation: { op, actor: "agent:<id>"|"human:<id>", task_id?, payload }
   * ctx: { now, task, task_version, config, config_version, contracts, tasks: {id: {lane}}, agent, agent_version }
   */
  function run(op, ctx) {
    ctx = ctx || {};
    ctx.now = ctx.now || new Date().toISOString();
    if (!op || typeof op !== "object") return fail("INVALID_OPERATION", "Operation must be an object", op, ctx);
    var spec = OPS[op.op];
    if (!spec) return fail("INVALID_OPERATION", "Unknown operation " + op.op + ". Known: " + Object.keys(OPS).join(", "), op, ctx);
    var actor = parseActor(op.actor);
    if (!actor) return fail("INVALID_ACTOR", "actor must look like agent:<id> or human:<id>", op, ctx, [v("pattern", "/actor", "Bad actor", ACTOR_RE, short(op.actor))]);
    if (spec.actor.indexOf(actor.kind) < 0) return fail("ACTOR_NOT_PERMITTED", op.op + " may only be performed by " + spec.actor.join(" or "), op, ctx);
    var payload = op.payload || {};
    var pv = validateSchema(payload, spec.payload, "/payload", []);
    if (pv.length) return fail("PAYLOAD_INVALID", "The payload of " + op.op + " is not valid", op, ctx, pv);

    if (op.op === "register_agent" || op.op === "heartbeat") return agentOp(op, actor, payload, ctx);
    if (op.op === "create_task") return createTask(op, actor, payload, ctx);
    if (op.op === "add_design" || op.op === "update_design" || op.op === "review_design") return designOp(op, actor, payload, ctx);

    if (!op.task_id) return fail("INVALID_OPERATION", op.op + " needs task_id", op, ctx);
    if (!ctx.task) return fail("NOT_FOUND", "Task " + op.task_id + " was not supplied in ctx.task or does not exist", op, ctx);
    if (ctx.task.id !== op.task_id) return fail("INVALID_OPERATION", "ctx.task is " + ctx.task.id + ", not " + op.task_id, op, ctx);
    if (!ctx.task_version) return fail("INVALID_OPERATION", "ctx.task_version is required so the write is version-checked", op, ctx);

    var before = ctx.task;
    var t = clone(before);
    var res = TASK_OPS[op.op](t, before, actor, payload, ctx, op);
    if (res && res.ok === false) return res;
    var to = (res && res.to) || before.lane;
    var note = (res && res.note) || payload.note || null;
    var contracts = contractsFrom(ctx);

    if (to !== before.lane) {
      var c = contracts[to];
      if (!c) return fail("UNKNOWN_LANE", "Lane " + to + " has no contract", op, ctx);
      var cref = c.lane + "@" + c.version;
      if ((c.from || []).indexOf(before.lane) < 0)
        return fail("TRANSITION_NOT_ALLOWED", laneName(before.lane, ctx) + " to " + laneName(to, ctx) + " is not a permitted transition", op, ctx,
          [v("from", "/lane", "Allowed sources for " + laneName(to, ctx) + ": " + c.from.join(", "), c.from, before.lane)], cref);
      if ((c.actors || []).indexOf(actor.kind) < 0)
        return fail("ACTOR_NOT_PERMITTED", "Only " + c.actors.join(" or ") + " may move tasks into " + laneName(to, ctx), op, ctx, [], cref);
      t.lane = to;
      t.contract = cref;
      t.lane_entered_at = ctx.now;
      var violations = checkContract(t, c, ctx);
      if (violations.length) return fail("CONTRACT_VIOLATION", "Task " + t.id + " does not satisfy the " + laneName(to, ctx) + " contract " + c.version, op, ctx, violations, cref);
    } else {
      var cur = contracts[t.lane];
      if (cur) {
        var after = checkContract(t, cur, ctx, { ignoreLeaseExpiry: op.op !== "renew_lease" });
        var prior = checkContract(before, cur, ctx, { ignoreLeaseExpiry: true }).map(function (x) { return x.path + x.rule; });
        var fresh = after.filter(function (x) { return prior.indexOf(x.path + x.rule) < 0; });
        if (fresh.length) return fail("CONTRACT_VIOLATION", "This change would break the " + laneName(t.lane, ctx) + " contract " + cur.version, op, ctx, fresh, cur.lane + "@" + cur.version);
      }
    }

    t.updated_at = ctx.now;
    if (op.op !== "reorder") t.history = (t.history || []).concat([{ at: ctx.now, actor: actor.raw, type: op.op, from: before.lane, to: t.lane, note: note }]).slice(-HISTORY_CAP);
    var changed = Object.keys(t).filter(function (k) { return JSON.stringify(t[k]) !== JSON.stringify(before[k]); });
    return {
      ok: true, engine: ENGINE_VERSION, op: op.op, task_id: t.id, from: before.lane, to: t.lane,
      contract: t.contract || null, task: t, changed: changed,
      writes: [{ op: "set", path: "tasks/" + t.id, data: t, ifVersion: ctx.task_version }]
    };
  }

  function agentOp(op, actor, p, ctx) {
    var now = ctx.now;
    if (op.op === "register_agent") {
      var a = clone(ctx.agent) || { id: actor.id, created_at: now };
      a.id = actor.id; a.name = p.name; a.role = p.role;
      a.description = p.description || a.description || "";
      a.capabilities = p.capabilities || a.capabilities || [];
      a.status = a.status || "idle"; a.last_heartbeat_at = now; a.updated_at = now;
      var w = { op: "set", path: "agents/" + actor.id, data: a };
      if (ctx.agent_version) w.ifVersion = ctx.agent_version;
      return { ok: true, engine: ENGINE_VERSION, op: op.op, agent: a, writes: [w] };
    }
    if (!ctx.agent) return fail("NOT_REGISTERED", "Register agent " + actor.id + " with register_agent before sending heartbeats", op, ctx);
    var b = clone(ctx.agent);
    b.status = p.status; b.last_heartbeat_at = now; b.updated_at = now;
    if (p.current_task_id !== undefined) b.current_task_id = p.current_task_id;
    if (p.note !== undefined) b.note = p.note;
    return { ok: true, engine: ENGINE_VERSION, op: op.op, agent: b, writes: [{ op: "set", path: "agents/" + actor.id, data: b, ifVersion: ctx.agent_version }] };
  }

  function designOp(op, actor, p, ctx) {
    var now = ctx.now;
    if (op.op === "add_design") {
      if (!ctx.config || !ctx.config_version) return fail("INVALID_OPERATION", "add_design needs ctx.config and ctx.config_version (board/config) to allocate an id", op, ctx);
      var cfg = clone(ctx.config);
      var n = cfg.next_design_number || 1;
      cfg.next_design_number = n + 1; cfg.updated_at = now;
      var unknown = (p.task_ids || []).filter(function (id) { return !(ctx.tasks || {})[id]; });
      if (unknown.length) return fail("NOT_FOUND", "Unknown tasks: " + unknown.join(", "), op, ctx, unknown.map(function (id) { return v("exists", "/payload/task_ids", "Unknown task " + id, "existing task id", id); }));
      if (p.status === "approved" && actor.kind !== "human")
        return fail("ACTOR_NOT_PERMITTED", "Only a human may add a design as already approved", op, ctx, [v("enum", "/payload/status", null, "draft or in_review", "approved")]);
      if (p.artifact_slug && designSource(p.reference) !== "claude")
        return fail("PAYLOAD_INVALID", "artifact_slug is only for Claude artifacts; reference must be a https://claude.ai/artifact/ link", op, ctx, [v("pattern", "/payload/reference", null, CLAUDE_ARTIFACT_RE, p.reference)]);
      var d = { id: "DS-" + n, name: p.name, type: p.type, reference: p.reference, source: designSource(p.reference), artifact_slug: p.artifact_slug || null, artifact_type: p.artifact_type || null,
        description: p.description || "", version: p.version || "v1", status: p.status || "draft", preview: p.preview || null,
        created_by: actor.raw, created_at: now, updated_at: now, review: p.status === "approved" ? { status: "approved", by: actor.raw, at: now, note: "Added as approved", version: p.version || "v1" } : null,
        history: [{ at: now, actor: actor.raw, type: "add_design", note: (p.version || "v1") + (p.status === "approved" ? ", approved" : "") }] };
      var writes = [{ op: "set", path: "board/config", data: cfg, ifVersion: ctx.config_version }, { op: "set", path: "designs/" + d.id, data: d }];
      return { ok: true, engine: ENGINE_VERSION, op: op.op, design_id: d.id, design: d, writes: writes,
        follow_up: (p.task_ids || []).map(function (id) { return { op: "link_design", task_id: id, payload: { design_id: d.id } }; }) };
    }
    if (!ctx.design || !ctx.design_version) return fail("NOT_FOUND", "Pass the design in ctx.design with ctx.design_version", op, ctx);
    if (ctx.design.id !== p.design_id) return fail("INVALID_OPERATION", "ctx.design is " + ctx.design.id + ", not " + p.design_id, op, ctx);
    var x = clone(ctx.design), note;
    if (op.op === "update_design") {
      ["name", "reference", "description", "version", "status", "artifact_slug", "artifact_type", "preview"].forEach(function (k) { if (p[k] !== undefined) x[k] = p[k]; });
      x.source = designSource(x.reference);
      if (x.artifact_slug && x.source !== "claude") return fail("PAYLOAD_INVALID", "artifact_slug is only for Claude artifacts", op, ctx, [v("pattern", "/payload/reference", null, CLAUDE_ARTIFACT_RE, x.reference)]);
      if (p.version && p.version !== ctx.design.version) { x.review = null; if (!p.status) x.status = "draft"; }
      note = p.note || (p.version && p.version !== ctx.design.version ? "New version " + p.version : (p.status ? "Status " + p.status.replace(/_/g, " ") : "Updated"));
    } else {
      if (ctx.design.status !== "in_review") return fail("INVALID_STATE", "Only designs in review can be approved or sent back; this one is " + ctx.design.status.replace(/_/g, " "), op, ctx,
        [v("design_in_review", "/status", "Design must be in review", "in_review", ctx.design.status)]);
      x.status = p.status; x.review = { status: p.status, by: actor.raw, at: now, note: p.note || "", version: x.version };
      note = (p.status === "approved" ? "Approved " : "Changes requested on ") + x.version + (p.note ? ": " + p.note : "");
    }
    x.updated_at = now;
    x.history = (x.history || []).concat([{ at: now, actor: actor.raw, type: op.op, note: note }]).slice(-HISTORY_CAP);
    return { ok: true, engine: ENGINE_VERSION, op: op.op, design_id: x.id, design: x, writes: [{ op: "set", path: "designs/" + x.id, data: x, ifVersion: ctx.design_version }] };
  }

  function createTask(op, actor, p, ctx) {
    if (!ctx.config || !ctx.config_version) return fail("INVALID_OPERATION", "create_task needs ctx.config and ctx.config_version (board/config) to allocate an id", op, ctx);
    var cfg = clone(ctx.config);
    var n = cfg.next_task_number || 1;
    var id = (cfg.project_key || "ACC") + "-" + n;
    cfg.next_task_number = n + 1;
    cfg.updated_at = ctx.now;
    var lane = p.lane || "ready";
    var c = contractsFrom(ctx)[lane];
    if (!c) return fail("UNKNOWN_LANE", "Lane " + lane + " has no contract", op, ctx);
    var cref = c.lane + "@" + c.version;
    if ((c.from || []).indexOf("(create)") < 0) return fail("TRANSITION_NOT_ALLOWED", "Tasks cannot be created in " + lane, op, ctx, [], cref);
    var badDesigns = (p.design_refs || []).filter(function (d) { return !(ctx.designs || {})[d]; });
    if (badDesigns.length) return fail("NOT_FOUND", "Unknown designs: " + badDesigns.join(", ") + " (pass ctx.designs)", op, ctx);
    var t = {
      id: id, title: p.title, description: p.description || "", lane: lane, priority: p.priority, design_refs: p.design_refs || [],
      labels: p.labels || [], objective: p.objective || "", acceptance_criteria: p.acceptance_criteria || [],
      dependencies: p.dependencies || [], parent_task_id: p.parent_task_id || null,
      assigned_agent_id: p.assigned_agent_id || null, lease: null, progress: 0,
      subtasks: [], blocker: null, decisions: [], deliverables: [], completion_report: null, approval: null,
      created_by: actor.raw, created_at: ctx.now, updated_at: ctx.now, lane_entered_at: ctx.now, contract: cref,
      seq: {}, history: [{ at: ctx.now, actor: actor.raw, type: "create_task", from: null, to: lane, note: null }]
    };
    if (t.parent_task_id && !(ctx.tasks || {})[t.parent_task_id]) return fail("NOT_FOUND", "Parent task " + t.parent_task_id + " not found in ctx.tasks", op, ctx);
    var violations = checkContract(t, c, ctx);
    if (violations.length) return fail("CONTRACT_VIOLATION", "New task does not satisfy the " + laneName(lane, ctx) + " contract " + c.version, op, ctx, violations, cref);
    return {
      ok: true, engine: ENGINE_VERSION, op: op.op, task_id: id, to: lane, contract: cref, task: t,
      writes: [{ op: "set", path: "board/config", data: cfg, ifVersion: ctx.config_version }, { op: "set", path: "tasks/" + id, data: t }]
    };
  }

  function needAssignee(t, actor, op, ctx, what) {
    if (actor.kind === "human") return null;
    if (t.assigned_agent_id !== actor.id)
      return fail("ACTOR_NOT_PERMITTED", "Only the assigned agent (" + (t.assigned_agent_id || "none") + ") may " + what, op, ctx,
        [v("assignee", "/assigned_agent_id", null, actor.id, t.assigned_agent_id)]);
    return null;
  }
  function find(list, id) { return (list || []).filter(function (x) { return x.id === id; })[0]; }

  var TASK_OPS = {
    update_task: function (t, b, actor, p, ctx, op) {
      if (t.lane === "done") return fail("INVALID_STATE", "Done tasks are read-only; reopen first", op, ctx);
      if (t.assigned_agent_id && actor.kind === "agent" && t.assigned_agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "edit this task");
      ["title", "description", "priority", "objective", "acceptance_criteria", "labels", "dependencies"].forEach(function (k) { if (p[k] !== undefined) t[k] = p[k]; });
    },
    move: function (t, b, actor, p, ctx, op) {
      var special = { in_progress: "claim", blocked: "report_blocker", in_review: "submit_review", done: "approve or complete", ready: "release, resolve_blocker, request_changes or reopen" };
      if (special[p.to]) return fail("USE_DEDICATED_OPERATION", "Enter " + laneName(p.to, ctx) + " with " + special[p.to] + ", which carries the fields its contract needs", op, ctx);
      if (b.lane === "in_progress") return fail("USE_DEDICATED_OPERATION", "Leave In Progress with release, report_blocker or submit_review", op, ctx);
      if (b.lane === "blocked") return fail("USE_DEDICATED_OPERATION", "Leave Blocked with resolve_blocker", op, ctx);
      if (b.lane === "in_review" || b.lane === "done") return fail("USE_DEDICATED_OPERATION", "Leave " + laneName(b.lane, ctx) + " with request_changes or reopen", op, ctx);
      return { to: p.to, note: p.note };
    },
    claim: function (t, b, actor, p, ctx, op) {
      var takeover = b.lane === "in_progress" && b.lease && Date.parse(b.lease.expires_at) <= Date.parse(ctx.now);
      if (b.lane !== "ready" && !takeover) {
        if (b.lane === "in_progress") return fail("LEASE_HELD", "Task is held by " + b.lease.agent_id + " until " + b.lease.expires_at, op, ctx, [v("lease_live", "/lease", "Lease is live", "expired or none", b.lease.expires_at)]);
        return fail("TRANSITION_NOT_ALLOWED", "Only Ready tasks can be claimed; this one is in " + laneName(b.lane, ctx), op, ctx);
      }
      if (b.assigned_agent_id && b.assigned_agent_id !== actor.id && !takeover)
        return fail("RESERVED", "Task is reserved for " + b.assigned_agent_id + "; ask for a handoff with assign", op, ctx, [v("assignee", "/assigned_agent_id", null, actor.id, b.assigned_agent_id)]);
      t.assigned_agent_id = actor.id;
      t.lease = { agent_id: actor.id, expires_at: addSeconds(ctx.now, p.lease_seconds || 1800), claimed_at: ctx.now };
      if (takeover) {
        t.lease.taken_over_from = b.lease.agent_id;
        var c = contractsFrom(ctx).in_progress, vs = checkContract(t, c, ctx);
        if (vs.length) return fail("CONTRACT_VIOLATION", "Takeover would break the In Progress contract", op, ctx, vs, "in_progress@" + c.version);
        return { to: "in_progress", note: "Took over an expired lease from " + b.lease.agent_id };
      }
      return { to: "in_progress" };
    },
    renew_lease: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_progress") return fail("INVALID_STATE", "Only In Progress tasks hold leases", op, ctx);
      if (!b.lease || b.lease.agent_id !== actor.id) return fail("ACTOR_NOT_PERMITTED", "Only the lease holder may renew it", op, ctx);
      t.lease.expires_at = addSeconds(ctx.now, p.lease_seconds || 1800);
    },
    release: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_progress") return fail("INVALID_STATE", "Only In Progress tasks can be released", op, ctx);
      var e = needAssignee(t, actor, op, ctx, "release this task"); if (e) return e;
      t.lease = null;
      if (!p.keep_assignment) t.assigned_agent_id = null;
      return { to: "ready", note: p.reason };
    },
    assign: function (t, b, actor, p, ctx, op) {
      if (b.lane === "done" || b.lane === "in_review") return fail("INVALID_STATE", "Tasks in " + laneName(b.lane, ctx) + " cannot be reassigned", op, ctx);
      if (p.agent_id && !new RegExp(AGENT_ID_RE).test(p.agent_id)) return fail("PAYLOAD_INVALID", "agent_id is not a valid agent id", op, ctx, [v("pattern", "/payload/agent_id", null, AGENT_ID_RE, p.agent_id)]);
      if (b.lane === "in_progress") {
        var e = needAssignee(t, actor, op, ctx, "hand this task off"); if (e) return e;
        t.lease = null; t.assigned_agent_id = p.agent_id;
        return { to: "ready", note: "Handoff to " + (p.agent_id || "anyone") + (p.note ? ": " + p.note : "") };
      }
      if (actor.kind === "agent" && b.assigned_agent_id && b.assigned_agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "reassign this task");
      t.assigned_agent_id = p.agent_id;
      return { note: "Assigned to " + (p.agent_id || "nobody") + (p.note ? ": " + p.note : "") };
    },
    update_progress: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_progress") return fail("INVALID_STATE", "Progress is reported while In Progress", op, ctx);
      var e = needAssignee(t, actor, op, ctx, "report progress"); if (e) return e;
      if (p.progress !== undefined) {
        if ((t.subtasks || []).length) return fail("PAYLOAD_INVALID", "Progress comes from subtasks on this task; update subtasks instead", op, ctx, [v("derived", "/payload/progress", null, "omit", p.progress)]);
        t.progress = p.progress;
      }
      return { note: p.note };
    },
    add_subtask: function (t, b, actor, p, ctx, op) {
      if (b.lane === "done" || b.lane === "in_review") return fail("INVALID_STATE", "Cannot add subtasks in " + laneName(b.lane, ctx), op, ctx);
      if (actor.kind === "agent" && b.assigned_agent_id && b.assigned_agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "add subtasks");
      var id = t.id + "." + nextSeq(t, "subtask", "");
      (p.depends_on || []).forEach(function () {});
      t.subtasks = (t.subtasks || []).concat([{ id: id, title: p.title, status: "todo", agent_id: p.agent_id || null, depends_on: p.depends_on || [], created_at: ctx.now }]);
      autoProgress(t);
      return { note: "Subtask " + id + ": " + p.title };
    },
    update_subtask: function (t, b, actor, p, ctx, op) {
      var s = find(t.subtasks, p.subtask_id);
      if (!s) return fail("NOT_FOUND", "Subtask " + p.subtask_id + " not found", op, ctx);
      if (actor.kind === "agent" && b.assigned_agent_id !== actor.id && s.agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "update this subtask");
      if (p.status === "done") {
        var open = (s.depends_on || []).filter(function (d) { var x = find(t.subtasks, d); return x && x.status !== "done"; });
        if (open.length) return fail("CONTRACT_VIOLATION", "Subtask depends on unfinished subtasks", op, ctx, open.map(function (d) { return v("subtask_dependency", "/subtasks/" + d, d + " is not done", "done", "open"); }));
      }
      ["status", "title", "agent_id"].forEach(function (k) { if (p[k] !== undefined) s[k] = p[k]; });
      s.updated_at = ctx.now;
      autoProgress(t);
      return { note: "Subtask " + s.id + (p.status ? " is " + p.status : " updated") };
    },
    report_blocker: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_progress" && b.lane !== "ready") return fail("INVALID_STATE", "Blockers are reported on Ready or In Progress tasks; this one is in " + laneName(b.lane, ctx), op, ctx);
      if (b.lane === "in_progress") { var e = needAssignee(t, actor, op, ctx, "report a blocker"); if (e) return e; }
      if (b.blocker && b.blocker.status === "open") return fail("INVALID_STATE", "A blocker is already open; resolve it first", op, ctx);
      if (p.depends_on_task && !(ctx.tasks || {})[p.depends_on_task]) return fail("NOT_FOUND", "Blocking task " + p.depends_on_task + " not found in ctx.tasks", op, ctx);
      t.blocker = { id: nextSeq(t, "blocker", "B"), status: "open", description: p.description, reason: p.reason, resolution_required: p.resolution_required, resolver: p.resolver, depends_on_task: p.depends_on_task || null, needs_decision: p.needs_decision, reported_by: actor.raw, reported_at: ctx.now, return_lane: b.lane };
      t.lease = null;
      return { to: "blocked", note: p.description };
    },
    resolve_blocker: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "blocked" || !b.blocker || b.blocker.status !== "open") return fail("INVALID_STATE", "No open blocker; the task is in " + laneName(b.lane, ctx), op, ctx);
      if (actor.kind === "agent" && b.blocker.resolver !== "agent:" + actor.id && b.assigned_agent_id !== actor.id)
        return fail("ACTOR_NOT_PERMITTED", "Only a human, the named resolver or the assignee may resolve this blocker", op, ctx);
      t.blocker.status = "resolved"; t.blocker.resolution = p.resolution; t.blocker.resolved_by = actor.raw; t.blocker.resolved_at = ctx.now;
      return { to: "ready", note: p.resolution + (t.assigned_agent_id ? " (reserved for " + t.assigned_agent_id + " to claim again)" : "") };
    },
    request_decision: function (t, b, actor, p, ctx, op) {
      if (b.lane === "done") return fail("INVALID_STATE", "Done tasks cannot request decisions", op, ctx);
      var ids = p.options.map(function (o) { return o.id; });
      if (ids.length !== new Set(ids).size) return fail("PAYLOAD_INVALID", "Option ids must be unique", op, ctx);
      var d = { id: nextSeq(t, "decision", "Q"), status: "open", question: p.question, context: p.context, why: p.why, options: p.options, recommendation: p.recommendation, requested_by: actor.raw, requested_at: ctx.now, response: null };
      t.decisions = (t.decisions || []).concat([d]);
      return { note: p.question };
    },
    respond_decision: function (t, b, actor, p, ctx, op) {
      var d = find(t.decisions, p.decision_id);
      if (!d) return fail("NOT_FOUND", "Decision " + p.decision_id + " not found", op, ctx);
      if (d.status !== "open") return fail("INVALID_STATE", "Decision already answered", op, ctx);
      if (!d.options.some(function (o) { return o.id === p.option_id; })) return fail("PAYLOAD_INVALID", "Unknown option " + p.option_id, op, ctx, [v("enum", "/payload/option_id", null, d.options.map(function (o) { return o.id; }), p.option_id)]);
      d.status = "answered"; d.response = { option_id: p.option_id, note: p.note || "" }; d.responded_by = actor.raw; d.responded_at = ctx.now;
      return { note: "Answered " + d.id + ": " + find(d.options, p.option_id).label };
    },
    add_deliverable: function (t, b, actor, p, ctx, op) {
      if (b.lane === "done") return fail("INVALID_STATE", "Done tasks are read-only", op, ctx);
      if (actor.kind === "agent" && b.assigned_agent_id && b.assigned_agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "attach deliverables");
      var d = { id: nextSeq(t, "deliverable", "V"), name: p.name, type: p.type, reference: p.reference, description: p.description || "", status: p.status || "in_progress", agent_id: actor.kind === "agent" ? actor.id : null, added_by: actor.raw, updated_at: ctx.now };
      t.deliverables = (t.deliverables || []).concat([d]);
      return { note: d.id + " " + d.name };
    },
    update_deliverable: function (t, b, actor, p, ctx, op) {
      var d = find(t.deliverables, p.deliverable_id);
      if (!d) return fail("NOT_FOUND", "Deliverable " + p.deliverable_id + " not found", op, ctx);
      if (actor.kind === "agent" && (p.status === "approved" || p.status === "changes_requested"))
        return fail("ACTOR_NOT_PERMITTED", "Only a human may approve deliverables or request changes", op, ctx);
      if (actor.kind === "agent" && b.assigned_agent_id !== actor.id && d.agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "update this deliverable");
      ["status", "reference", "name", "description"].forEach(function (k) { if (p[k] !== undefined) d[k] = p[k]; });
      if (p.note) d.review_note = p.note;
      d.updated_at = ctx.now;
      return { note: d.id + (p.status ? " is " + p.status.replace(/_/g, " ") : " updated") };
    },
    submit_review: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_progress") return fail("TRANSITION_NOT_ALLOWED", "Only In Progress tasks can be submitted for review", op, ctx);
      var e = needAssignee(t, actor, op, ctx, "submit for review"); if (e) return e;
      var r = clone(p.completion_report);
      r.agent_id = actor.id; r.submitted_at = ctx.now;
      t.completion_report = r;
      t.approval = null;
      if (!(t.subtasks || []).length && t.progress !== 100) { /* explicit: agents must report 100 first */ }
      t.lease = null;
      return { to: "in_review", note: "Submitted for review" };
    },
    approve: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_review") return fail("TRANSITION_NOT_ALLOWED", "Only In Review tasks can be approved", op, ctx);
      var ids = (t.completion_report && t.completion_report.deliverable_ids) || [];
      (t.deliverables || []).forEach(function (d) { if (ids.indexOf(d.id) >= 0) { d.status = "approved"; d.updated_at = ctx.now; } });
      t.approval = { status: "approved", by: actor.raw, at: ctx.now, note: p.note || "" };
      return { to: "done", note: p.note || "Approved" };
    },
    request_changes: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_review") return fail("TRANSITION_NOT_ALLOWED", "Only In Review tasks can be sent back", op, ctx);
      var ids = p.deliverable_ids || ((t.completion_report && t.completion_report.deliverable_ids) || []);
      (t.deliverables || []).forEach(function (d) { if (ids.indexOf(d.id) >= 0) { d.status = "changes_requested"; d.review_note = p.note; d.updated_at = ctx.now; } });
      t.approval = { status: "changes_requested", by: actor.raw, at: ctx.now, note: p.note };
      t.lease = null;
      return { to: "ready", note: "Changes requested: " + p.note };
    },
    complete: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "in_review") return fail("TRANSITION_NOT_ALLOWED", "Only In Review tasks can be completed", op, ctx);
      if (actor.kind === "agent") { var e = needAssignee(t, actor, op, ctx, "complete this task"); if (e) return e; }
      return { to: "done" };
    },
    reopen: function (t, b, actor, p, ctx, op) {
      if (b.lane !== "done") return fail("TRANSITION_NOT_ALLOWED", "Only Done tasks can be reopened", op, ctx);
      t.approval = null; t.lease = null;
      return { to: "ready", note: "Reopened: " + p.reason };
    },
    comment: function (t, b, actor, p) { return { note: p.text }; },
    add_images: function (t, b, actor, p, ctx, op) {
      if (b.lane === "done") return fail("INVALID_STATE", "Done tasks are read-only; reopen first", op, ctx);
      if (actor.kind === "agent" && b.assigned_agent_id && b.assigned_agent_id !== actor.id) return needAssignee(t, actor, op, ctx, "attach images");
      var out = [], errs = [];
      p.images.forEach(function (raw, i) {
        var path = "/payload/images/" + i;
        var im = typeof raw === "string" ? { url: raw } : raw;
        if (!im || typeof im !== "object" || Array.isArray(im)) { errs.push(v("type", path, "Each image is a URL string or an image object", "string or object", typeOf(raw))); return; }
        var src = im.source || (im.data ? "data" : im.asset_id ? "asset" : im.url ? "url" : null);
        if (["url", "asset", "data"].indexOf(src) < 0) { errs.push(v("image_source", path, "An image needs url, asset_id or data", "url | asset_id | data", "none")); return; }
        var rec = { id: null, source: src, caption: "", alt: "", kind: "result" };
        if (src === "url") {
          if (typeof im.url !== "string" || !/^(https?:\/\/|\/_blob\/)/.test(im.url) || im.url.length > 2000) { errs.push(v("pattern", path + "/url", "url must be an https link or an asset /_blob/ path", "https://... or /_blob/<id>", short(im.url))); return; }
          rec.url = im.url;
        } else if (src === "asset") {
          if (typeof im.asset_id !== "string" || !/^[A-Za-z0-9_-]{4,80}$/.test(im.asset_id)) { errs.push(v("pattern", path + "/asset_id", "asset_id must be the id upload_asset returned", "opaque id", short(im.asset_id))); return; }
          rec.asset_id = im.asset_id; rec.url = typeof im.url === "string" && im.url ? im.url : "/_blob/" + im.asset_id;
        } else {
          if (typeof im.data !== "string" || !IMAGE_DATA_RE.test(im.data)) { errs.push(v("pattern", path + "/data", "data must be a base64 data:image/png, jpeg, webp, gif or avif URI", "data:image/...;base64,...", short(im.data))); return; }
          if (im.data.length > IMAGE_DATA_MAX) { errs.push(v("maxLength", path + "/data", "Inline image is too large; upload it with upload_asset and send asset_id instead", IMAGE_DATA_MAX, im.data.length)); return; }
          rec.data = im.data;
        }
        if (im.caption != null) { if (typeof im.caption !== "string" || im.caption.length > 300) { errs.push(v("maxLength", path + "/caption", "caption is text up to 300 characters", 300, short(im.caption))); return; } rec.caption = im.caption; }
        if (im.alt != null) { if (typeof im.alt !== "string" || im.alt.length > 300) { errs.push(v("maxLength", path + "/alt", "alt is text up to 300 characters", 300, short(im.alt))); return; } rec.alt = im.alt; }
        if (im.kind != null) { if (IMAGE_KINDS.indexOf(im.kind) < 0) { errs.push(v("enum", path + "/kind", null, IMAGE_KINDS, short(im.kind))); return; } rec.kind = im.kind; }
        ["width", "height"].forEach(function (k) { if (im[k] != null) { if (Number.isInteger(im[k]) && im[k] > 0 && im[k] < 20000) rec[k] = im[k]; else errs.push(v("type", path + "/" + k, k + " must be a positive integer", "integer", short(im[k]))); } });
        if (im.deliverable_id != null) { if (!find(t.deliverables, im.deliverable_id)) { errs.push(v("exists", path + "/deliverable_id", "Deliverable " + im.deliverable_id + " is not attached", "existing deliverable", short(im.deliverable_id))); return; } rec.deliverable_id = im.deliverable_id; }
        out.push(rec);
      });
      if (errs.length) return fail("PAYLOAD_INVALID", "Some images are not valid; nothing was attached", op, ctx, errs);
      var inline = (t.images || []).concat(out).reduce(function (n, x) { return n + (x.data ? x.data.length : 0); }, 0);
      if (inline > IMAGE_DATA_TASK_MAX) return fail("PAYLOAD_INVALID", "Inline images on this task would exceed " + IMAGE_DATA_TASK_MAX + " characters; upload them with upload_asset and send asset_id", op, ctx, [v("maxLength", "/images", null, IMAGE_DATA_TASK_MAX, inline)]);
      out.forEach(function (rec) { rec.id = nextSeq(t, "image", "I"); rec.added_by = actor.raw; rec.added_at = ctx.now; });
      t.images = (t.images || []).concat(out);
      return { note: "Attached " + out.length + " image" + (out.length === 1 ? "" : "s") + (out[0].caption ? ": " + out[0].caption : "") };
    },
    remove_image: function (t, b, actor, p, ctx, op) {
      var im = find(t.images, p.image_id);
      if (!im) return fail("NOT_FOUND", "Image " + p.image_id + " not found", op, ctx);
      if (b.lane === "done") return fail("INVALID_STATE", "Done tasks are read-only; reopen first", op, ctx);
      if (actor.kind === "agent" && im.added_by !== actor.raw) return fail("ACTOR_NOT_PERMITTED", "Agents may only remove images they attached", op, ctx);
      t.images = t.images.filter(function (x) { return x.id !== p.image_id; });
      return { note: "Removed image " + p.image_id };
    },
    reorder: function (t, b, actor, p, ctx, op) {
      if (!isFinite(p.rank)) return fail("PAYLOAD_INVALID", "rank must be a finite number", op, ctx);
      t.rank = p.rank;
      return { note: null };
    },
    link_design: function (t, b, actor, p, ctx, op) {
      if (b.lane === "done") return fail("INVALID_STATE", "Done tasks are read-only", op, ctx);
      if (!p.unlink && !(ctx.designs || {})[p.design_id]) return fail("NOT_FOUND", "Design " + p.design_id + " not found in ctx.designs", op, ctx, [v("exists", "/payload/design_id", null, "existing design", p.design_id)]);
      var refs = (t.design_refs || []).filter(function (d) { return d !== p.design_id; });
      if (!p.unlink) refs.push(p.design_id);
      t.design_refs = refs;
      return { note: (p.unlink ? "Unlinked " : "Linked ") + p.design_id };
    }
  };

  function defaultConfig(now) {
    return {
      name: "Agent Command Center", project_key: "ACC",
      description: "Agent-first Kanban: agents operate, humans supervise",
      context: "", lanes: clone(DEFAULT_LANES), next_task_number: 1, next_design_number: 1,
      engine_version: ENGINE_VERSION, created_at: now, updated_at: now
    };
  }

  function _cli() {
    var chunks = [];
    process.stdin.on("data", function (c) { chunks.push(c); });
    process.stdin.on("end", function () {
      var out;
      try {
        var req = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (req.audit) out = auditTask(req.task, req.ctx || {});
        else if (req.contracts) out = { engine: ENGINE_VERSION, contracts: CONTRACTS, rules: RULE_TEXT };
        else out = run(req.operation, req.ctx || {});
      } catch (e) {
        out = { ok: false, error: { code: "BAD_REQUEST", message: String(e && e.message || e) } };
      }
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      process.exitCode = out && out.ok === false ? 2 : 0;
    });
  }

  return {
    ENGINE_VERSION: ENGINE_VERSION, DEFAULT_LANES: DEFAULT_LANES, CONTRACTS: CONTRACTS, RULE_TEXT: RULE_TEXT, OPS: OPS,
    PRIORITIES: PRIORITIES, IMAGE_KINDS: IMAGE_KINDS, DESIGN_TYPES: DESIGN_TYPES, DESIGN_STATUS: DESIGN_STATUS, DELIVERABLE_TYPES: DELIVERABLE_TYPES, DELIVERABLE_STATUS: DELIVERABLE_STATUS, AGENT_STATUS: AGENT_STATUS,
    run: run, auditTask: auditTask, validateSchema: validateSchema, checkContract: checkContract, defaultConfig: defaultConfig, _cli: _cli
  };
});
