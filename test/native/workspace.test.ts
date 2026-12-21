import { expect, test } from "bun:test";
import { createInProcessHarness } from "../../src/native-harness/src/testing.ts";
import { nativeRig, reply } from "./support.ts";

test("native Agent sends conversationDefaults.cwd on create and executable reopen", async () => {
  const rig = await nativeRig();
  try {
    rig.script([reply("ok")]);
    for (const cwd of [rig.directory, rig.home]) {
      const agent = await rig.open({ conversationDefaults: { cwd } });
      const host = agent.nativeHarness!;
      await host.start();
      const sessionId = host.sessionId;
      await agent.close();

      // Inspect through a new owner without supplying a replacement path.
      const harness = createInProcessHarness({ home: rig.home });
      try {
        await harness.client.initialize();
        expect((await harness.client.openSession({ sessionId })).workspace).toEqual({ cwd, available: true });
      } finally { await harness.close(); }
    }
  } finally { await rig.clean(); }
}, 30000);
