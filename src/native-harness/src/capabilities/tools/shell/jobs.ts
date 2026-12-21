import { randomUUID } from "node:crypto";
import type { JobCompletionNotice, ExecutionPort, ResourceLifecycle, RunOutcome, ShellArgs, ShellJobArgs, ShellJobRecord } from "../../../contracts/execution.ts";
import type { SessionStorage } from "../../../contracts/storage.ts";
import type { HarnessResultStore } from "../../../contracts/tools.ts";
import type { SendResult } from "../../../contracts/agent.ts";
import type { ToolDefinition, ToolExecutionResult } from "../../../contracts/loop.ts";

export const jobDefinition: ToolDefinition = {
  name: "shell_job", description: "Check a background shell job, get its result_id for read_tool_result, or cancel it. Use the id returned by shell in this channel.",
  parameters: { type: "object", required: ["id", "action"], additionalProperties: false, properties: {
    id: { type: "string", minLength: 1 }, action: { type: "string", enum: ["status", "output", "cancel"] },
  } },
};

type Job = ShellJobRecord & { path?: string };
type Terminal = Extract<Job, { state: "terminal" }>;
type Owner = Pick<Job, "channel" | "turnId" | "callId" | "policyNames">;
const invocation = (job: Job) => ({ channel: job.channel, invocationId: job.turnId + ":" + job.callId });
const failed = (code: string, message: string): ToolExecutionResult => ({
  content: JSON.stringify({ ok: false, code, message }), outcome: { status: "failed", code },
});
const success = (value: object): ToolExecutionResult => ({
  content: JSON.stringify({ ok: true, ...value }), outcome: { status: "succeeded" },
});
const confirmed = (outcome: Terminal["outcome"]) => outcome.status === "exited" || outcome.status === "failed" ||
  ("termination" in outcome && outcome.termination === "confirmed");

export function shellJobs(records: NonNullable<SessionStorage["workspaceRecords"]>, runner: Pick<ExecutionPort, "run">,
  results: HarnessResultStore, notify: (notice: JobCompletionNotice) => SendResult) {
  const jobs = new Map<string, Job>();
  const outputs = new Map<string, Job>();
  const active = new Map<string, { channel: string; abort: AbortController; done: Promise<boolean> }>();
  const fenced = new Set<string>(), retired = new Set<string>(), uncertain = new Set<string>();
  let paused = false, stopped = false, started = false;
  const blocked = (channel: string) => stopped || paused || fenced.has(channel) || retired.has(channel);
  function remember(job: Job) {
    jobs.set(job.id, job);
    if (job.output) outputs.set(job.output.resultId, job);
  }
  function commit(job: Job) {
    const saved = records.put(job.id, JSON.stringify(job));
    if (!saved.ok) throw new Error(saved.error.message);
    remember(job);
  }
  const existing = records.all();
  if (!existing.ok) throw new Error(existing.error.message);
  for (const value of existing.value) remember(JSON.parse(value));

  // Startup channel changes can resume a checkpoint before start(). Only
  // records inherited from the previous owner are candidates for recovery.
  const unfinished = [...jobs.values()].filter(job => job.state !== "terminal");
  let retry: ReturnType<typeof setTimeout> | undefined;
  function later() {
    if (retry || stopped) return;
    retry = setTimeout(() => { retry = undefined; flush(); }, 1000);
    retry.unref();
  }
  function deliver(job: Terminal) {
    if (!started || blocked(job.channel) || !job.noticePending) return;
    try {
      // Use only committed fields so a lost receipt replays the same bytes.
      const receipt = notify({ channelId: job.channel, itemId: `job:${job.id}`, source: "shell_job",
        policyNames: job.policyNames.filter(name => name !== "__legacy_allow"),
        text: JSON.stringify({ id: job.id, outcome: job.outcome, result_id: job.output?.resultId, bytes: job.output?.bytes }) });
      if (receipt.accepted || receipt.code === "channel_retired") commit({ ...job, noticePending: false });
      else if (receipt.code !== "channel_suspended" && receipt.code !== "not_running") later();
    } catch { later(); }
  }
  function flush() {
    for (const job of jobs.values()) if (job.state === "terminal") deliver(job);
  }
  function finish(job: Job, outcome: Terminal["outcome"], noticePending = true) {
    const terminal: Terminal = { ...job, state: "terminal", outcome, noticePending };
    commit(terminal);
    deliver(terminal);
  }
  async function recover(job: Job) {
    if (job.output) {
      try {
        const page = await results.read({ ...invocation(job), resultId: job.output.resultId, offset: 0, length: 1 }, new AbortController().signal);
        job.output.bytes = page.totalBytes;
      } catch { /* Keep expired or unavailable output references identifiable. */ }
    }
    finish(job, { status: "uncertain" });
  }
  let recovering: Promise<void> | undefined;
  function start() {
    if (started || stopped) return;
    started = true;
    flush();
    recovering = Promise.all(unfinished.map(recover)).then(() => {});
    void recovering.catch(() => { /* The durable unfinished row survives for recovery. */ });
  }

  async function launch(owner: Owner, args: ShellArgs & { cwd: string }, signal: AbortSignal): Promise<ToolExecutionResult> {
    if (blocked(owner.channel) || signal.aborted) return failed("tool_interrupted", "Background launch is fenced.");
    const id = randomUUID(), abort = new AbortController();
    const done = Promise.withResolvers<boolean>();
    // Register before any await. A racing suspension joins this same settlement.
    active.set(id, { channel: owner.channel, abort, done: done.promise });
    const settle = (ok: boolean) => {
      if (!ok) uncertain.add(owner.channel);
      active.delete(id);
      done.resolve(ok);
    };
    const interrupt = () => abort.abort();
    signal.addEventListener("abort", interrupt, { once: true });
    let writer: Awaited<ReturnType<NonNullable<HarnessResultStore["begin"]>>> | undefined;
    let launched = false;
    let attempted: Job | undefined;
    try {
      writer = await results.begin!({ channel: owner.channel, invocationId: owner.turnId + ":" + owner.callId });
      if (abort.signal.aborted || blocked(owner.channel)) {
        await writer.close();
        settle(true);
        return failed("tool_interrupted", "Cancelled before launch.");
      }
      const job: Job = { ...owner, id, command: args.command, cwd: args.cwd, state: "launching", output: writer.reference, path: writer.path };
      commit(job);
      attempted = job;
      const run = await runner.run({ ...args, ...invocation(job), background: true, signal: abort.signal,
        output: (_stream, chunk) => writer!.append(chunk) });
      if (!run.ok) {
        await writer.close();
        finish(job, { status: "failed", code: run.code }, false);
        settle(true);
        return failed(run.code, run.message);
      }
      launched = true;
      // The runner now belongs to this session, independent of the launching turn.
      void run.settled.catch((): RunOutcome => ({ status: "uncertain" })).then(async outcome => {
        try {
          await writer!.close();
          finish(job, outcome);
          settle(confirmed(outcome));
        } catch {
          try { finish(job, { status: "uncertain" }); } catch { /* Recover from launching/running on reopen. */ }
          settle(false);
        }
      });
      commit({ ...job, state: "running" });
      return success({ id, state: "running" });
    } catch {
      abort.abort();
      if (!launched) {
        await writer?.close().catch(() => {});
        if (attempted) {
          try { finish(attempted, { status: "uncertain" }); } catch { /* Leave the launch record for recovery. */ }
        }
        settle(!attempted);
      }
      return failed("execution_uncertain", "Background job could not be recorded or launched reliably. Do not repeat blindly.");
    } finally { signal.removeEventListener("abort", interrupt); }
  }

  async function control(channel: string, raw: string): Promise<ToolExecutionResult> {
    const invalid = failed("invalid_arguments", "Provide id and action status, output or cancel.");
    let args: ShellJobArgs;
    try { args = JSON.parse(raw); } catch { return invalid; }
    if (!args || typeof args.id !== "string" || !args.id || !["status", "output", "cancel"].includes(args.action) ||
      Object.keys(args).some(key => key !== "action" && key !== "id")) return invalid;
    await recovering;
    let job = jobs.get(args.id);
    if (!job || job.channel !== channel) return failed("job_not_found", "No job with this id in this channel.");
    if (args.action === "cancel") {
      const live = active.get(args.id);
      live?.abort.abort();
      await live?.done;
      job = jobs.get(args.id)!;
    }
    return success({ id: job.id, state: job.state, ...(job.state === "terminal" ? { outcome: job.outcome } : {}),
      ...(args.action === "output" && job.output ? { result_id: job.output.resultId, bytes: job.output.bytes,
        expires_at: job.output.expiresAt, path: job.path } : {}) });
  }

  async function cancel(channel?: string) {
    const selected = [...active.values()].filter(entry => channel === undefined || channel === entry.channel);
    for (const entry of selected) entry.abort.abort();
    await Promise.all(selected.map(entry => entry.done));
    return channel === undefined ? !uncertain.size : !uncertain.has(channel);
  }
  const resources: ResourceLifecycle = {
    async suspend(channel) {
      if (channel === undefined) paused = true; else fenced.add(channel);
      return await cancel(channel) ? "confirmed" : "pending";
    },
    resume(channel) {
      if (channel === undefined) paused = false; else fenced.delete(channel);
      queueMicrotask(flush);
    },
    async deleteChannel(channel) { retired.add(channel); await cancel(channel); },
    async stop() {
      stopped = true;
      clearTimeout(retry);
      await cancel();
      await recovering;
    },
  };
  return { launch, control, start, resources, busy: () => !!active.size,
    locate(id: string) {
      const job = outputs.get(id);
      if (job?.output) return { channel: job.channel, turnId: job.turnId, callId: job.callId, reference: job.output, live: job.state !== "terminal" };
    },
  };
}
