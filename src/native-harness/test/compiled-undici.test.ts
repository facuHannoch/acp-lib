// The harness must work inside a `bun build --compile` binary, where package.json lookups fail
// and a bare "undici" import is Bun's stub. A compiled probe searches Exa through service egress.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

test("Exa search through service egress works in a compiled binary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "compiled-undici-")), certFile = join(dir, "cert"), keyFile = join(dir, "key");
  try {
    expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile,
      "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    const source = "https://example.com/source";
    const service = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: readFileSync(keyFile), cert: readFileSync(certFile) },
      fetch: (request) => request.headers.get("x-api-key") !== "fixture-only" ? new Response(null, { status: 401 })
        : Response.json({ results: [{ url: source, title: "Fixture", highlights: ["Fixture result"] }] }) });
    try {
      const binary = join(dir, "probe");
      const build = Bun.spawnSync(["bun", "build", "--compile", resolve(import.meta.dir, "fixtures/compiled-exa-probe.ts"), "--outfile", binary],
        { stdout: "pipe", stderr: "pipe" });
      expect(build.stderr.toString()).not.toContain("error");
      expect(build.exitCode).toBe(0);
      const run = Bun.spawn([binary, service.url.origin, certFile], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect(stderr).toBe("");
      const { realUndici, result } = JSON.parse(stdout);
      expect(realUndici).toBe(true);
      expect(result).toMatchObject({ ok: true });
      expect(result.content).toContain("Fixture result");
    } finally { await service.stop(true); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
