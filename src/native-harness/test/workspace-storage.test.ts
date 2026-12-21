import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StorageResult } from "../src/contracts/storage.ts";
import { createMemoryStorageAdapter } from "../src/state/storage/memory.ts";
import { createSqliteStorageAdapter } from "../src/state/storage/sqlite.ts";

function must<T>(r: StorageResult<T>): T {
  if (!r.ok) throw Error(r.error.message);
  return r.value;
}

for (const kind of ["memory", "sqlite"]) test(`${kind}: workspace overlays older formats and stays local across export`, () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-"));
  const make = (name: string) => kind === "memory" ? createMemoryStorageAdapter() : createSqliteStorageAdapter(join(dir, name));
  const adapter = make("db");
  const identity = { sessionId: "s", compatibilityKey: "k" };
  try {
    expect(adapter.open({ mode: "create", identity, cwd: "relative" })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    let session = must(adapter.open({ mode: "create", identity }));
    expect(session.cwd).toBeUndefined();
    expect(must(session.readSession()).formatVersion).toBe(6);
    must(session.close());
    session = must(adapter.open({ mode: "open", identity, cwd: dir }));
    expect(must(session.readSession()).formatVersion).toBe(11);
    expect(must(session.exportArchive()).snapshot.session.formatVersion).toBe(6);
    must(session.acceptItem({ kind: "participant_message", channelId: "a", senderId: "p", text: "go", itemId: "input" }));
    const turn = must(session.beginTurn("a"))!.turn.turnId;
    must(session.appendMessage(turn, { role: "assistant", content: null, calls: [{ id: "c", name: "web_search", arguments: "{}" }] }));
    must(session.markToolDispatched(turn, "c", { backend: "exa", operation: "web_search", paid: true }));
    must(session.registerReadyAttachment({ id: crypto.randomUUID(), channel: "a", filename: "a", mediaType: "text/plain", bytes: 1, sha256: "0".repeat(64) }));
    must(session.close());
    if (kind === "sqlite") {
      const db = new Database(join(dir, "db"), { readonly: true });
      try {
        expect(db.query("SELECT value FROM meta WHERE key='formatVersion'").get()).toEqual({ value: "11" });
        expect(db.query("SELECT base FROM workspace").get()).toEqual({ base: 10 });
      } finally { db.close(); }
    }
    expect(adapter.open({ mode: "open", identity, cwd: "/wrong", checkExecution: () => "blocked" })).toMatchObject({ ok: false });
    session = must(adapter.open({ mode: "open", identity }));
    expect(session.cwd).toBe(dir);
    expect(must(session.snapshot()).session.formatVersion).toBe(11);
    const archive = must(session.exportArchive());
    expect(archive.snapshot.session.formatVersion).toBe(10);
    expect(JSON.stringify(archive)).not.toContain(dir);
    must(session.close());
    const dest = make("import");
    must(dest.importArchive(archive));
    const imported = must(dest.open({ mode: "open", identity }));
    expect(imported.cwd).toBeUndefined();
    must(imported.close());
    session = must(adapter.open({ mode: "open", identity, cwd: "/new" }));
    expect(session.cwd).toBe("/new");
    must(session.close());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
