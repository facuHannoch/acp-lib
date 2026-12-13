import { expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { nativeRig, hold, reply } from "./native/support.ts";
import type { AgentConversationOwnerLifecycle } from "../src/agent-conversation-owner.ts";
import type { NewConversationRecord } from "../src/persistence/backend.ts";

for (const backend of ["native", "acp"] as const) for (const failure of ["first", "all"] as const) {
  test(`${backend}: ${failure} marker failure preserves final content and attachment, then next turn works`, async () => {
    const rig = await nativeRig();
    try {
      rig.script([hold("content"), reply("Done."), reply("Next.")]);
      const agent = await rig.open(backend === "acp" ? { adapters: { fixture: { command: ["bun", resolve(import.meta.dir, "fixtures/presentation-agent.ts")] } }, defaultAdapterId: "fixture" } : {});
      const conversation = await agent.conversations.create();
      const mark = agent.persistence.messages.markAssistantMessageSent.bind(agent.persistence.messages);
      let calls = 0;
      agent.persistence.messages.markAssistantMessageSent = async (...args) => { if (++calls === 1 || failure === "all") throw new Error("publication unavailable"); return mark(...args); };
      const error = await conversation.prompt("show order", { onActivity: event => { if (event.kind === "tool") rig.release("content"); } }).catch(error => error);
      expect(error.name).toBe("MessagePersistenceError");
      expect(error.result.status).toBe("completed");
      const messages = (await agent.persistence.messages.list(conversation.id)).messages.filter(m => m.role === "assistant");
      expect(messages.map(m => m.content)).toEqual(error.result.messages.map((m: { text: string }) => m.text));
      expect(messages).toHaveLength(2);
      expect(messages.every(m => m.status === "completed")).toBe(true);
      expect(calls).toBeGreaterThan(1);
      expect((await agent.persistence.metering.list(conversation.id)).records).toHaveLength(1);
      expect((conversation as unknown as { providerAttachment: { kind: string } }).providerAttachment.kind).toBe("recorded");
      const sessionCount = (await agent.persistence.providerSessions.list(conversation.id)).length;
      expect(sessionCount).toBe(1);
      agent.persistence.messages.markAssistantMessageSent = mark;
      expect((await conversation.prompt("next")).status).toBe("completed");
      expect((await agent.persistence.providerSessions.list(conversation.id)).length).toBe(sessionCount);
      expect((conversation as unknown as { turnPublicationOutcomes: Map<string, unknown> }).turnPublicationOutcomes.size).toBe(0);
    } finally { rig.release("content"); await rig.clean(); }
  }, 30_000);
}

test("execution and publication errors are both preserved while failed response content is saved", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open({ adapters: { fixture: { command: ["bun", resolve(import.meta.dir, "fixtures/presentation-agent.ts"), "fails"] } }, defaultAdapterId: "fixture" });
    const conversation = await agent.conversations.create();
    agent.persistence.messages.markAssistantMessageSent = async () => { throw new Error("publication unavailable"); };
    const error = await conversation.prompt("show order").catch(error => error);
    expect(error.name).toBe("MessagePersistenceError");
    expect(String(error.executionError)).toContain("model overloaded");
    const messages = (await agent.persistence.messages.list(conversation.id)).messages.filter(m => m.role === "assistant");
    expect(messages.map(m => m.content)).toEqual(["A before tool", "B after tool"]);
    expect(messages.map(m => m.status)).toEqual(["completed", "failed"]);
  } finally { await rig.clean(); }
}, 30_000);

test("a true owned content-write failure retains fail-stop handling", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const owner = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    const record = owner.record!.bind(owner);
    owner.record = async (input, parts) => { if (input.kind === "message" && input.role === "assistant") throw new Error("content transaction failed"); return record(input, parts); };
    const finalize = spyOn(owner, "afterPrompt");
    const error = await conversation.prompt("hello").catch(error => error);
    expect(String(error)).toContain("content transaction failed");
    expect(finalize).not.toHaveBeenCalled();
    expect((conversation as unknown as { managedPersistenceHealthy: boolean }).managedPersistenceHealthy).toBe(false);
  } finally { await rig.clean(); }
}, 30_000);

test("publication and final identity-hook errors retain both causes and the committed attachment", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open({ identity: {
      async load() { return {}; },
      async update(input) {
        if (input.records.some(record => record.kind === "message" && record.role === "assistant" && record.status === "completed")) {
          throw new Error("final identity hook failed");
        }
      },
    } });
    const conversation = await agent.conversations.create();
    agent.persistence.messages.markAssistantMessageSent = async () => { throw new Error("publication unavailable"); };
    const error = await conversation.prompt("hello").catch(error => error);
    expect(error.name).toBe("MessagePersistenceError");
    expect(String(error.executionError)).toContain("final identity hook failed");
    expect(error.result.status).toBe("completed");
    expect((conversation as unknown as { providerAttachment: { kind: string } }).providerAttachment.kind).toBe("recorded");
    expect((await agent.persistence.messages.list(conversation.id)).messages.filter(m => m.role === "assistant").every(m => m.status === "completed")).toBe(true);
    expect((await agent.persistence.metering.list(conversation.id)).records).toHaveLength(1);
  } finally { await rig.clean(); }
}, 30_000);

test("direct owned writes report publication failure without poisoning subsequent writes", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const owner = conversation as unknown as { recordOwned(record: NewConversationRecord): Promise<void> };
    const mark = agent.persistence.messages.markAssistantMessageSent.bind(agent.persistence.messages);
    agent.persistence.messages.markAssistantMessageSent = async () => { throw new Error("publication unavailable"); };
    const record = (id: string): NewConversationRecord => ({
      recordId: id, agentSessionId: agent.id, agentConversationId: conversation.id,
      operationId: "import-operation", kind: "message", role: "assistant",
      logicalMessageId: id, content: id, timestamp: new Date().toISOString(),
    });
    const error = await owner.recordOwned(record("direct-first")).catch(error => error);
    expect(error.name).toBe("MessagePersistenceError");
    agent.persistence.messages.markAssistantMessageSent = mark;
    await owner.recordOwned(record("direct-second"));
    const messages = (await agent.persistence.messages.list(conversation.id)).messages;
    expect(messages.map(m => m.content)).toEqual(["direct-first", "direct-second"]);
    expect(messages[1]?.deliveryStatus).toBe("sent");
  } finally { await rig.clean(); }
}, 30_000);
