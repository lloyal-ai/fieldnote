/**
 * A meeting sees a shared screen: frames reach the live perception window, a turn admits the snapshot onto the
 * spine, and the call continues when the frame group is admitted.
 */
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
const png = (): Uint8Array => new Uint8Array(fs.readFileSync(path.join(here, "../fixtures/video/frame-00.png")));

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

test("a screen frame group is admitted into the meeting and the call continues", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-visual-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const view = viewEnd();
  try {
    const run = await runHarness({
      attachmentStore: store,
      harness: function* (ctx, events, commands) {
        yield* LiveChannelsCtx.set(shell);
        yield* Services.set({ ...((yield* Services.get()) ?? {}), speech: voice });
        yield* harness(ctx, events, commands);
      },
      utterances: [
        { kind: "text", text: "Hello, how can I help you today?", inWords: true },
        { kind: "text", text: "I can see the screen.", inWords: true },
      ],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "screen", participant: "user", sampleRate: 1000, kind: "video", source: "screen" });
            view.say({ type: "audio", track: "user", startSample: 0, pcm: new Float32Array(32_000) });
            view.say({ type: "frames", track: "screen", roots: [root, root], times: [1000, 2000], detail: root, changedPixels: 100 });
            view.say({ type: "write", track: "user", text: "What do you see?" });
            return true;
          },
        },
        { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
        { on: (ev) => ev.type === "meeting:turn" && ev.ended === "kept" },
      ],
    });
    const visuals = run.trace.filter((ev) => ev.type === "meeting:visual") as { outcome?: string; observations?: unknown[] }[];
    assert.equal(visuals.length, 1);
    assert.equal(visuals[0]?.outcome, "admitted");
    assert.equal(visuals[0]?.observations?.length, 1);
    assert.ok(run.trace.some((ev) => ev.type === "spine:closedTurn"));
    assert.equal(run.events.filter((ev) => ev.type === "ui:error").length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
