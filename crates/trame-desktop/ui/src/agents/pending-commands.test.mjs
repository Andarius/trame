import test from "node:test";
import assert from "node:assert/strict";
import { PendingCommands } from "./pending-commands.ts";

test("an unanswered command is kept to send again, until answered or too old", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = new PendingCommands();
  const answered = pending.add("a", "A", 1000);
  const late = pending.add("b", "B", 1000);
  const local = pending.add("c", "C");
  let idle = false;
  pending.whenIdle(() => (idle = true));
  assert.deepEqual(pending.unanswered(), ["A", "B", "C"]);
  pending.settle("a", { accepted: true });
  t.mock.timers.tick(1000);
  assert.deepEqual(pending.unanswered(), ["C"]);
  assert.deepEqual(await answered, { accepted: true });
  assert.equal((await late).accepted, false);
  assert.equal(idle, false);
  pending.refuseAll("disconnected");
  assert.deepEqual(await local, { accepted: false, reason: "disconnected" });
  assert.deepEqual(pending.unanswered(), []);
  assert.equal(idle, true);
});
