/**
 * Proactive-meeting invariants: the behavior of the golden checkpoint.
 *
 * These are structural guarantees over the meeting trace, not timing assertions:
 * - a current proactive response commits and speaks; visual work never makes it stale;
 * - a visual admission refused on a held spine retries only at a meeting safe wake;
 * - a respond decision is committed before any admitted visual spine mutation can block it;
 * - a proactive utterance is not cancelled before its first audio is sent.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resource, sleep, until } from "effection";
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

type Trace = readonly Record<string, unknown>[];

/** P1: a current change must not produce a stale proactive decision. */
function staleDecisions(trace: Trace): string[] {
  return trace
    .filter((e) => e.type === "meeting:speculateDecision" && e.decision === "stale")
    .map((e) => `stale decision for ${String(e.requestId ?? "?")}: ${String(e.text ?? "")}`);
}

/** P2: every proactive interaction is one transaction: the decision, assistant commit and utterance share one
 *  correlation ID, and no assistant turn may enter the spine without a decision and delivery. */
function unsaidResponses(trace: Trace): string[] {
  const violations: string[] = [];
  const decisions = trace.filter((e) => e.type === "meeting:speculateDecision" && e.decision === "respond");
  const assistantTurns = trace.filter((e) => e.type === "spine:assistantTurn");
  const utterances = new Map<string, { correlationId?: string; text?: string; steps: Array<{ step: string; ts: number }> }>();
  for (const e of trace) {
    if (e.type !== "stream:utterance") continue;
    const id = String(e.requestId ?? "");
    const entry = utterances.get(id) ?? { ...(typeof e.correlationId === "string" ? { correlationId: e.correlationId } : {}), steps: [] };
    if (e.step === "asked" && typeof e.text === "string") entry.text = e.text;
    entry.steps.push({ step: String(e.step ?? ""), ts: Number(e.ts ?? 0) });
    utterances.set(id, entry);
  }
  const byCorrelation = new Map<string, typeof assistantTurns[number]>();
  for (const turn of assistantTurns) {
    const id = typeof turn.correlationId === "string" ? turn.correlationId : "";
    if (!id) { violations.push(`assistant turn ${String(turn.content ?? "")} has no correlation id`); continue; }
    if (byCorrelation.has(id)) violations.push(`correlation ${id} has more than one assistant turn`);
    byCorrelation.set(id, turn);
  }
  const decisionsByCorrelation = new Map<string, typeof decisions[number]>();
  for (const d of decisions) {
    const id = typeof d.correlationId === "string" ? d.correlationId : "";
    if (!id) { violations.push(`respond ${String(d.requestId ?? "?")} has no correlation id`); continue; }
    if (decisionsByCorrelation.has(id)) violations.push(`correlation ${id} has more than one respond decision`);
    decisionsByCorrelation.set(id, d);
  }
  for (const d of decisions) {
    const correlationId = typeof d.correlationId === "string" ? d.correlationId : "";
    if (!correlationId) continue;
    const text = String(d.text ?? "");
    const decisionTs = Number(d.ts ?? 0);
    const turn = byCorrelation.get(correlationId);
    if (!turn || turn.content !== text) violations.push(`respond ${String(d.requestId)} has no correlated assistant turn commit`);
    else if (Number(turn.ts ?? 0) < decisionTs - 100) violations.push(`respond ${String(d.requestId)} committed before its decision`);
    const utterance = [...utterances.values()].find((u) => u.correlationId === correlationId);
    if (!utterance) { violations.push(`respond ${String(d.requestId)} has no correlated utterance`); continue; }
    if (utterance.text !== text) violations.push(`respond ${String(d.requestId)} utterance text differs from its decision`);
    const firstAudio = utterance.steps.find((s) => s.step === "firstAudioSent");
    const cancel = utterance.steps.find((s) => s.step === "cancelAsked");
    if (!firstAudio) violations.push(`respond ${String(d.requestId)} never reached firstAudioSent`);
    if (cancel && (!firstAudio || cancel.ts < firstAudio.ts)) {
      violations.push(`respond ${String(d.requestId)} was cancelled before first audio`);
    }
  }
  for (const [correlationId, turn] of byCorrelation) {
    if (!decisionsByCorrelation.has(correlationId)) {
      violations.push(`assistant turn ${String(turn.content ?? "")} (${correlationId}) has no respond decision`);
    }
  }
  const refused = trace.filter((e) => e.type === "spine:assistantTurnRefused");
  if (refused.length > 0) violations.push(`${refused.length} assistant turn refusal(s)`);
  return violations;
}

/** P3: a visual refusal is not retried on a frame wake; only a meeting safe wake retries it. */
const SAFE_WAKE = new Set(["meeting:woke", "meeting:prewarm", "meeting:speculate", "meeting:turnStarted", "meeting:waiting"]);
function refusalRetryStorm(trace: Trace): string[] {
  const violations: string[] = [];
  let lastRefused: string | null = null;
  for (const e of trace) {
    if (SAFE_WAKE.has(String(e.type))) { lastRefused = null; continue; }
    if (e.type !== "meeting:cortex") continue;
    const observation = String(e.observationId ?? "");
    if (e.outcome === "refused") {
      if (observation === lastRefused) violations.push(`observation ${observation} refused twice without a safe wake`);
      lastRefused = observation;
    } else if (e.outcome === "admitted" && observation === lastRefused) {
      lastRefused = null;
    }
  }
  return violations;
}

/** P5: never decide on a superseded observation: a decision is never emitted after a newer committed
 *  visual observation was admitted for the same track; a superseded decision is an explicit skip. */
function supersededResponses(trace: Trace): string[] {
  const violations: string[] = [];
  const specs = new Map<string, { ts: number; track?: string; observationId?: string }>();
  for (const e of trace) {
    if (e.type === "meeting:opened") { specs.clear(); continue; }
    if (e.type !== "meeting:speculate") continue;
    specs.set(String(e.requestId ?? ""), { ts: Number(e.ts ?? 0), ...(e.track ? { track: String(e.track) } : {}), ...(e.observationId ? { observationId: String(e.observationId) } : {}) });
  }
  for (const d of trace) {
    if (d.type !== "meeting:speculateDecision" || d.decision === "superseded") continue;
    const requestId = String(d.requestId ?? "");
    const spec = specs.get(requestId);
    if (!spec) continue;
    const decisionTs = Number(d.ts ?? 0);
    const newerCommitted = trace.some((e) => e.type === "meeting:cortex"
      && e.outcome === "admitted"
      && e.alreadyLive !== true
      && e.track === spec.track
      && String(e.observationId ?? "") !== spec.observationId
      && Number(e.ts ?? 0) > spec.ts && Number(e.ts ?? 0) <= decisionTs);
    if (newerCommitted) violations.push(`decision for superseded ${requestId}: a newer committed observation was admitted on ${spec.track ?? "?"}`);
  }
  return violations;
}

/** P4: after a speculation agent finishes, no admitted visual spine mutation lands before its assistant turn. */
function visualPrefillBeforeCommit(trace: Trace): string[] {
  const violations: string[] = [];
  for (const d of trace) {
    if (d.type !== "meeting:speculateDecision" || d.decision !== "respond") continue;
    const agentId = d.agentId;
    const decisionTs = Number(d.ts ?? 0);
    const done = trace.find((e) => e.type === "agent:done" && e.agentId === agentId);
    const turn = trace.find((e) => e.type === "spine:assistantTurn" && Number(e.ts ?? 0) >= decisionTs - 100 && Number(e.ts ?? 0) <= decisionTs + 500);
    if (!done || !turn) continue;
    const between = trace.filter((e) =>
      (e.type === "spine:closedTurn" || e.type === "spine:evict") &&
      Number(e.ts ?? 0) > Number(done.ts ?? 0) && Number(e.ts ?? 0) < Number(turn.ts ?? 0));
    if (between.length > 0) violations.push(`agent ${String(agentId)} waited behind ${between.length} admitted visual mutation(s) before commit`);
  }
  return violations;
}

function expectInvariants(trace: Trace): void {
  assert.deepEqual(staleDecisions(trace), [], "stale proactive decisions");
  assert.deepEqual(unsaidResponses(trace), [], "proactive responses not committed and spoken");
  assert.deepEqual(refusalRetryStorm(trace), [], "visual refusal retried without a safe wake");
  assert.deepEqual(visualPrefillBeforeCommit(trace), [], "visual prefill before proactive commit");
  assert.deepEqual(supersededResponses(trace), [], "response for a superseded observation");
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

test("a proactive response commits and speaks while a visual observation is refused on a held spine", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-proactive-"));
  const store = new FileAttachmentStore(dir);
  const root = store.putAttachment({ representations: [store.putBlob(png(), "image/png")] });
  let handOver: ((stream: string, channel: EngineChannel) => void) | undefined;
  const shell: LiveChannels = { onChannel(listener) { handOver = listener; return () => { handOver = undefined; }; } };
  const listeners = new Set<(message: unknown) => void>();
  const closers = new Set<() => void>();
  let closed = false;
  let proactiveAudio!: () => void;
  const gotProactiveAudio = new Promise<void>((resolve) => { proactiveAudio = resolve; });
  let armed = false;
  let sounded = 0;
  let view!: { channel: EngineChannel; say(message: unknown): void };
  const heard = (message: unknown): void => {
    const sent = message as { type?: string; track?: string; pcm?: Float32Array; samples?: Float32Array };
    if (sent.type !== "audio" || sent.track !== "agent") return;
    sounded += (sent.pcm ?? sent.samples)?.length ?? 240;
    const played = sounded;
    setTimeout(() => {
      view.say({ type: "played", track: "agent", sample: played });
      if (armed && played >= 960) proactiveAudio();
    }, 2);
  };
  const channel: EngineChannel = {
    send(message) { heard(message); },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onClose(listener) { if (closed) { listener(); return () => {}; } closers.add(listener); return () => closers.delete(listener); },
    close() { if (closed) return; closed = true; for (const closer of [...closers]) closer(); },
  };
  view = { channel, say: (message) => { for (const listener of [...listeners]) listener(message); } };
  let halt!: () => Promise<void>;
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
        { kind: "text", text: "{\"kind\":\"respond\",\"message\":\"You are holding up two fingers now.\"}", stallTokens: 40 },
      ],
      script: [
        { send: { type: "live:open", requestId: "call-1" } },
        {
          on: (ev) => {
            if (ev.type !== "live:opened") return false;
            handOver?.(ev.stream, view.channel);
            view.say({ type: "track", track: "user", participant: "user", sampleRate: 16_000 });
            view.say({ type: "track", track: "camera", participant: "user", sampleRate: 1000, kind: "video", source: "camera" });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "meeting:participant" || ev.participant !== "agent" || ev.doing !== "listening") return false;
            armed = true;
            view.say({ type: "frames", track: "camera", roots: [root, root], times: [1_000, 1_100], detail: root, changedPixels: 100 });
            return true;
          },
        },
        {
          on: (ev) => {
            if (ev.type !== "agent:spawn") return false;
            view.say({ type: "frames", track: "camera", roots: [root, root], times: [2_000, 2_100], detail: root, changedPixels: 200 });
            return true;
          },
        },
        { on: () => false },
      ],
      controls: (c) => { halt = c.halt; },
    });
    await Promise.race([
      gotProactiveAudio,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("proactive response did not speak")), 4_000)),
    ]);
    // Let the accepted append settle in the pool before ending the call.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await halt();
    const run = await runPromise;
    const trace = run.trace as unknown as Trace;
    expectInvariants(trace);
    const modelInputs = trace.filter((e) => e.type === "model:input") as { input?: { digest?: string } }[];
    assert.ok(modelInputs.length > 0, "model calls recorded model:input manifests");
    assert.ok(modelInputs.every((e) => typeof e.input?.digest === "string"), "each model:input manifest is content-addressed");
    const cortexStates = trace.filter((e) => e.type === "cortex:state") as { action?: string; state?: { pending?: unknown[]; admittedThrough?: unknown; committed?: unknown; keep?: number; liveMedia?: unknown[] } }[];
    assert.ok(cortexStates.some((e) => e.action === "observation"), "cortex observations are recorded");
    assert.ok(cortexStates.some((e) => e.action === "admission"), "cortex admissions are recorded");
    assert.ok(cortexStates.some((e) => e.action === "eviction"), "cortex evictions are recorded");
    assert.ok(cortexStates.every((e) => Array.isArray(e.state?.pending) && e.state?.admittedThrough !== undefined && e.state?.committed !== undefined && typeof e.state?.keep === "number" && Array.isArray(e.state?.liveMedia)), "every cortex decision carries full state");
    assert.ok(trace.some((e) => e.type === "meeting:cortex" && e.outcome === "refused"), "the held-spine observation was refused rather than queued");
    assert.ok(trace.some((e) => e.type === "meeting:speculateDecision" && e.decision === "respond"), "a current change produced a proactive response");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the proactive invariants reject the regressions they lock", () => {
  assert.match(staleDecisions([{ type: "meeting:speculateDecision", decision: "stale", requestId: "trg-1", text: "old" }]).join(" "), /stale decision/);

  assert.match(
    unsaidResponses([{ type: "meeting:speculateDecision", decision: "respond", requestId: "trg-1", correlationId: "c1", text: "now", ts: 10 }]).join(" "),
    /no correlated assistant turn commit/,
  );
  assert.match(
    unsaidResponses([
      { type: "meeting:speculateDecision", decision: "respond", requestId: "trg-1", correlationId: "c1", text: "now", ts: 10 },
      { type: "spine:assistantTurn", content: "now", correlationId: "c1", ts: 11 },
      { type: "stream:utterance", requestId: "u1", correlationId: "c1", step: "asked", text: "now", ts: 12 },
      { type: "stream:utterance", requestId: "u1", correlationId: "c1", step: "cancelAsked", ts: 13 },
    ]).join(" "),
    /cancelled before first audio/,
  );
  assert.match(
    unsaidResponses([{ type: "spine:assistantTurn", content: "unspoken", correlationId: "c1", ts: 11 }]).join(" "),
    /has no respond decision/,
  );
  assert.match(
    unsaidResponses([{ type: "spine:assistantTurn", content: "unspoken", ts: 11 }]).join(" "),
    /has no correlation id/,
  );
  assert.match(unsaidResponses([{ type: "spine:assistantTurnRefused", reason: "pressure" }]).join(" "), /assistant turn refusal/);

  assert.match(
    refusalRetryStorm([
      { type: "meeting:cortex", observationId: "obs-1", outcome: "refused" },
      { type: "meeting:cortex", observationId: "obs-1", outcome: "refused" },
    ]).join(" "),
    /without a safe wake/,
  );
  assert.deepEqual(
    refusalRetryStorm([
      { type: "meeting:cortex", observationId: "obs-1", outcome: "refused" },
      { type: "meeting:woke", by: "change" },
      { type: "meeting:cortex", observationId: "obs-1", outcome: "refused" },
    ]),
    [],
  );

  assert.match(
    supersededResponses([
      { type: "meeting:opened", ts: 1 },
      { type: "meeting:speculate", requestId: "obs-1", ts: 10, track: "camera", observationId: "obs-1" },
      { type: "meeting:cortex", outcome: "admitted", alreadyLive: false, track: "camera", observationId: "obs-2", ts: 20 },
      { type: "meeting:speculateDecision", requestId: "obs-1", decision: "respond", text: "old", ts: 30 },
    ]).join(" "),
    /newer committed observation was admitted/,
  );
  assert.match(
    supersededResponses([
      { type: "meeting:opened", ts: 1 },
      { type: "meeting:speculate", requestId: "obs-1", ts: 10, track: "camera", observationId: "obs-1" },
      { type: "meeting:cortex", outcome: "admitted", alreadyLive: false, track: "camera", observationId: "obs-2", ts: 20 },
      { type: "meeting:speculateDecision", requestId: "obs-1", decision: "silent", text: "", ts: 30 },
    ]).join(" "),
    /decision for superseded obs-1/,
  );
  assert.deepEqual(
    supersededResponses([
      { type: "meeting:opened", ts: 1 },
      { type: "meeting:speculate", requestId: "obs-1", ts: 10, track: "camera", observationId: "obs-1" },
      { type: "meeting:cortex", outcome: "admitted", alreadyLive: false, track: "camera", observationId: "obs-2", ts: 20 },
      { type: "meeting:speculateDecision", requestId: "obs-1", decision: "superseded", text: "old", ts: 30 },
    ]),
    [],
  );

  assert.match(
    visualPrefillBeforeCommit([
      { type: "meeting:speculateDecision", decision: "respond", agentId: 7, ts: 100 },
      { type: "agent:done", agentId: 7, ts: 90 },
      { type: "spine:closedTurn", ts: 95 },
      { type: "spine:assistantTurn", content: "now", ts: 110 },
    ]).join(" "),
    /waited behind 1 admitted visual mutation/,
  );
});
