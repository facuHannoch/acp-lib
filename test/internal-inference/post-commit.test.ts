import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Agent } from "../../src/agent.ts";
import { createAgentConversationId } from "../../src/agent-ids.ts";
import type { InternalInferenceStrategy } from "../../src/internal-inference/contracts.ts";
import type { DefaultInternalInferenceManagerConfig } from "../../src/internal-inference/coordination/manager.ts";
import { noopLogger } from "../../src/logger.ts";

async function setup(options: { rollback?: boolean; throwingLogger?: boolean; audit?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "acp-inference-post-commit-"));
  const warnings: Array<{ event: string; meta?: Record<string, unknown> }> = [];
  let executions = 0, classifications = 0;
  const strategy: InternalInferenceStrategy = {
    strategyId: "post-commit", purpose: "conversation_checkpoint", version: 1,
    validatePayload: value => value,
    async prepare() { return { prompt: "summarize" }; },
    async complete(context, result) {
      const record = await context.appendRecord!({
        recordId: `artifact-${context.attempt.id}`, agentSessionId: context.attempt.agentSessionId,
        agentConversationId: context.attempt.agentConversationId!, kind: "message", role: "assistant",
        logicalMessageId: `artifact-${context.attempt.id}`, content: "saved result", timestamp: new Date().toISOString(),
      });
      if (record) context.onRecordAppended?.(record);
      if (options.rollback) throw new Error("completion transaction failed");
      return {
        internalInferenceId: result.internalInferenceId, rootInternalInferenceId: context.attempt.rootId,
        internalSessionId: result.internalSessionId, purpose: context.attempt.purpose,
        completedAt: new Date().toISOString(), artifactId: record?.recordId,
      };
    },
    classifyError() { classifications++; return { kind: "terminal", code: "test-failure" }; },
  };
  const config = {
    persistence: { kind: "sqlite" as const, path: join(directory, "agent.sqlite") },
    adapters: { test: { command: ["unused"] } }, defaultAdapterId: "test",
    checkpointing: { enabled: false },
    ...(options.audit ? { auditLog: { directory: join(directory, "audit") } } : {}),
    conversationDefaults: { metering: { pricing: false }, logger: {
      ...noopLogger,
      warn(event: string, meta?: Record<string, unknown>) {
        warnings.push({ event, meta });
        if (options.throwingLogger) throw new Error("diagnostic sink failed");
      },
    } },
    internalInference: {
      strategies: [strategy], shutdownGraceMs: 0, retention: { retain: 10 },
      runtime: { async run(request: { internalInferenceId: string; adapterId: string }) {
        executions++;
        return { internalInferenceId: request.internalInferenceId, internalSessionId: "scripted-session",
          adapterId: request.adapterId, model: null, messages: [{ text: "saved result" }], usage: null };
      } },
    },
  };
  const agent = await Agent.open(config);
  const conversationId = createAgentConversationId();
  await agent.persistence.conversations.create({ agentSessionId: agent.id, agentConversationId: conversationId });
  const manager = agent.internalInferences! as unknown as {
    config: DefaultInternalInferenceManagerConfig;
    active: Map<string, unknown>;
    fenced: Set<string>;
    close(): Promise<void>;
  };
  return {
    agent, manager, config, conversationId, warnings,
    executions: () => executions, classifications: () => classifications,
    enqueue: () => agent.internalInferences!.enqueue({ purpose: "conversation_checkpoint", agentConversationId: conversationId,
      input: { strategyId: "post-commit", version: 1, payload: {} } }),
    async clean() { await agent.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await Bun.sleep(5);
  }
}

test("durable completion settles both handles while artifact publication is held", async () => {
  const rig = await setup();
  const gate = Promise.withResolvers<void>();
  const publish = rig.manager.config.onCommittedRecords!;
  const entered = Promise.withResolvers<void>();
  const beginMetering = rig.manager.config.beginMetering!;
  let settlements = 0;
  spyOn(rig.manager.config, "beginMetering").mockImplementation(async (...args) => {
    const metering = await beginMetering(...args);
    return metering ? { ...metering, settled() { settlements++; metering.settled(); } } : null;
  });
  spyOn(rig.manager.config, "onCommittedRecords").mockImplementation(async records => {
    entered.resolve();
    await gate.promise;
    await publish(records);
  });
  try {
    const run = await rig.enqueue();
    let coherentCompletion = false;
    rig.agent.internalInferences!.subscribe(event => {
      if (event.snapshot.status === "completed") coherentCompletion = run.snapshot.status === "completed";
    });
    await entered.promise;
    const completion = await run.result;
    expect(await run.activeAttempt.result).toEqual(completion);
    expect(coherentCompletion).toBe(true);
    expect(settlements).toBe(1);
    expect(run.snapshot.status).toBe("completed");
    expect(run.activeAttempt.snapshot.status).toBe("completed");
    const messages = (await rig.agent.persistence.messages.list(rig.conversationId)).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.recordId).toBe(completion.artifactId);
    expect(messages[0]?.deliveryStatus).toBeUndefined();
    expect((await rig.agent.persistence.internalInferences!.getChain(run.rootId))?.status).toBe("completed");
  } finally { gate.resolve(); await until(() => rig.manager.active.size === 0); await rig.clean(); }
}, 10_000);

for (const throwingLogger of [false, true]) test(`failed marker preserves completion and metering, diagnostic throws=${throwingLogger}`, async () => {
  const rig = await setup({ throwingLogger, audit: true });
  const fail = spyOn(rig.agent.persistence.internalInferences!, "fail");
  const audit = spyOn(rig.agent.audit!, "notifyPending");
  rig.agent.persistence.messages.markAssistantMessageSent = async () => {
    audit.mockClear();
    throw new Error("publication failed");
  };
  try {
    const run = await rig.enqueue();
    const completion = await run.result;
    await until(() => rig.manager.active.size === 0);
    expect((await run.activeAttempt.result).artifactId).toBe(completion.artifactId);
    expect(run.snapshot.status).toBe("completed");
    expect(fail).not.toHaveBeenCalled();
    expect(rig.classifications()).toBe(0);
    expect(rig.executions()).toBe(1);
    expect((await rig.agent.persistence.metering.list(rig.conversationId)).records).toHaveLength(1);
    expect((await rig.agent.persistence.internalInferences!.list({ rootId: run.rootId })).attempts).toHaveLength(1);
    expect(audit).toHaveBeenCalled();
    expect(rig.warnings).toContainEqual({ event: "internal_inference_post_commit_failed", meta: expect.objectContaining({
      internalInferenceId: run.rootId, stage: "publication", recordIds: [completion.artifactId],
      cause: expect.any(Error),
    }) });
    const agentId = rig.agent.id;
    await rig.agent.close();
    const reopened = await Agent.open({ ...rig.config, id: agentId });
    try {
      expect(await (await reopened.internalInferences!.getRun(run.rootId))!.result).toEqual(completion);
      expect((await reopened.persistence.messages.list(rig.conversationId)).messages).toHaveLength(1);
    } finally { await reopened.close(); }
  } finally { fail.mockRestore(); audit.mockRestore(); await rig.clean(); }
}, 10_000);

test("post-commit pruning failure is diagnostic and never classifies completed work as failed", async () => {
  const rig = await setup();
  const prune = spyOn(rig.agent.persistence.internalInferences!, "pruneTerminal").mockRejectedValue(new Error("prune failed"));
  const fail = spyOn(rig.agent.persistence.internalInferences!, "fail");
  try {
    const run = await rig.enqueue();
    await run.result;
    await until(() => rig.manager.active.size === 0);
    expect(run.snapshot.status).toBe("completed");
    expect(fail).not.toHaveBeenCalled();
    expect(rig.classifications()).toBe(0);
    expect(rig.warnings[0]?.meta).toMatchObject({ stage: "pruning", error: "prune failed" });
  } finally { prune.mockRestore(); fail.mockRestore(); await rig.clean(); }
}, 10_000);

test("shutdown after completion skips failure/retry and late pruning of a fenced observer", async () => {
  const rig = await setup();
  const gate = Promise.withResolvers<void>();
  spyOn(rig.manager.config, "onCommittedRecords").mockImplementation(() => gate.promise);
  const fail = spyOn(rig.agent.persistence.internalInferences!, "fail");
  const prune = spyOn(rig.agent.persistence.internalInferences!, "pruneTerminal");
  try {
    const run = await rig.enqueue();
    await run.result;
    await rig.agent.close();
    expect(rig.manager.fenced.has(run.rootId)).toBe(true);
    expect(fail).not.toHaveBeenCalled();
    gate.resolve();
    await until(() => rig.manager.active.size === 0);
    expect(prune).not.toHaveBeenCalled();
    expect(run.snapshot.status).toBe("completed");
    const reopened = await Agent.open({ ...rig.config, id: rig.agent.id });
    try {
      expect((await reopened.persistence.internalInferences!.getChain(run.rootId))?.status).toBe("completed");
      expect((await reopened.persistence.internalInferences!.list({ rootId: run.rootId })).attempts).toHaveLength(1);
    } finally { await reopened.close(); }
  } finally { gate.resolve(); fail.mockRestore(); prune.mockRestore(); await rig.clean(); }
}, 10_000);

test("a real completion rollback still rejects the handles and publishes no rolled-back artifact", async () => {
  const rig = await setup({ rollback: true });
  const publish = spyOn(rig.manager.config, "onCommittedRecords");
  try {
    const run = await rig.enqueue();
    await expect(run.result).rejects.toThrow("completion transaction failed");
    await until(() => rig.manager.active.size === 0);
    await expect(run.activeAttempt.result).rejects.toThrow("completion transaction failed");
    expect(run.snapshot.status).toBe("failed");
    expect((await rig.agent.persistence.messages.list(rig.conversationId)).messages).toHaveLength(0);
    expect(publish).not.toHaveBeenCalled();
    expect(rig.classifications()).toBe(1);
    expect((await rig.agent.persistence.metering.list(rig.conversationId)).records).toHaveLength(1);
  } finally { publish.mockRestore(); await rig.clean(); }
}, 10_000);


test("metering cleanup failure cannot prevent completed handles or artifact publication", async () => {
  const rig = await setup();
  const beginMetering = rig.manager.config.beginMetering!;
  let settlements = 0;
  spyOn(rig.manager.config, "beginMetering").mockImplementation(async (...args) => {
    const metering = await beginMetering(...args);
    return metering ? { ...metering, settled() {
      settlements++;
      metering.settled();
      throw new Error("metering cleanup failed");
    } } : null;
  });
  try {
    const run = await rig.enqueue();
    await run.result;
    await until(() => rig.manager.active.size === 0);
    expect(settlements).toBe(1);
    expect(run.snapshot.status).toBe("completed");
    expect((await rig.agent.persistence.messages.list(rig.conversationId)).messages[0]?.deliveryStatus).toBe("sent");
    expect(rig.warnings[0]?.meta).toMatchObject({ stage: "metering_cleanup", error: "metering cleanup failed" });
    expect(rig.classifications()).toBe(0);
  } finally { await rig.clean(); }
}, 10_000);
