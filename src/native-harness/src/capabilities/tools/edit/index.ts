import { statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { EditArgs, ExecutionPort } from "../../../contracts/execution.ts";
import type { ToolDefinition, ToolExecutionResult } from "../../../contracts/loop.ts";
import { preview } from "./diff.ts";
import { maxFileBytes, replace, type Problem } from "./replace.ts";

export function editDefinition(workspace: string): ToolDefinition {
  return { name: "edit",
    description: `Edit one UTF-8 file atomically in ${JSON.stringify(workspace)} or at an absolute path. Read with shell first. Each old must match once unless replaceAll. Edits run in order. Empty old creates a missing file and parents. Limit 1 MiB.`,
    parameters: { type: "object", required: ["path", "edits"], additionalProperties: false, properties: {
      path: { type: "string", minLength: 1 },
      edits: { type: "array", minItems: 1, items: { type: "object", additionalProperties: false,
        required: ["old", "new"], properties: { old: { type: "string" }, new: { type: "string" }, replaceAll: { type: "boolean" } } } },
    } } };
}

const validText = (v: unknown): v is string => typeof v === "string" && !v.includes("\0") && v.isWellFormed();
function parse(raw: string): EditArgs | Problem {
  const invalid = { code: "invalid_arguments", message: "Provide a path and nonempty edits array of old and new strings." };
  let args: EditArgs;
  try { args = JSON.parse(raw); } catch { return invalid; }
  if (!args || !validText(args.path) || !args.path || args.path.endsWith("/") || !Array.isArray(args.edits) ||
    !args.edits.length || Object.keys(args).some(key => !["path", "edits"].includes(key))) return invalid;
  for (const [edit_index, item] of args.edits.entries()) {
    if (!item || !validText(item.old) || !validText(item.new) ||
      (item.replaceAll !== undefined && typeof item.replaceAll !== "boolean") ||
      Object.keys(item).some(key => !["old", "new", "replaceAll"].includes(key))) return { ...invalid, edit_index };
  }
  return args;
}

export function workspaceProblem(cwd: string) {
  try { if (statSync(cwd).isDirectory()) return; } catch {}
  return { code: "workspace_unavailable", message: "Restore the workspace directory or rebind the session." };
}

async function resolveTarget(port: ExecutionPort, cwd: string, path: string, signal: AbortSignal) {
  const root = await port.realpath(cwd, signal);
  if (!root.ok) return root;
  const target = await port.realpath(isAbsolute(path) ? path : cwd + "/" + path, signal);
  if (!target.ok) return target;
  const rel = relative(root.value, target.value);
  return { path: target.value, outsideWorkspace: rel === ".." || rel.startsWith("../") };
}

async function plan(port: ExecutionPort, path: string, edits: EditArgs["edits"], signal: AbortSignal):
  Promise<Problem | { before?: string; mode?: number; text: string; whitespace_tolerant: boolean }> {
  const read = await port.read(path, maxFileBytes, signal);
  if (!read.ok) return read;
  let before: string | undefined;
  if (read.value) {
    const binary = { code: "binary_file", message: "Expected a UTF-8 text file." };
    if (read.value.bytes.includes(0)) return binary;
    try { before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.value.bytes); }
    catch { return binary; }
  }
  const change = replace(before, edits);
  if ("code" in change) return change;
  return { before, mode: read.value?.mode, ...change };
}

// Shared across channels and sessions using the same local filesystem.
// Hold the lock only for the final read, rematch and rename, never while asking.
const tails = new Map<string, Promise<void>>();
async function serial<T>(path: string, apply: () => Promise<T>) {
  const previous = tails.get(path);
  const { promise, resolve } = Promise.withResolvers<void>();
  tails.set(path, promise);
  try { await previous; return await apply(); }
  finally { resolve(); if (tails.get(path) === promise) tails.delete(path); }
}

interface PreparedEdit {
  outsideWorkspace?: boolean;
  problem?: Problem;
  approval?: { outsideWorkspace: boolean; diff: string; diffTruncated: boolean };
  execute?(signal: AbortSignal): Promise<ToolExecutionResult>;
}

export async function prepareEdit(port: ExecutionPort, cwd: string, raw: string, limit: number,
  decide: (outside: boolean) => "ask" | "allow" | "deny", signal: AbortSignal): Promise<PreparedEdit> {
  const problem = workspaceProblem(cwd);
  if (problem) return { problem };
  const args = parse(raw);
  if ("code" in args) return { problem: args };
  const target = await resolveTarget(port, cwd, args.path, signal);
  if ("code" in target) return { problem: target };
  const { path, outsideWorkspace } = target;
  const rule = decide(outsideWorkspace);
  if (rule === "deny") return { outsideWorkspace, problem: { code: "policy_denied", message: "Policy denies this path." } };
  const proposed = rule === "ask" ? await plan(port, path, args.edits, signal) : undefined;
  if (proposed && "code" in proposed) return { outsideWorkspace, problem: proposed };
  const view = proposed && preview(path, proposed.before, proposed.text, limit, outsideWorkspace, proposed.whitespace_tolerant);
  const failure = (problem: Problem): ToolExecutionResult => ({
    content: JSON.stringify({ ok: false, outsideWorkspace, ...problem }), outcome: { status: "failed", code: problem.code },
  });
  const stale = { code: "stale", message: "The target changed. Read it again and retry." };
  return { outsideWorkspace,
    approval: view && { outsideWorkspace, diff: view.diff, diffTruncated: view.diffTruncated },
    execute: signal => serial(path, async () => {
      const missing = workspaceProblem(cwd);
      if (missing) return failure(missing);
      const current = await resolveTarget(port, cwd, args.path, signal);
      if ("code" in current || current.path !== path || current.outsideWorkspace !== outsideWorkspace) return failure(stale);
      const next = await plan(port, path, args.edits, signal);
      if ("code" in next) return failure(proposed ? { ...stale, edit_index: next.edit_index } : next);
      if (proposed && (next.before !== proposed.before || next.mode !== proposed.mode)) return failure(stale);
      const written = await port.writeAtomic(path, Buffer.from(next.text), next.mode, signal);
      if (!written.ok) return failure(written);
      return { content: JSON.stringify(view ?? preview(path, next.before, next.text, limit, outsideWorkspace, next.whitespace_tolerant)),
        outcome: { status: "succeeded" } };
    }),
  };
}
