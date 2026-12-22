// Compiled with `bun build --compile` by compiled-undici.test.ts: Exa search through service egress.
import { readFileSync } from "node:fs";
import * as undici from "undici/index.js";
import { runExa } from "../../src/capabilities/tools/web/exa.ts";
import { exaServiceTransport } from "../../src/capabilities/tools/web/exa-transport.ts";

const [origin, caFile] = process.argv.slice(2);
// Bun's stub for a bare "undici" import has a Client whose request does nothing.
const realUndici = !/request\(\)\s*\{\s*\}/.test(String(undici.Client)) && typeof undici.buildConnector === "function";
const result = await runExa({ operation: "web_search", args: { query: "fixture" }, key: "fixture-only",
  transport: exaServiceTransport({ mode: "direct" }, origin!, readFileSync(caFile!, "utf8")), deadlineMs: 10_000 });
console.log(JSON.stringify({ realUndici, result }));
