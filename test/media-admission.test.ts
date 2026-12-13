import { expect, spyOn, test } from "bun:test";
import { resolve, join } from "node:path";
import { writeFile } from "node:fs/promises";
import type { MediaStore, StoredMedia } from "../src/media/store.ts";
import { nativeRig } from "./native/support.ts";

const fixture = resolve(import.meta.dir, "fixtures/media-agent.ts");

for (const capture of ["content", "none"] as const) {
  test(`deferred ACP accepts the first media prompt with capture ${capture}`, async () => {
    const rig = await nativeRig();
    try {
      const entries = new Map<string, StoredMedia & { data: Uint8Array }>();
      const store: MediaStore = {
        async put(data, info) { const ref = crypto.randomUUID(); entries.set(ref, { ref, info, data: new Uint8Array(data) }); return ref; },
        async get(ref) { return entries.get(ref) ?? null; },
        async delete(ref) { entries.delete(ref); },
        async list(owner) { return [...entries.values()].filter(entry => entry.info.owner === owner); },
      };
      const agent = await rig.open({ media: { store }, adapters: { media: { command: ["bun", fixture] } }, defaultAdapterId: "media",
        conversationDefaults: { providerStart: "on_first_use", metering: { pricing: false } },
        capture: { message: capture, media: capture } });
      const conversation = await agent.conversations.create();
      expect(conversation.conversationCapabilities.backend).toBeNull();
      const put = spyOn(store, "put");
      const result = await conversation.prompt({ parts: [
        { kind: "image", data: new Uint8Array([1, 2]), mimeType: "image/png" },
        { kind: "audio", data: new Uint8Array([3]), mimeType: "audio/wav" },
        { kind: "file", data: new TextEncoder().encode("hello"), mimeType: "text/plain" },
      ] });
      expect(JSON.parse(result.text).blocks.map((block: { type: string }) => block.type)).toEqual(["image", "audio", "resource"]);
      expect(put).toHaveBeenCalledTimes(capture === "content" ? 3 : 0);
      expect((await agent.persistence.messages.list(conversation.id)).messages.filter(m => m.role === "user")).toHaveLength(capture === "content" ? 1 : 0);
    } finally { await rig.clean(); }
  }, 30_000);
}

test("unsupported deferred ACP copies retain failed admission history without provider prompt dispatch", async () => {
  const rig = await nativeRig();
  try {
    const agent = await rig.open({ adapters: { media: { command: ["bun", fixture, "no-media"] } }, defaultAdapterId: "media",
      conversationDefaults: { providerStart: "on_first_use", metering: { pricing: false } } });
    const conversation = await agent.conversations.create();
    const prepare = spyOn(conversation.connection, "prepareTurn");
    const handle = conversation.prompt({ parts: [{ kind: "image", data: new Uint8Array([1]), mimeType: "image/png" }] });
    await expect(handle).rejects.toThrow("does not support image copies");
    expect(prepare).not.toHaveBeenCalled();
    expect((await agent.persistence.messages.list(conversation.id)).messages[0]).toMatchObject({ inputMessageId: handle.id, deliveryStatus: "failed" });
  } finally { await rig.clean(); }
}, 30_000);

test("automatic paths use eventual capabilities and keep admission bytes stable", async () => {
  for (const supported of [true, false]) {
    const rig = await nativeRig();
    try {
      const file = join(rig.directory, "image.png");
      await writeFile(file, new Uint8Array([1, 2]));
      const agent = await rig.open({ adapters: { media: { command: ["bun", fixture, ...(supported ? [] : ["no-media"])] } }, defaultAdapterId: "media",
        conversationDefaults: { providerStart: "on_first_use", metering: { pricing: false } } });
      const conversation = await agent.conversations.create();
      const result = await conversation.prompt({ parts: [{ kind: "image", path: file, mimeType: "image/png" }],
        beforeDispatch: async () => { await writeFile(file, new Uint8Array([9])); } });
      const [block] = JSON.parse(result.text).blocks;
      if (supported) expect(block).toMatchObject({ type: "image", data: "AQI=" });
      else expect(block).toMatchObject({ type: "resource_link", uri: `file://${file}` });
      const user = (await agent.persistence.messages.list(conversation.id)).messages.find(m => m.role === "user")!;
      // Canonical input captures the source independently of the provider representation.
      expect(user.content).toMatchObject([{ type: "media", mode: "copy", size: 2 }]);
    } finally { await rig.clean(); }
  }
}, 30_000);

test("queued media is adapted to the switched provider rather than the admitting provider", async () => {
  for (const targetSupportsMedia of [true, false]) {
    const rig = await nativeRig();
    try {
      const agent = await rig.open({ adapters: {
        source: { command: ["bun", fixture, ...(targetSupportsMedia ? ["no-media"] : [])] },
        target: { command: ["bun", fixture, ...(targetSupportsMedia ? [] : ["no-media"])] },
      }, defaultAdapterId: "source" });
      const conversation = await agent.conversations.create();
      await conversation.prompt("establish source");
      const switched = conversation.switch("target", { continuation: { kind: "none" } });
      const handle = conversation.prompt({ parts: [{ kind: "image", data: new Uint8Array([1, 2]), mimeType: "image/png" }], delivery: "queue" });
      const outcome = handle.then(result => result, error => error);
      await switched;
      const result = await outcome;
      if (targetSupportsMedia) expect(JSON.parse(result.text).blocks[0]).toMatchObject({ type: "image", data: "AQI=" });
      else expect(result.message).toContain("does not support image copies");
      expect(conversation.adapterId).toBe("target");
    } finally { await rig.clean(); }
  }
}, 30_000);
