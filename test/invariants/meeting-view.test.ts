/**
 * SPIKE (2026-11-29; provisional): what the view makes of a meeting's own events. A call rings from the moment the
 * meeting opens until its agent has picked up, and the meeting is what says so. Pure: the real fold and selector.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { reduce, initialState, type AppState } from "../../src/ui/state.js";
import type { WorkflowEvent } from "../../src/protocol.js";
import { selectMeeting } from "../../src/ui/select.js";

const fold = (events: WorkflowEvent[]): AppState => events.reduce(reduce, initialState);
const agentIs = (doing: string): WorkflowEvent => ({ type: "meeting:participant", participant: "agent", doing }) as WorkflowEvent;
const OPEN: WorkflowEvent = { type: "meeting:open" };

test("a call rings while the meeting says its agent is joining, and stops the moment it says anything else of it", () => {
  const ringing = selectMeeting(fold([OPEN, agentIs("joining")]));
  assert.equal(ringing?.agent, "joining");
  assert.equal(ringing?.ringing, true);
  // It has picked up: its first words are sounding.
  assert.equal(selectMeeting(fold([OPEN, agentIs("joining"), agentIs("speaking")]))?.ringing, false);
  // Or its first turn ended with nothing said: the call is on all the same.
  assert.equal(selectMeeting(fold([OPEN, agentIs("joining"), agentIs("listening")]))?.ringing, false);
});

test("a meeting that says nothing of joining does not ring: only the meeting's word starts a ring, and only its word ends one", () => {
  assert.equal(selectMeeting(fold([OPEN]))?.ringing, false);
  assert.equal(selectMeeting(fold([OPEN, agentIs("thinking")]))?.ringing, false);
});

test("a meeting that has closed has nothing left to ring", () => {
  assert.equal(selectMeeting(fold([OPEN, agentIs("joining"), { type: "meeting:closed" }])), null);
});
