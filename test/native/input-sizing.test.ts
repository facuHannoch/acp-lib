import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NativeHarnessHost, NativeInputTooLargeError } from "../../src/index.ts";
import type { HarnessClient, ProtocolConfig } from "../../src/native-harness/src/client.ts";
import { launchNativeConnection } from "../../src/native/connection.ts";
import { noopLogger } from "../../src/logger.ts";
import { recoverChannel } from "../../src/native/recovery.ts";
import { nativeRig, reply, until } from "./support.ts";
import hub from "./fixtures/hub-context-tools.json";

const profile = (directory: string, contextWindowTokens = 128000): ProtocolConfig => ({
  version: 1, system: "Native input sizing", defaultPolicy: "open", policies: { open: { fallback: "allow", tools: {} } },
  model: { protocol: "scripted", script: join(directory, "script.jsonl"), contextBudget: { contextWindowTokens } },
});
const maxBytes = 256 * 1024;

test("a 200 KiB log and the full Hub catalog reach one scripted request after a typed refusal", async () => {
  const rig = await nativeRig();
  try {
    const capture = join(rig.directory, "requests.jsonl");
    rig.env.HARNESS_TEST_REQUESTS = capture;
    rig.harness.config = profile(rig.directory);
    rig.harness.functions = { tools: Object.fromEntries(hub.tools.map(({ name, description, inputSchema }) =>
      [name, { description, parameters: inputSchema, handler: () => "unused" }])) };
    const agent = await rig.open(), channel = await agent.conversations.create();
    const failure = await channel.prompt('"'.repeat(maxBytes / 2)).catch(error => error);
    expect(failure.cause ?? failure).toBeInstanceOf(NativeInputTooLargeError);
    expect(failure.cause ?? failure).toMatchObject({ code: "input_too_large", actualBytes: maxBytes + 2, maxBytes });
    expect(failure.message).toContain("262146");
    expect(failure.message).toContain("262144");
    const log = "INFO simulated log entry\n".repeat(9000).slice(0, 200 * 1024);
    expect((await channel.prompt(log)).text).toBe("reply 1");
    const lines = readFileSync(capture, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const request = JSON.parse(lines[0]!);
    expect(request.channel).toBe(channel.id);
    expect(request.messages.at(-1).content.endsWith(log)).toBe(true);
    for (const { name } of hub.tools) expect(request.tools).toContain(name);
    expect((await agent.nativeHarness!.modelCalls()).calls).toHaveLength(1);
  } finally { await rig.clean(); }
}, 30000);

test("native stdio recovers mixed content omitted from reconciliation across reopen", async () => {
  const rig = await nativeRig(), channel = "frames";
  const itemIds = Array.from({ length: 16 }, (_, i) => "input-" + i);
  rig.script(itemIds.map(() => reply("ok")));
  const options = { home: rig.home, sessionId: "size", config: profile(rig.directory, 200000) };
  let client!: HarnessClient;
  const host = new NativeHarnessHost({ ...options, connect: async () => {
    const connection = await launchNativeConnection(options, noopLogger);
    client = connection.client;
    return connection;
  } });
  try {
    await host.changeChannel(channel, { displayName: "Frames" });
    await host.start();
    const upload = await client.beginAttachment({ channel, filename: "log.txt", mediaType: "text/plain", bytes: 1,
      sha256: createHash("sha256").update("x").digest("hex") });
    await client.writeAttachment({ channel, uploadId: upload.uploadId, offset: 0, data: "eA==" });
    await client.finalizeAttachment({ channel, uploadId: upload.uploadId });
    const taken: string[] = [], events: object[] = [];
    client.onChannelEvent(({ event }) => {
      if (event.type === "turn_started" || event.type === "turn_took") { taken.push(...event.items); events.push(event); }
    });
    const text = "é".repeat(maxBytes / 2 - 1);
    for (const [index, id] of itemIds.entries()) {
      if (index % 2) await host.push({ id, channel, sender: "user", text });
      else await client.push({ channel, item: { id, kind: "user_message", sender: "user", content: [
        { type: "text", text }, { type: "attachment", id: upload.attachmentId },
      ] } });
    }
    await until(() => taken.length === itemIds.length, "all taken");
    expect(taken).toEqual(itemIds);
    expect(JSON.stringify(events)).not.toContain('"parts"');
    const raw = await client.reconcileChannel({ channel, itemIds });
    const missing = raw.items.filter(item => item.omitted);
    expect(missing.length).toBeGreaterThan(0);
    const hydrated = await host.reconcileChannel({ channel, itemIds });
    expect(hydrated.items.some(item => item.omitted)).toBe(false);
    for (const item of missing) {
      const parts = hydrated.items.find(value => value.id === item.id)?.parts;
      expect(parts?.[0]).toEqual({ type: "text", text });
      expect(parts?.[1]).toMatchObject({ type: "attachment", id: upload.attachmentId });
    }
    await host.stop();
    await host.start();
    const loaded = await recoverChannel(client, channel, itemIds, []);
    expect(loaded.items).toHaveLength(itemIds.length);
    expect(loaded.items.filter(item => item.parts?.[0]?.type === "text" && item.parts[0].text === text)).toHaveLength(8);
    let cursor: string | undefined;
    const ids: string[] = [];
    do {
      const page = await host.conversationMessages(cursor ? { channel, cursor } : { channel });
      for (const message of page.messages.slice().reverse()) if (message.itemId) {
        expect("parts" in message && message.parts?.[0]).toEqual({ type: "text", text });
        ids.push(message.itemId);
      }
      cursor = page.next;
    } while (cursor);
    expect(ids.reverse()).toEqual(itemIds);
  } finally { await host.stop(); await rig.clean(); }
}, 60000);
