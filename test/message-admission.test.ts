import { expect, test } from "bun:test";
import { resolve } from "node:path";
import type { AgentConversationOwnerLifecycle } from "../src/agent-conversation-owner.ts";
import { nativeRig, until } from "./native/support.ts";

for (const backend of ["native", "acp"] as const) {
  test(`${backend}: admission is ordered, cancellable, and durable before dispatch`, async () => {
    const rig = await nativeRig();
    try {
      const agent = await rig.open(backend === "acp" ? { adapters: { echo: { command: ["bun", resolve(import.meta.dir, "fixtures/echo-prompt-agent.ts")] } }, defaultAdapterId: "echo" } : {});
      const conversation = await agent.conversations.create();
      const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
      const admit = lifecycle.admitPrompt!.bind(lifecycle);
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const calls: string[] = [];
      lifecycle.admitPrompt = async input => {
        calls.push(input.text);
        if (input.text === "first") { entered.resolve(); await release.promise; }
        await admit(input);
      };
      const first = conversation.prompt({ text: "first", consumerMetadata: { hub_message: { messageId: "one" } } });
      const second = conversation.promptFrom({ participantId: "user:alice", text: "second", delivery: "queue" });
      await entered.promise;
      expect(second.withdraw()).toBe(true);
      expect(calls).toEqual(["first"]);
      release.resolve();
      await Promise.all([first, second]);
      const id = conversation.id;
      await agent.close();
      const reopened = await rig.open();
      const users = (await reopened.persistence.messages.list(id)).messages.filter(m => m.role === "user");
      expect(users.map(m => m.content)).toEqual(["first", "second"]);
      expect(users.map(m => m.inputMessageId)).toEqual([first.id, second.id]);
      expect(users[0]?.consumerMetadata).toEqual({ hub_message: { messageId: "one" } });
      expect(users[1]?.participantId).toBe("user:alice");
      expect(users.map(m => m.deliveryStatus)).toEqual(["seen", "withdrawn"]);
    } finally { await rig.clean(); }
  }, 30_000);
}

test("an admission failure prevents dispatch without poisoning later admissions", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    const admit = lifecycle.admitPrompt!.bind(lifecycle);
    lifecycle.admitPrompt = async input => { if (input.text === "bad") throw new Error("admission failed"); await admit(input); };
    await expect(conversation.prompt("bad")).rejects.toThrow("admission failed");
    expect((await conversation.prompt("good")).status).toBe("completed");
    expect((await agent.persistence.messages.list(conversation.id)).messages.filter(m => m.role === "user").map(m => m.content)).toEqual(["good"]);
  } finally { await rig.clean(); }
}, 30_000);

test("status persistence failure preserves the successful provider result", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    const write = lifecycle.recordMessageStatus!.bind(lifecycle);
    lifecycle.recordMessageStatus = async (id, status) => { if (status === "seen") throw new Error("status disk failure"); await write(id, status); };
    const error = await conversation.prompt("hello").catch(error => error);
    expect(error.name).toBe("MessagePersistenceError");
    expect(error.result.status).toBe("completed");
    expect(error.persistenceError.message).toBe("status disk failure");
  } finally { await rig.clean(); }
}, 30_000);

test("stop during admission retains withdrawn input and never pushes it", async () => {
  const rig = await nativeRig();
  const release = Promise.withResolvers<void>();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    const admit = lifecycle.admitPrompt!.bind(lifecycle), entered = Promise.withResolvers<void>();
    lifecycle.admitPrompt = async input => { entered.resolve(); await release.promise; await admit(input); };
    let pushed = 0;
    const push = agent.nativeHarness!.push.bind(agent.nativeHarness!);
    agent.nativeHarness!.push = async input => { pushed++; return push(input); };
    const handle = conversation.prompt("never dispatch");
    await entered.promise;
    const stopped = conversation.stop();
    release.resolve();
    await stopped;
    expect((await handle).status).toBe("cancelled");
    expect(pushed).toBe(0);
    expect((await agent.persistence.messages.list(conversation.id)).messages[0]?.deliveryStatus).toBe("withdrawn");
  } finally { release.resolve(); await rig.clean(); }
}, 30_000);

test("identity failure after admission preserves the failed message without provider dispatch", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open({ identity: { load: async () => ({}), update: async () => { throw new Error("identity failed"); } } });
    const conversation = await agent.conversations.create();
    await expect(conversation.prompt("kept")).rejects.toThrow("identity failed");
    expect((await agent.persistence.messages.list(conversation.id)).messages[0]).toMatchObject({ content: "kept", deliveryStatus: "failed" });
  } finally { await rig.clean(); }
}, 30_000);

test("a failed queued admission is never dispatched after its rejected handle settles", async () => {
  const rig = await nativeRig();
  const release = Promise.withResolvers<void>();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    const admit = lifecycle.admitPrompt!.bind(lifecycle);
    lifecycle.admitPrompt = async input => { if (input.text === "bad queued") throw new Error("refused"); await admit(input); };
    const entered = Promise.withResolvers<void>();
    const first = conversation.prompt({ text: "first", beforeDispatch: async () => { entered.resolve(); await release.promise; } });
    await entered.promise;
    await expect(conversation.prompt({ text: "bad queued", delivery: "queue" })).rejects.toThrow("refused");
    const pushed: string[] = [];
    const push = agent.nativeHarness!.push.bind(agent.nativeHarness!);
    agent.nativeHarness!.push = async input => { pushed.push(input.text); return push(input); };
    release.resolve();
    await first;
    await conversation.prompt({ text: "last", delivery: "queue" });
    expect(pushed).not.toContain("bad queued");
  } finally { release.resolve(); await rig.clean(); }
}, 30_000);

test("stopping an ACP combined run during its second admission settles every handle", async () => {
  const rig = await nativeRig();
  const firstGate = Promise.withResolvers<void>(), secondGate = Promise.withResolvers<void>();
  try {
    const agent = await rig.open({ adapters: { echo: { command: ["bun", resolve(import.meta.dir, "fixtures/echo-prompt-agent.ts")] } }, defaultAdapterId: "echo" });
    const conversation = await agent.conversations.create();
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    const admit = lifecycle.admitPrompt!.bind(lifecycle);
    lifecycle.admitPrompt = async input => { if (input.text === "B") await secondGate.promise; await admit(input); };
    const entered = Promise.withResolvers<void>();
    const first = conversation.prompt({ text: "first", beforeDispatch: async () => { entered.resolve(); await firstGate.promise; } });
    await entered.promise;
    const a = conversation.prompt({ text: "A", delivery: "steer" });
    const b = conversation.prompt({ text: "B", delivery: "steer" });
    firstGate.resolve();
    await first;
    const state = conversation as unknown as { acceptedMessages: Map<string, { dispatched: boolean }> };
    await until(() => state.acceptedMessages.get(a.id)?.dispatched === true);
    const stopped = conversation.stop();
    secondGate.resolve();
    expect((await a).status).toBe("cancelled");
    expect((await b).status).toBe("cancelled");
    await stopped;
    const users = (await agent.persistence.messages.list(conversation.id)).messages.filter(m => m.role === "user");
    expect(users.filter(m => m.inputMessageId === a.id || m.inputMessageId === b.id).map(m => m.deliveryStatus)).toEqual(["withdrawn", "withdrawn"]);
  } finally { firstGate.resolve(); secondGate.resolve(); await rig.clean(); }
}, 30_000);

test("a rejected native steer never reaches a running turn", async () => {
  const rig = await nativeRig();
  const { hold, reply } = await import("./native/support.ts");
  try {
    rig.script([hold("failed-steer"), reply("done")]);
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const entered = Promise.withResolvers<void>();
    const first = conversation.prompt("first", { onActivity: event => { if (event.kind === "tool") entered.resolve(); } });
    await entered.promise;
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    lifecycle.admitPrompt = async () => { throw new Error("steer admission failed"); };
    const pushed: string[] = [];
    const push = agent.nativeHarness!.push.bind(agent.nativeHarness!);
    agent.nativeHarness!.push = async input => { pushed.push(input.text); return push(input); };
    const steer = conversation.prompt({ text: "must not run", delivery: "steer" });
    await expect(steer).rejects.toThrow("steer admission failed");
    rig.release("failed-steer");
    await first;
    expect(pushed).not.toContain("must not run");
    const state = conversation as unknown as { acceptedMessages: Map<string, unknown>; backendTurns: { withdrawable(id: string): unknown } };
    expect(state.acceptedMessages.has(steer.id)).toBe(false);
    expect(state.backendTurns.withdrawable(steer.id)).toBeUndefined();
  } finally { rig.release("failed-steer"); await rig.clean(); }
}, 30_000);

test("late delivery evidence is persisted after input cache release", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const lifecycle = (conversation as unknown as { ownerLifecycle: AgentConversationOwnerLifecycle }).ownerLifecycle;
    await lifecycle.admitPrompt!({ operationId: "late-input", agentSessionId: agent.id, agentConversationId: conversation.id, text: "late evidence" });
    lifecycle.releaseInput!("late-input");
    await lifecycle.recordMessageStatus!("late-input", "seen");
    expect((await agent.persistence.messages.list(conversation.id)).messages.find(m => m.inputMessageId === "late-input")?.deliveryStatus).toBe("seen");
  } finally { await rig.clean(); }
}, 30_000);

test("a late seen receipt after handle settlement advances persisted status", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open(), conversation = await agent.conversations.create();
    const session = conversation as unknown as { observeMessageStatus(event: import("../src/agent-conversation-contracts.ts").AgentSessionEvent): void };
    const observe = session.observeMessageStatus.bind(session);
    let delaySeen = true;
    session.observeMessageStatus = event => { if (delaySeen && event.kind === "items_receipt" && event.milestone === "seen") return; observe(event); };
    const handle = conversation.prompt("late receipt");
    const result = await handle;
    expect((await agent.persistence.messages.list(conversation.id)).messages.find(m => m.inputMessageId === handle.id)?.deliveryStatus).toBe("delivered");
    delaySeen = false;
    observe({ kind: "items_receipt", turnId: result.operationId, itemIds: [handle.id], milestone: "seen" });
    await until(async () => (await agent.persistence.messages.list(conversation.id)).messages.find(m => m.inputMessageId === handle.id)?.deliveryStatus === "seen");
  } finally { await rig.clean(); }
}, 30_000);
