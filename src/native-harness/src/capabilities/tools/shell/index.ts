import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExecutionPort, ShellArgs } from "../../../contracts/execution.ts";
import type { HarnessResultStore, ShellResultToolDefinition } from "../../../contracts/tools.ts";
import type { ToolExecutionResult } from "../../../contracts/loop.ts";
import { commandOutput } from "./output.ts";

const foregroundMs = 120_000;
export function shellDefinition(workspace: string): ShellResultToolDefinition {
  return {
    name: "shell", keepLatestWhole: true,
    description: `Run a Bash command in the session workspace ${JSON.stringify(workspace)}. Relative cwd paths start there. Use shell to inspect files and run tests. The working directory is local to this call. Long output is saved for read_tool_result. Foreground timeout defaults to 120000 ms. Set background to true for a tracked job with no default timeout. Use shell_job for status, output or cancellation.`,
    parameters: { type: "object", properties: {
      command: { type: "string", minLength: 1 }, cwd: { type: "string", minLength: 1 },
      timeoutMs: { type: "integer", minimum: 1 }, background: { type: "boolean", default: false },
    }, required: ["command"], additionalProperties: false },
  };
}

const pathText = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0") && v.isWellFormed();
type Prepared = ShellArgs & { cwd: string; background: boolean };
/** Freeze the arguments before prompting. Validation never starts a process. */
export function prepareShell(workspace: string, raw: string): { args: Prepared } | { code: string; detail: string } {
  const invalid = { code: "invalid_arguments", detail: "Provide a nonempty Bash command, optional cwd and positive integer timeoutMs." };
  let args: ShellArgs;
  try { args = JSON.parse(raw); } catch { return invalid; }
  if (!args || typeof args !== "object" || Object.keys(args).some(k => !["command", "cwd", "timeoutMs", "background"].includes(k))
    || !pathText(args.command) || (args.cwd !== undefined && !pathText(args.cwd))
    || (args.background !== undefined && typeof args.background !== "boolean")
    || (args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs <= 0))) return invalid;
  return { args: { command: args.command, cwd: args.cwd === undefined ? workspace : resolve(workspace, args.cwd),
    background: !!args.background, timeoutMs: args.timeoutMs ?? (args.background ? undefined : foregroundMs) } };
}

function directory(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}
export function shellRefusal(workspace: string, prepared: ReturnType<typeof prepareShell>) {
  if (!directory(workspace)) return { code: "workspace_unavailable", detail: "The workspace is missing or inaccessible." };
  if ("code" in prepared) return prepared;
  if (!directory(prepared.args.cwd)) return { code: "invalid_arguments", detail: "cwd must name an existing directory." };
}

export async function runShell(runner: Pick<ExecutionPort, "run">, results: HarnessResultStore, args: Prepared,
  owner: { channel: string; invocationId: string }, limit: number, signal: AbortSignal): Promise<ToolExecutionResult> {
  const output = commandOutput(results, owner, limit, signal);
  const launch = await runner.run({ ...args, ...owner, signal, output: output.output });
  if (!launch.ok) return { content: JSON.stringify(launch), outcome: { status: "failed", code: launch.code } };
  return output.finish(await launch.settled);
}
