import { expect, test } from "bun:test";
import { parseReminderChange } from "../src/runtime/reminder-validation.ts";
import { timelineArgumentsProblem, timelineDefinitions } from "../src/capabilities/tools/timeline/index.ts";

test("reminders and timeline IDs retain independent raw UTF-8 limits", () => {
  const limit = "é".repeat(4096);
  const update = (text: string) => parseReminderChange({ reminderId: "x", op: "update", changeId: 1, payload: { text } });
  const problem = (message_id: string) => timelineArgumentsProblem(timelineDefinitions[1]!.name, { message_id });
  expect(() => update(limit)).not.toThrow();
  expect(() => update(limit + "x")).toThrow("Invalid reminder text");
  expect(problem(limit)).toBeUndefined();
  expect(problem(limit + "x")).toBe("Invalid message_id");
});
