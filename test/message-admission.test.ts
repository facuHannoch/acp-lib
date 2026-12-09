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
  } finally { firstGate.resolve(); secondGate.resolve(); await rig.clean(); }
}, 30_000);
