/*
 * Types for acc-engine.js, the contract engine copied unchanged from the
 * Agent Command Center artifact. The JavaScript stays byte-for-byte the same
 * as the artifact's so both boards enforce exactly the same rules; these
 * declarations let the TypeScript code use it safely.
 */

export type LaneId = "ready" | "in_progress" | "blocked" | "in_review" | "done" | (string & {});
export type Priority = "low" | "medium" | "high" | "urgent";
export type AgentStatus = "idle" | "working" | "waiting" | "blocked" | "failed" | "offline";

export interface Lane { id: LaneId; name: string }

export interface Violation {
  path: string;
  rule: string;
  message: string;
  expected?: unknown;
  received?: unknown;
}

export interface Contract {
  lane: LaneId;
  version: string;
  summary: string;
  from: string[];
  actors: Array<"agent" | "human">;
  schema: Record<string, unknown> & { required?: string[] };
  rules: string[];
  published_at?: string;
}

/* Documents are open-ended JSON; these name the fields the server relies on. */
export interface Task {
  id: string;
  title: string;
  lane: LaneId;
  priority: Priority;
  assigned_agent_id?: string | null;
  dependencies?: string[];
  design_refs?: string[];
  [key: string]: unknown;
}
export interface Design { id: string; name: string; status: string; [key: string]: unknown }
export interface Agent { id: string; name: string; role: string; [key: string]: unknown }
export interface BoardConfig {
  name: string;
  project_key: string;
  description?: string;
  lanes: Lane[];
  next_task_number: number;
  next_design_number: number;
  [key: string]: unknown;
}

export interface WriteOp {
  op: "set" | "update" | "delete";
  path: string;
  data?: Record<string, unknown>;
  ifVersion?: number | null;
}

export interface Operation {
  op: string;
  actor: string;
  task_id?: string;
  payload?: Record<string, unknown>;
}

export interface EngineCtx {
  now?: string;
  contracts?: Record<string, Contract>;
  tasks?: Record<string, { lane: LaneId; title?: string }>;
  designs?: Record<string, { status: string }>;
  config?: BoardConfig;
  config_version?: number;
  task?: Task;
  task_version?: number;
  design?: Design;
  design_version?: number;
  agent?: Agent;
  agent_version?: number;
}

export interface EngineError {
  code: string;
  message: string;
  engine: string;
  operation: string | null;
  task_id: string | null;
  actor: string | null;
  contract: string | null;
  violations: Violation[];
}

export interface RunOk {
  ok: true;
  engine: string;
  op: string;
  writes: WriteOp[];
  task_id?: string;
  task?: Task;
  design_id?: string;
  design?: Design;
  agent?: Agent;
  from?: LaneId;
  to?: LaneId;
  contract?: string | null;
  changed?: string[];
  follow_up?: Array<{ op: string; task_id: string; payload: Record<string, unknown> }>;
}

export interface RunFail {
  ok: false;
  error: EngineError;
  rejection_write?: WriteOp;
}

export type RunResult = RunOk | RunFail;

export interface Audit { ok: boolean; contract: string | null; violations: Violation[]; warnings: Violation[] }

export const ENGINE_VERSION: string;
export const DEFAULT_LANES: Lane[];
export const CONTRACTS: Record<string, Contract>;
export const RULE_TEXT: Record<string, string>;
export const OPS: Record<string, { task: boolean; actor: Array<"agent" | "human">; payload: Record<string, unknown> }>;
export const PRIORITIES: Priority[];
export const AGENT_STATUS: AgentStatus[];

export function run(op: Operation, ctx?: EngineCtx): RunResult;
export function auditTask(task: Task, ctx?: EngineCtx): Audit;
export function defaultConfig(now: string): BoardConfig;
