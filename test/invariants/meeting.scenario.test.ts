/**
 * A call is a standard feature: the app booted as a released build boots it (the rig's runner is not in
 * development), a shell that hands the engine a channel for the stream the view opens, and the reader's voice sent
 * on it. That stream is a meeting, and the view is told so. What development adds is the call's record: outside it,
 * the stream is not kept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { EngineChannel } from "@lloyal-labs/binding";
import type { LiveChannels } from "@lloyal-labs/binding/node";
import { LiveChannelsCtx } from "@lloyal-labs/rig";
import { harness } from "../../src/app.js";
import { runHarness } from "./harness.js";

/** The view's end of a stream's channel, as a shell would hand the engine the other end: what the view says
 *  reaches the engine, and what the engine sends is dropped. */
function viewEnd(): { channel: EngineChannel; say(message: unknown): void } {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const channel: EngineChannel = {
    send() {},
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) {
      if (closed) { listener(); return () => {}; }
      closers.add(listener);
      return () => closers.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const closer of [...closers]) closer();
    },
  };
  return { channel, say: (message) => { for (const listener of [...listeners]) listener(message); } };
}

test("outside development, a stream the reader is heard on is a meeting, and the stream is not kept", async () => {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();

  const run = await runHarness({
    // The app's own composition, in a placement whose shell can hand the engine a stream's channel.
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* harness(ctx, events, commands);
    },
    script: [
      { send: { type: "live:open", requestId: "call-1" } },
      {
        on: (ev) => {
          if (ev.type !== "live:opened") return false;
          handOver?.(ev.stream, view.channel);
          view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
          return true;
        },
      },
      { on: (ev) => ev.type === "meeting:open", send: { type: "quit" } },
    ],
  });

  assert.ok(run.events.some((ev) => ev.type === "meeting:open"), "the view was told a meeting is on");
  const opened = run.trace.filter((ev) => ev.type === "stream:opened");
  assert.deepEqual(opened.map((ev) => (ev as { retained?: boolean }).retained), [false], "the stream is kept only in development");
});
