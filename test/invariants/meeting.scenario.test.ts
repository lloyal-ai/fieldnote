/**
 * A call is a standard feature: the app booted as a released build boots it (the rig's runner is not in
 * development), a shell that hands the engine a channel for the stream the view opens, and the reader's voice sent
 * on it. That stream is a meeting, and the view is told so. What development adds is the call's record: outside it,
 * the stream is not kept.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resource, sleep } from "effection";
import type { Subscription } from "effection";
import type { EngineChannel } from "@lloyal-labs/binding";
import type { LiveChannels } from "@lloyal-labs/binding/node";
import { LiveChannelsCtx, Services } from "@lloyal-labs/rig";
import type { Speech } from "@lloyal-labs/rig";
import { harness } from "../../src/app.js";
import { runHarness } from "./harness.js";

/** The view's end of a stream's channel, as a shell would hand the engine the other end: what the view says
 *  reaches the engine, and what the engine sends goes to `heard`. */
function viewEnd(heard: (message: unknown) => void = () => {}): { channel: EngineChannel; say(message: unknown): void } {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const channel: EngineChannel = {
    send(message) { heard(message); },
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

/** A voice that makes two pieces of sound for whatever it is asked to say, one a turn of the event loop. */
const PIECE = 480;
const voice: Speech = {
  sampleRate: 24_000,
  speak: () => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
    let made = 0;
    yield* provide({
      *next() {
        yield* sleep(0);
        if (made === 2) return { done: true, value: { samples: 2 * PIECE } };
        made += 1;
        return { done: false, value: new Float32Array(PIECE).fill(0.1) };
      },
    });
  }),
};

test("the call rings until the greeting has sounded, and each clause is asked for before its sound is made", async () => {
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  /** What happened on the call, in order: the agent's sound reaching the view, the view saying it sounded, and the
   *  meeting saying the agent picked up. */
  const timeline: string[] = [];
  let sounded = 0;
  const view = viewEnd((message) => {
    const sent = message as { type?: string; track?: string; samples?: Float32Array; pcm?: Float32Array };
    if (sent.type !== "audio" || sent.track !== "agent") return;
    timeline.push("sound sent");
    // The page plays each piece as it comes, and says how far it has played once a piece has ended.
    sounded += (sent.pcm ?? sent.samples)?.length ?? PIECE;
    const played = sounded;
    setTimeout(() => { timeline.push("played"); view.say({ type: "played", track: "agent", sample: played }); }, 5);
  });

  const run = await runHarness({
    harness: function* (ctx, events, commands) {
      yield* LiveChannelsCtx.set(shell);
      yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice });
      yield* harness(ctx, events, commands);
    },
    utterances: [{ kind: "text", text: "Hello, this is Fieldnote. What can I do for you?" }],
    // The meeting reads a reply as it is written. A template's parser reads plain prose written so far as the
    // content so far; the rig's scripted parse answers a partial read with nothing, so it is told the same here.
    instrument: (ctx) => {
      const whole = ctx.parseChatOutput.bind(ctx);
      ctx.parseChatOutput = (output, format, opts) => (opts?.isPartial ? { content: output, reasoningContent: "", toolCalls: [] } : whole(output, format, opts));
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
      {
        on: (ev) => {
          if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing === "joining") return false;
          timeline.push(`picked up: ${ev.doing}`);
          return true;
        },
      },
      // The greeting's turn is over once the agent listens: its every step is on the trace.
      { on: (ev) => ev.type === "meeting:participant" && ev.participant === "agent" && ev.doing === "listening" },
    ],
  });

  const pickedUp = timeline.findIndex((step) => step.startsWith("picked up"));
  assert.ok(pickedUp >= 0, `the agent picked up: ${timeline.join(", ")}`);
  assert.equal(timeline[pickedUp], "picked up: speaking", timeline.join(", "));
  assert.ok(timeline.indexOf("played") >= 0 && timeline.indexOf("played") < pickedUp, `the call rang until the greeting sounded: ${timeline.join(", ")}`);

  // The clause is asked for before any of its sound is made, and the request it was spoken as is on its sent step.
  const at = (match: (ev: { type: string; [key: string]: unknown }) => boolean) => run.trace.findIndex((ev) => match(ev as never));
  const clause = (step: string) => (ev: { type: string; [key: string]: unknown }) => ev.type === "meeting:clause" && ev.n === 0 && ev.index === 0 && ev.step === step;
  const firstSound = at((ev) => ev.type === "stream:sent" && (ev.message as { type?: string; track?: string })?.type === "audio" && (ev.message as { track?: string })?.track === "agent");
  assert.ok(at(clause("asked")) >= 0 && firstSound >= 0, "the clause was asked for and sounded");
  assert.ok(at(clause("asked")) < firstSound, "asked before any of its sound was made");
  assert.equal(typeof (run.trace[at(clause("sent"))] as { requestId?: unknown }).requestId, "string", "the request it was spoken as is on its sent step");
});
