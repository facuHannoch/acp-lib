// A failed tool call's stored record keeps the tool's own reason, not just "status failed".
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Agent, type ConversationRecord } from "../src/index.ts";

const REPLAY_AGENT = resolve(import.meta.dir, "fixtures/replay-agent.ts");
const agents: Agent[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.allSettled(agents.splice(0).map((agent) => agent.close()));
  await Promise.allSettled(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const failed = (toolCallId: string, extra: Record<string, unknown>) => [
  { sessionUpdate: "tool_call", toolCallId, title: toolCallId, kind: "fetch", status: "pending" },
  { sessionUpdate: "tool_call_update", toolCallId, status: "failed", ...extra },
];

test("a failed tool call stores its code and message, its text, or the old fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "acp-tool-failure-"));
  directories.push(directory);
  const file = join(directory, "sessions.json");
  const long = "x".repeat(2000);
  await writeFile(file, JSON.stringify({ "ses-1": [
    { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "search" } },
    ...failed("web", { rawOutput: JSON.stringify({ ok: false, code: "provider_error", message: "Web provider request failed: TypeError" }) }),
    ...failed("object", { rawOutput: { ok: false, code: "hub_tool_error", message: "share failed" } }),
    ...failed("text", { rawOutput: "hub_tool_error: undefined is not an object" }),
    ...failed("content", { content: [{ type: "content", content: { type: "text", text: "permission denied" } }] }),
    ...failed("long", { rawOutput: long }),
    ...failed("bare", {}),
  ] }));
  process.env.REPLAY_AGENT_FILE = file;
  for (const name of ["REPLAY_AGENT_NO_LOAD", "REPLAY_AGENT_FAIL_RECAP", "REPLAY_AGENT_NO_LIST", "REPLAY_AGENT_PAGE_SIZE"]) delete process.env[name];
  const agent = await Agent.open({
    persistence: { kind: "sqlite", path: join(directory, "agent.sqlite") },
    adapters: { replay: { command: ["bun", REPLAY_AGENT] } },
    defaultAdapterId: "replay",
    conversationDefaults: { metering: { pricing: false } },
    // The default `metadata` capture stores no tool error at all; the text is kept from `content` up.
    capture: { tool_call: "content" },
  });
  agents.push(agent);
  const conversation = await agent.conversations.create({ adopt: { providerSessionId: "ses-1", importHistory: true } });
  const list = (await agent.persistence.records.list(conversation.id, { limit: 1000 })).records;
  const errors = Object.fromEntries(list
    .filter((record): record is Extract<ConversationRecord, { kind: "tool_call" }> => record.kind === "tool_call" && record.state === "failed")
    .map((record) => [record.toolCallId, record.error]));
  expect(errors).toEqual({
    web: "provider_error: Web provider request failed: TypeError",
    object: "hub_tool_error: share failed",
    text: "hub_tool_error: undefined is not an object",
    content: "permission denied",
    long: `${"x".repeat(512)}…`,
    bare: "tool call ended with status failed",
  });
});
