import { expect, test } from "bun:test";
import { resolve } from "node:path";
import type { AgentConversationOwnerLifecycle } from "../src/agent-conversation-owner.ts";
import { nativeRig } from "./native/support.ts";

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
