import type { ManagedConfig, ToolDecision } from "../../contracts/config-permissions.ts";

export class PolicyError extends Error {
  readonly code = "invalid_policy";
  constructor(readonly policy: string) { super(`Unknown policy: ${policy}`); }
}
export function resolvePolicy(config: ManagedConfig, explicit?: string | null, channel?: string | null): string {
  const selected = explicit ?? channel ?? config.defaultPolicy;
  if (!Object.hasOwn(config.policies, selected)) throw new PolicyError(selected);
  return selected;
}
/** A taken input contributes all its policy names; no pending input is passed. */
export function toolDecision(config: ManagedConfig, references: readonly string[], tool: string, outsideWorkspace = false): ToolDecision {
  // Both scoped operations require ownership by the calling channel (0047).
  if (tool === "read_tool_result" || tool === "shell_job") return "allow";
  if (tool.startsWith("mcp__")) {
    return references.length > 0 && references.every(name => name !== "__legacy_allow" &&
      Object.hasOwn(config.policies, name) && config.policies[name]?.mcp === "allow") ? "allow" : "deny";
  }
  if (!references.length) throw new Error("Cannot authorize a turn without taken-input policies");
  const pathCheck = outsideWorkspace && ["edit", "copy_attachment", "share_attachment"].includes(tool);
  const askByDefault = tool === "shell" || tool === "edit";
  let result: ToolDecision = "allow";
  for (const reference of new Set(references)) {
    if (!Object.hasOwn(config.policies, reference)) throw new PolicyError(reference);
    const policy = config.policies[reference]!;
    // Legacy fallback allow must not enable unattended command execution.
    const next = Object.hasOwn(policy.tools, tool) ? policy.tools[tool]! : askByDefault ? "ask" : policy.fallback;
    const outside = pathCheck ? policy.outsideWorkspace ?? "ask" : "allow";
    if (next === "deny" || outside === "deny") return "deny";
    if (next === "ask" || outside === "ask") result = "ask";
  }
  return result;
}
/** Stable comparison independent of insertion order. */
export function policyFingerprint(config: ManagedConfig, references: readonly string[]): string {
  return JSON.stringify([...new Set(references)].sort().map(name => {
    if (!Object.hasOwn(config.policies, name)) throw new PolicyError(name);
    const policy = config.policies[name]!;
    return [name, policy.fallback, Object.keys(policy.tools).sort().map(tool => [tool, policy.tools[tool]]),
      ...(policy.mcp === undefined ? [] : [["mcp-v1", policy.mcp]]),
      ...(policy.outsideWorkspace === undefined ? [] : [["outsideWorkspace-v1", policy.outsideWorkspace]])];
  }));
}
