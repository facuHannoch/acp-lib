import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalRequest, ProtocolConfig } from "../../src/native-harness/src/client.ts";
import { nativeRig } from "./support.ts";

type Body = {
  tools: { function: { name: string; description: string } }[];
  messages: { role: string; content: string }[];
};

/** Script the provider at the HTTP boundary so we can read the real result
 * ID and inspect the actual tool descriptions without a host tool executor. */
test("check ./agents-even through native stdio, approve an outside edit and page long output", async () => {
  const rig = await nativeRig();
  const cwd = join(rig.directory, "work");
  mkdirSync(join(cwd, "agents-even"), { recursive: true });
  writeFileSync(join(cwd, "agents-even", "proof.txt"), "inside\n");
  const target = join(rig.directory, "outside.txt");
  writeFileSync(target, "before\n");
  const list = "ls ./agents-even";
  const command = "printf 'start\\n'; printf '%025000d' 0; printf '\\nunique-marker\\nend'";
  const requests: Body[] = [];
  const results: Record<string, any>[] = [];
  const approvals: ApprovalRequest[] = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as Body;
    requests.push(body);
    const last = body.messages.at(-1)!;
    if (last.role === "tool") results.push(JSON.parse(last.content));
    const calls = [
      ["shell", { command: list }],
      ["edit", { path: "../outside.txt", edits: [{ old: "before", new: "after" }] }],
      ["shell", { command }],
      ["read_tool_result", { result_id: results[2]?.result_id, offset: 0, length: 12000 }],
      ["read_tool_result", { result_id: results[2]?.result_id, pattern: "unique-marker" }],
    ] as const;
    const step = calls[requests.length - 1];
    const choice = step ? { delta: { tool_calls: [{ index: 0, id: "step-" + requests.length, type: "function",
      function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }, finish_reason: "tool_calls" }
      : { delta: { content: "done" }, finish_reason: "stop" };
    return new Response("data: " + JSON.stringify({ choices: [choice] }) + "\n\ndata: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  try {
    rig.harness.config = {
      version: 1, system: "Shell acceptance", defaultPolicy: "review",
      policies: { review: { fallback: "deny", tools: { edit: "allow", read_tool_result: "deny" } } },
      model: { protocol: "openai-compatible", providerId: "fixture", baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        model: "fixture", contextBudget: { contextWindowTokens: 128000 } },
    } satisfies ProtocolConfig;
    const agent = await rig.open({ conversationDefaults: { cwd, metering: { pricing: false } } });
    const conversation = await agent.conversations.create({ answersPermissions: true });
    const response = await conversation.prompt("check ./agents-even", {
      onPermissionRequest(request) {
        approvals.push(request.raw as ApprovalRequest);
        return { outcome: "selected", optionId: "allow_once" };
      },
    });
    expect(response.text).toBe("done");
    expect(requests).toHaveLength(6);
    const tools = requests[0]!.tools.map(tool => tool.function);
    expect(tools.find(tool => tool.name === "shell")?.description).toContain(cwd);
    expect(tools.find(tool => tool.name === "edit")?.description).toContain(cwd);
    expect(tools.map(tool => tool.name)).toContain("shell_job");
    expect(approvals).toHaveLength(3);
    expect(approvals[0]).toMatchObject({ tool: "shell", command: list, cwd, background: false, timeoutMs: 120000 });
    expect(results[0]).toMatchObject({ exit_code: 0, stdout: "proof.txt\n" });
    expect(approvals[1]).toMatchObject({ tool: "edit", outsideWorkspace: true, diff: expect.stringContaining("+after") });
    expect(results[1]).toMatchObject({ outsideWorkspace: true, diff: approvals[1]!.diff });
    expect(readFileSync(target, "utf8")).toBe("after\n");
    expect(approvals[2]).toMatchObject({ tool: "shell", command, cwd });
    expect(results[2]!.stdout_omitted_bytes).toBeGreaterThan(0);
    expect(results[2]!.stdout).toStartWith("start\n");
    expect(results[2]!.stdout).toEndWith("end");
    expect(results[3]).toMatchObject({ text: "start\n" + "0".repeat(11994), next_offset: 12000 });
    expect(results[4]!.matches).toEqual([{ line: 3, text: "unique-marker" }]);
  } finally { provider.stop(true); await rig.clean(); }
}, 30000);
