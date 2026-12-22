import type { ManagedConfig } from "../../contracts/config-permissions.ts";
import type { ExecutionPort, RunOutcome, RunRequest } from "../../contracts/execution.ts";

/** Inheritance keeps proxies and version managers working. Keep-list exceptions
 * never override a credential reference, including a disabled MCP binding. */
function childEnvironment(config: ManagedConfig | undefined, env: Record<string, string | undefined>) {
  const credentials = new Set<string>();
  const model = config?.model;
  if (model && "apiKeyEnv" in model && model.apiKeyEnv) credentials.add(model.apiKeyEnv);
  if (model?.protocol === "opencode-go") credentials.add(model.apiKeyEnv ?? "OPENCODE_API_KEY");
  if (config?.webSearch) credentials.add(config.webSearch.apiKeyEnv ?? "EXA_API_KEY");
  if (config?.webFetch?.backend === "exa") credentials.add(config.webFetch.apiKeyEnv ?? "EXA_API_KEY");
  for (const binding of Object.values(config?.mcpServers ?? {})) {
    const refs = binding.transport === "stdio" ? binding.env : binding.headers;
    for (const ref of Object.values(refs ?? {})) if ("env" in ref) credentials.add(ref.env);
  }
  const keep = new Set(config?.shell?.keepEnv);
  const child: Record<string, string> = Object.create(null);
  const entries = Object.entries(env);
  for (const [name, value] of entries) {
    if (/^GIT_CONFIG_(?:COUNT|(?:KEY|VALUE)_[0-9]+)$/.test(name)) continue;
    if (value === undefined || credentials.has(name)) continue;
    if (!keep.has(name) && /KEY|SECRET|TOKEN|PASSWORD/i.test(name)) continue;
    child[name] = value;
  }
  // Git rejects a count with missing pairs. Forward the whole group only
  // after checking that every member is present and may be inherited.
  const count = env.GIT_CONFIG_COUNT;
  if (count === undefined || !/^[0-9]+$/.test(count) || credentials.has("GIT_CONFIG_COUNT")) return child;
  const size = Number(count);
  if (size > (entries.length - 1) / 2) return child;

  const gitConfig: Record<string, string> = { GIT_CONFIG_COUNT: count };
  for (let index = 0; index < size; index++) {
    for (const name of [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`]) {
      const value = env[name];
      if (value === undefined || credentials.has(name)) return child;
      gitConfig[name] = value;
    }
  }
  return Object.assign(child, gitConfig);
}

const graceMs = 250;
function groupSignal(pid: number, signal: NodeJS.Signals | 0) {
  try { process.kill(-pid, signal); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function terminate(pid: number) {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!groupSignal(pid, signal)) return true;
    const until = performance.now() + graceMs;
    do {
      await Bun.sleep(10);
      if (!groupSignal(pid, 0)) return true;
    } while (performance.now() < until);
  }
  return false;
}

/** Avoid JS timer overflow for long explicit timeouts. */
function deadline(ms: number | undefined, fire: () => void) {
  if (ms === undefined) return () => {};
  const end = performance.now() + ms;
  let timer: ReturnType<typeof setTimeout>;
  function tick() {
    const left = end - performance.now();
    if (left <= 0) fire();
    else timer = setTimeout(tick, Math.min(2_147_483_647, Math.ceil(left)));
  }
  tick();
  return () => clearTimeout(timer);
}

// Detached groups survive a hard kill of the harness. A separate Bash
// watches a private pipe held only by this process. EOF without disarming
// means ownership was lost, even if no JS teardown could run.
function watchOwner(pid: number) {
  const watcher = Bun.spawn(["/bin/bash", "-c",
    'if ! IFS= read -r done; then kill -KILL -- "-$1"; fi', "watch-owner", String(pid)], {
    detached: true, stdin: "pipe", stdout: "ignore", stderr: "ignore", env: {},
  });
  return async () => {
    try { watcher.stdin.write("done\n"); await watcher.stdin.end(); }
    catch { /* An already closed pipe cannot hold up normal teardown. */ }
    await watcher.exited;
  };
}

/** Bash is the process group leader. Its exit and the two pipe EOFs are
 * independent: waiting for EOF first can hang on a surviving grandchild. */
export function bashRunner(config?: ManagedConfig, environment = process.env): Pick<ExecutionPort, "run"> {
  const env = childEnvironment(config, environment);
  const launch = (request: RunRequest) => Bun.spawn(["/bin/bash", "-c", request.command], {
    cwd: request.cwd, env, detached: true, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  return {
    async run(request) {
      if (request.signal.aborted) return { ok: false, code: "tool_interrupted", message: "Cancelled before launch." };
      let child: ReturnType<typeof launch>;
      try { child = launch(request); }
      catch (error) { return { ok: false, code: "launch_failed", message: `Could not start Bash: ${(error as Error).message}` }; }

      let disarm: ReturnType<typeof watchOwner>;
      try { disarm = watchOwner(child.pid); }
      catch {
        await terminate(child.pid);
        return { ok: true, settled: Promise.resolve({ status: "uncertain" }) };
      }
      const finished = Promise.withResolvers<RunOutcome>();
      const interrupted = () => finished.resolve({ status: "interrupted", termination: "uncertain" });
      request.signal.addEventListener("abort", interrupted, { once: true });
      const clear = deadline(request.timeoutMs, () => finished.resolve({ status: "timed_out", termination: "uncertain" }));
      child.exited.then(() => finished.resolve({ status: "exited", exitCode: child.exitCode,
        ...(child.signalCode ? { signal: String(child.signalCode) } : {}) }), () => finished.resolve({ status: "uncertain" }));

      const drain = new AbortController();
      const pipe = (name: "stdout" | "stderr") => child[name].pipeTo(new WritableStream<Uint8Array>({
        write(chunk) { return request.output(name, chunk); },
      }), { signal: drain.signal }).then(() => true, () => {
        finished.resolve({ status: "uncertain" });
        return false;
      });
      const pipes = Promise.all([pipe("stdout"), pipe("stderr")]);
      const settled = finished.promise.then(async (outcome): Promise<RunOutcome> => {
        clear();
        request.signal.removeEventListener("abort", interrupted);
        const gone = await terminate(child.pid);
        await disarm();
        // A deliberately detached process can keep the pipe open outside
        // the managed group. Bound that wait and never report a clean exit.
        const timeout = setTimeout(() => drain.abort(), graceMs);
        const drained = await pipes;
        clearTimeout(timeout);
        if (outcome.status === "interrupted" || outcome.status === "timed_out")
          return { ...outcome, termination: gone ? "confirmed" : "uncertain" };
        return gone && drained.every(Boolean) ? outcome : { status: "uncertain" };
      });
      return { ok: true, settled };
    },
  };
}
