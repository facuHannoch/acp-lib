import type { ResourceLifecycle } from "../contracts/execution.ts";

/** Fan out before awaiting any cleanup so each owner fences synchronously. */
export function sessionResources(...owners: (ResourceLifecycle | undefined)[]) {
  const list = owners.filter((owner): owner is ResourceLifecycle => !!owner);
  if (!list.length) return;
  let stopping: Promise<void> | undefined;
  const resources: ResourceLifecycle = {
    async suspend(channel) {
      const results = await Promise.all(list.map(owner => owner.suspend(channel)));
      return results.every(state => state === "confirmed") ? "confirmed" : "pending";
    },
    resume(channel) { for (const owner of list) owner.resume(channel); },
    async deleteChannel(channel) { await Promise.all(list.map(owner => owner.deleteChannel(channel))); },
    stop(reason) { return stopping ??= Promise.all(list.map(owner => owner.stop(reason))).then(() => {}); },
  };
  return resources;
}
