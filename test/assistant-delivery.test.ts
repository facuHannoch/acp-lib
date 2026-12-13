import { expect, test } from "bun:test";
import { nativeRig, hold, reply } from "./native/support.ts";

test("assistant callback acknowledgements survive streaming, finalization, and reopen", async () => {
  const rig = await nativeRig();
  try {
    rig.script([hold("delivery"), reply("Done.")]);
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const acknowledged = Promise.withResolvers<string>();
    let firstId: string | undefined;
    const unsubscribe = agent.events.subscribe(({ event }) => {
      const record = event.record;
      if (record.kind !== "message" || record.role !== "assistant" || firstId) return;
      expect(record.deliveryStatus).toBe("sent");
      firstId = record.logicalMessageId!;
      void conversation.acknowledgeAssistantMessage(firstId, "seen").then(result => {
        expect(result).toBe("updated"); acknowledged.resolve(firstId!);
      }, acknowledged.reject);
    });
    const pending = conversation.prompt("hello");
    const id = await acknowledged.promise;
    expect(await conversation.getAssistantMessageDeliveryStatus(id)).toEqual({ kind: "message", status: "seen" });
    rig.release("delivery");
    await pending;
    unsubscribe();
    expect(await conversation.acknowledgeAssistantMessage(id, "received")).toBe("unchanged");
    const messages = (await agent.persistence.messages.list(conversation.id)).messages;
    expect(messages.find(m => m.logicalMessageId === id)?.deliveryStatus).toBe("seen");
    const conversationId = conversation.id;
    await agent.close();
    const reopened = await rig.open();
    const restored = (await reopened.conversations.open(conversationId)).conversation;
    expect(await restored.getAssistantMessageDeliveryStatus(id)).toEqual({ kind: "message", status: "seen" });
    expect(await restored.getAssistantMessageDeliveryStatus("unknown")).toEqual({ kind: "missing" });
  } finally { rig.release("delivery"); await rig.clean(); }
}, 30_000);

test("standalone assistant publication is sent and supports consumer acknowledgement", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const record = await agent.conversations.appendAssistantMessage(conversation.id, { text: "notification" });
    expect(await conversation.getAssistantMessageDeliveryStatus(record.logicalMessageId!)).toEqual({ kind: "message", status: "sent" });
    expect(await conversation.acknowledgeAssistantMessage(record.logicalMessageId!, "received")).toBe("updated");
    expect(await conversation.getAssistantMessageDeliveryStatus(record.logicalMessageId!)).toEqual({ kind: "message", status: "received" });
  } finally { await rig.clean(); }
}, 30_000);

test("capture-excluded assistant output is explicitly not tracked", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open({ capture: { message: "none", media: "none" } });
    const conversation = await agent.conversations.create();
    const result = await conversation.prompt("hello");
    const id = `message:${result.operationId}:assistant:1`;
    expect(await conversation.getAssistantMessageDeliveryStatus(id)).toEqual({ kind: "not-tracked" });
    expect(await conversation.acknowledgeAssistantMessage(id, "seen")).toBe("not-tracked");
    expect((await agent.persistence.messages.list(conversation.id)).messages).toHaveLength(0);
  } finally { await rig.clean(); }
}, 30_000);

test("failed sent persistence suppresses committed publication and preserves provider success", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    let published = 0;
    agent.events.subscribe(({ event }) => { if (event.record.kind === "message" && event.record.role === "assistant") published++; });
    agent.persistence.messages.markAssistantMessageSent = async () => { throw new Error("sent write failed"); };
    const error = await conversation.prompt("hello").catch(error => error);
    expect(published).toBe(0);
    expect(error.name).toBe("MessagePersistenceError");
    expect(error.result?.status).toBe("completed");
    const assistant = (await agent.persistence.messages.list(conversation.id)).messages.find(message => message.role === "assistant");
    expect(assistant?.deliveryStatus).toBeUndefined();
    expect(await conversation.acknowledgeAssistantMessage(assistant!.logicalMessageId!, "seen")).toBe("not-yet-published");
  } finally { await rig.clean(); }
}, 30_000);

test("interruption between saved sent and emission retains sent without claiming received", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const bus = (agent as unknown as { eventBus: { publish(records: readonly import("../src/persistence/backend.ts").ConversationRecord[]): void } }).eventBus;
    const publish = bus.publish.bind(bus);
    bus.publish = records => {
      if (records.some(record => record.kind === "message" && record.role === "assistant")) throw new Error("publication interrupted");
      publish(records);
    };
    await expect(agent.conversations.appendAssistantMessage(conversation.id, { text: "saved before emission" })).rejects.toThrow("publication interrupted");
    bus.publish = publish;
    const assistant = (await agent.persistence.messages.list(conversation.id)).messages.find(message => message.role === "assistant")!;
    expect(assistant.deliveryStatus).toBe("sent");
    const id = conversation.id;
    await agent.close();
    const reopened = await rig.open();
    const restored = (await reopened.conversations.open(id)).conversation;
    expect(await restored.getAssistantMessageDeliveryStatus(assistant.logicalMessageId!)).toEqual({ kind: "message", status: "sent" });
    expect(await restored.acknowledgeAssistantMessage(assistant.logicalMessageId!, "received")).toBe("updated");
  } finally { await rig.clean(); }
}, 30_000);

test("a failed batch marker does not suppress independent successful publications", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const records = [];
    for (const id of ["one", "two", "three"]) records.push(await agent.persistence.records.append({
      recordId: id, agentSessionId: agent.id, agentConversationId: conversation.id,
      kind: "message", role: "assistant", logicalMessageId: id, content: id, timestamp: new Date().toISOString(),
    }));
    const mark = agent.persistence.messages.markAssistantMessageSent.bind(agent.persistence.messages);
    agent.persistence.messages.markAssistantMessageSent = async (id, logicalId) => { if (logicalId === "two") throw new Error("busy"); return mark(id, logicalId); };
    const emitted: string[] = [];
    agent.events.subscribe(({ event }) => { emitted.push(event.record.recordId); });
    await expect(agent.publishCommittedRecords(records)).rejects.toThrow("persist");
    expect(emitted).toEqual(["one", "three"]);
    expect(await conversation.getAssistantMessageDeliveryStatus("two")).toEqual({ kind: "message" });
  } finally { await rig.clean(); }
}, 30_000);

for (const outcome of ["recover", "exhaust", "permanent"] as const) {
  test(`sent-marker retry: ${outcome}, bounded attempts and ordered publication`, async () => {
    const rig = await nativeRig();
    try {
      const agent = await rig.open(), conversation = await agent.conversations.create();
      const records = [];
      for (const id of ["retry-A", "retry-B"]) records.push(await agent.persistence.records.append({
        recordId: id, agentSessionId: agent.id, agentConversationId: conversation.id, kind: "message", role: "assistant",
        logicalMessageId: id, content: id, timestamp: new Date().toISOString(),
      }));
      const mark = agent.persistence.messages.markAssistantMessageSent.bind(agent.persistence.messages);
      const attempts: string[] = [], emitted: string[] = [];
      let count = 0;
      agent.persistence.messages.markAssistantMessageSent = async (id, logicalId) => {
        attempts.push(logicalId);
        if (logicalId === "retry-A" && (++count === 1 || outcome !== "recover")) {
          throw Object.assign(new Error("injected storage error"), { code: outcome === "permanent" ? "SQLITE_READONLY" : "SQLITE_BUSY" });
        }
        return mark(id, logicalId);
      };
      agent.events.subscribe(({ event }) => emitted.push(event.record.recordId));
      const failure = await agent.publishCommittedRecords(records).then(() => undefined, error => error);
      if (outcome === "recover") {
        expect(failure).toBeUndefined();
        expect(emitted).toEqual(["retry-A", "retry-B"]);
      } else {
        expect(emitted).toEqual(["retry-B"]);
        expect(failure.persistenceError.recordId).toBe("retry-A");
        expect(failure.persistenceError.attempts).toBe(outcome === "exhaust" ? 2 : 1);
        expect(await conversation.getAssistantMessageDeliveryStatus("retry-A")).toEqual({ kind: "message" });
      }
      expect(attempts).toEqual(outcome === "permanent" ? ["retry-A", "retry-B"] : ["retry-A", "retry-A", "retry-B"]);
    } finally { await rig.clean(); }
  }, 30_000);
}

for (const action of ["shutdown", "delete"] as const) {
  test(`sent-marker retry handles ${action} during backoff`, async () => {
    const rig = await nativeRig();
    try {
      const agent = await rig.open(), conversation = await agent.conversations.create();
      const record = await agent.persistence.records.append({ recordId: "pending-publication", agentSessionId: agent.id,
        agentConversationId: conversation.id, kind: "message", role: "assistant", logicalMessageId: "pending-publication",
        content: "saved", timestamp: new Date().toISOString() });
      const failed = Promise.withResolvers<void>();
      let attempts = 0;
      agent.persistence.messages.markAssistantMessageSent = async () => {
        attempts++; failed.resolve(); throw Object.assign(new Error("busy"), { code: "SQLITE_LOCKED" });
      };
      const publication = agent.publishCommittedRecords([record]).catch(error => error);
      await failed.promise;
      if (action === "shutdown") await agent.close();
      else await agent.persistence.conversations.delete(conversation.id);
      const error = await publication;
      expect(attempts).toBe(1);
      expect(error.persistenceError.recordId).toBe(record.recordId);
      if (action === "shutdown") expect(error.persistenceError.cancelled).toBe(true);
    } finally { await rig.clean(); }
  }, 30_000);
}
