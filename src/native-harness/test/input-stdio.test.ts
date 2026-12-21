import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_INPUT_ENCODED_BYTES as maxBytes } from "../src/contracts/input-limits.ts";
import { spawnHarness } from "./helpers/stdio.ts";

test("stdio refuses escaped overflow and pages sixteen near-limit inputs without losing receipts", async () => {
  const home = mkdtempSync(join(tmpdir(), "input-stdio-")), script = join(home, "scenario.jsonl");
  const itemIds = Array.from({ length: 16 }, (_, i) => String(i));
  writeFileSync(script, [{ type: "scenario", version: 1, name: "frames" }, ...itemIds.map(() => ({ type: "model", content: "ok" }))].map(x => JSON.stringify(x)).join("\n") + "\n");
  const server = spawnHarness({ home }), { client } = server;
  const channel = "a", sessionId = "frames";
  try {
    await client.initialize();
    await client.createSession({ sessionId, participants: [], channels: {}, channelChanges: [{ channel, changeId: "a" }],
      config: { version: 1, system: "test", model: { protocol: "scripted", script, contextBudget: { contextWindowTokens: 200000 } },
        defaultPolicy: "open", policies: { open: { fallback: "allow", tools: {} } } } });
    const upload = await client.beginAttachment({ channel, filename: "data.txt", mediaType: "text/plain", bytes: 1, sha256: createHash("sha256").update("x").digest("hex") });
    await client.writeAttachment({ channel, uploadId: upload.uploadId, offset: 0, data: "eA==" });
    await client.finalizeAttachment({ channel, uploadId: upload.uploadId });
    const push = (id: string, text: string, mixed: boolean) => client.push({ channel, item: {
      id, kind: "user_message", sender: "human", content: [{ type: "text", text }, ...(mixed ? [{ type: "attachment" as const, id: upload.attachmentId }] : [])],
    } });
    const over = '"'.repeat(maxBytes / 2);
    const error = { code: "input_too_large", maxBytes, actualBytes: maxBytes + 2 };
    await expect(push("plain", over, false)).rejects.toMatchObject(error);
    await expect(push("mixed", over, true)).rejects.toMatchObject(error);
    await expect(client.notify({ channel, notice: { id: "notice", text: over, policyNames: [] } })).rejects.toMatchObject(error);
    expect((await client.reconcileChannel({ channel, itemIds: ["plain", "mixed", "notice"] })).items).toEqual([]);
    const taken: string[] = [];
    client.onChannelEvent(({ event }) => {
      if (event.type === "turn_started" || event.type === "turn_took") {
        for (const message of event.messages ?? []) expect(message).not.toHaveProperty("parts");
        taken.push(...event.items);
      }
    });
    const text = "é".repeat(maxBytes / 2 - 1);
    for (const id of itemIds) expect((await push(id, text, Number(id) % 2 === 0)).accepted).toBe(true);
    expect((await push("0", text, true)).duplicate).toBe(true);
    const deadline = Date.now() + 10000;
    while (taken.length < itemIds.length && Date.now() < deadline) await Bun.sleep(20);
    expect(taken).toEqual(itemIds);
    const tracked = await client.reconcileChannel({ channel, itemIds });
    expect(tracked.items).toHaveLength(16);
    expect(tracked.items.some(item => item.parts)).toBe(true);
    expect(tracked.items.some(item => item.omitted && !item.parts)).toBe(true);
    expect((await client.openSession({ sessionId })).sessionId).toBe(sessionId);
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.channelMessages(cursor ? { channel, cursor } : { channel });
      for (const entry of page.messages.slice().reverse()) if (entry.itemId) {
        expect("parts" in entry && entry.parts?.[0]).toEqual({ type: "text", text });
        if (Number(entry.itemId) % 2 === 0) expect(entry).toHaveProperty("parts.1.id", upload.attachmentId);
        found.push(entry.itemId);
      }
      cursor = page.next;
    } while (cursor);
    expect(found.reverse()).toEqual(itemIds);
  } finally { await server.close(); rmSync(home, { recursive: true, force: true }); }
}, 60000);
