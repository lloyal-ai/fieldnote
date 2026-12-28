import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resource, sleep } from "effection";
import type { Subscription } from "effection";
import type { EngineChannel } from "@lloyal-labs/binding";
import type { LiveChannels } from "@lloyal-labs/binding/node";
import { FileAttachmentStore } from "@lloyal-labs/media/node";
import { LiveChannelsCtx, Services } from "@lloyal-labs/rig";
import type { Speech } from "@lloyal-labs/rig";
import { harness } from "../../src/app.js";
import { runHarness } from "./harness.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const png = (name = "frame-00.png"): Uint8Array => new Uint8Array(fs.readFileSync(path.join(here, "../fixtures/video", name)));

function viewEnd(): { channel: EngineChannel; say(message: unknown): void } {
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  const channel: EngineChannel = {
    send() {},
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) { if (closed) { listener(); return () => {}; } closers.add(listener); return () => closers.delete(listener); },
    close() { if (closed) return; closed = true; for (const closer of [...closers]) closer(); },
  };
  return { channel, say: (message) => { for (const listener of [...listeners]) listener(message); } };
}

const voice: Speech = {
  sampleRate: 24_000,
  speak: () => resource<Subscription<Float32Array, { samples: number }>>(function* (provide) {
    let made = 0;
    yield* provide({
      *next() {
        yield* sleep(0);
        if (made === 2) return { done: true, value: { samples: 480 } };
        made += 1;
        return { done: false, value: new Float32Array(240).fill(0.1) };
      },
    });
  }),
};

test("a queued change resolves eligible trigger evidence and the freshest observation across a text-only turn", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-freshness-"));
  const store = new FileAttachmentStore(dir);
  const initialRoot = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  const oldRoot = store.putAttachment({ representations: [store.putBlob(png("frame-01.png"), "image/png")] });
  const newRoot = store.putAttachment({ representations: [store.putBlob(png("frame-02.png"), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  let halt!: () => Promise<void>;
  let greetingListening = false;
  let instructionTurnEnded = false;
  let markInitialPrefilled!: () => void;
  const initialPrefilled = new Promise<void>((resolve) => { markInitialPrefilled = resolve; });
  let prefillCount = 0;
  try {
    const runPromise = runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, how can I help you today?", inWords: true },
        { kind: "text", text: "Got it. I'll watch.", inWords: true },
        { kind: "text", text: '{"kind":"silent","message":""}' },
      ],
      instrument: (ctx) => {
        const original = ctx._storePrefillMultimodal.bind(ctx);
        ctx._storePrefillMultimodal = async (...args) => {
          const result = await original(...args);
          prefillCount += 1;
          if (prefillCount === 1) markInitialPrefilled();
          return result;
        };
      },
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "camera", participant: "user", sampleRate: 1000, kind: "video", source: "camera" });
            view.say({ type: "frames", track: "camera", roots: [initialRoot, initialRoot], times: [1000, 2000], detail: initialRoot, changedPixels: 100 });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing !== "listening") return false;
            greetingListening = true;
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing !== "thinking") return false;
            // Trigger evidence after the visual cursor, while the text-only instruction turn is still active.
            view.say({ type: "frames", track: "camera", roots: [oldRoot, oldRoot], times: [3000, 4000], detail: oldRoot, changedPixels: 100 });
            // Newer observation is in the hot window but suppressed by the 2s cooldown, so it does not replace the pending trigger.
            view.say({ type: "frames", track: "camera", roots: [newRoot, newRoot], times: [4500, 5500], detail: newRoot, changedPixels: 200 });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing !== "listening") return false;
            instructionTurnEnded = true;
            return true;
          },
        },
        { on: () => false },
      ],
      controls: (c) => { halt = c.halt; },
    });
    await initialPrefilled;
    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (greetingListening) { clearInterval(timer); resolve(); }
        else if (Date.now() - started > 4_000) { clearInterval(timer); reject(new Error("greeting did not finish")); }
      }, 10);
    });
    // The initial prewarm established the visual cursor. A text-only instruction turn must not move it.
    view.say({ type: "audio", track: "user", startSample: 0, pcm: new Float32Array(32_000) });
    view.say({ type: "write", track: "user", text: "Watch the camera." });
    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (instructionTurnEnded) { clearInterval(timer); resolve(); }
        else if (Date.now() - started > 4_000) { clearInterval(timer); reject(new Error("instruction turn did not end")); }
      }, 10);
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await halt();
    const run = await runPromise;
    const admissions = run.trace.filter((ev) => ev.type === "perception:admission") as { trigger?: { kind?: string; observationId?: string } }[];
    const suppressed = run.trace.filter((ev) => ev.type === "perception:admissionSuppressed") as { decision?: { reason?: string } }[];
    const prewarms = run.trace.filter((ev) => ev.type === "meeting:prewarm") as { requestId?: string; outcome?: string; selection?: { included?: string[]; excludedByCursor?: string[] }; through?: { endMs?: number; sequence?: number } }[];
    assert.ok(prewarms.length >= 1 && prewarms[0]?.outcome === "admitted", "the initial visual admission establishes the cursor");
    assert.ok(admissions.some((ev) => ev.trigger?.kind === "change" && ev.trigger.observationId === "obs-2"), "the later observation queues a change trigger during the turn");
    assert.ok(suppressed.some((ev) => ev.decision?.reason === "cooldown"), "the newest observation is in the hot window but suppressed by cooldown");
    const closed = run.trace.filter((ev) => ev.type === "spine:closedTurn") as { media?: { key?: string }[] }[];
    const keys = closed.flatMap((ev) => (ev.media ?? []).map((m) => JSON.parse(String(m.key)) as unknown[]));
    const roots = keys.flatMap((key) => key[4] as string[]);
    assert.ok(roots.includes(oldRoot.digest), `the eligible trigger observation is admitted: ${JSON.stringify({ roots, initialRoot: initialRoot.digest, oldRoot: oldRoot.digest, newRoot: newRoot.digest })}`);
    assert.ok(roots.includes(newRoot.digest), `the freshest observation is admitted: ${JSON.stringify({ roots, initialRoot: initialRoot.digest, oldRoot: oldRoot.digest, newRoot: newRoot.digest })}`);
    const prewarm = prewarms.at(-1);
    assert.deepEqual(prewarm?.selection?.included, ["obs-2", "obs-3"], "the resolved snapshot contains trigger evidence then latest state chronologically");
    assert.deepEqual(prewarm?.selection?.excludedByCursor, [], "no eligible trigger evidence was excluded");
    assert.equal(prewarm?.through?.sequence, 3, "through freezes the latest observation watermark");

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
