import { test } from "node:test";
import assert from "node:assert/strict";
import type { Attachment } from "@lloyal-labs/media";
import { LivePerception } from "../../src/harness/perception.js";

const root = (name: string): Attachment => ({
  digest: `sha256:${name.padEnd(64, "0").slice(0, 64)}`,
  mediaType: "application/vnd.lloyal.manifest.v2+json",
  size: 1,
}) as unknown as Attachment;

const tracksOf = (startedAt: Record<string, number>) => new Map(
  Object.entries(startedAt).map(([name, start]) => [name, { source: "screen", startedAt: start }]),
) as never;

test("a screen track generation never contributes frames to a replacement generation", () => {
  const p = new LivePerception();
  const tracks = tracksOf({ screen: 0, "screen-2": 10_000 });
  p.observeFact({
    type: "frames", track: "screen",
    roots: [root("old")], times: [0], detail: root("old-detail"),
  }, tracks);
  p.observeFact({
    type: "frames", track: "screen-2",
    roots: [root("new")], times: [100], detail: root("new-detail"),
  }, tracks);
  const old = p.snapshotForUtterance({ source: "screen", track: "screen", startMs: 10_000, endMs: 11_000, lookbackMs: 2_000 });
  const fresh = p.snapshotForUtterance({ source: "screen", track: "screen-2", startMs: 10_000, endMs: 11_000, lookbackMs: 2_000 });
  assert.deepEqual(old.observations.map((o) => o.track), ["screen"]);
  assert.deepEqual(fresh.observations.map((o) => o.track), ["screen-2"]);
  assert.equal(fresh.observations[0]!.roots[0]!.digest, root("new").digest);
});
