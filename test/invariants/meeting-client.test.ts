/**
 * SPIKE (2026-12-03; provisional): what a meeting client derives from a call before it draws it. Captions are lines
 * by speaker, as its chat shows them, and a gallery is as square as it can be.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { captionLines, galleryOf, type CaptionLine } from "../../src/ui/parts/meeting-client.js";

const said = (id: string, participant: string, text: string, final = true): CaptionLine => ({ id, participant, text, final });

test("what one participant says before another speaks is one line, however many pieces it was captioned in", () => {
  const lines = captionLines([
    said("1", "agent", "I'll look that up."),
    said("2", "agent", "Give me a moment."),
    said("3", "user", "Thanks"),
    said("4", "agent", "Here it is."),
  ]);
  assert.deepEqual(lines.map((line) => [line.participant, line.text]), [
    ["agent", "I'll look that up. Give me a moment."],
    ["user", "Thanks"],
    ["agent", "Here it is."],
  ]);
  // A line keeps the id of its first piece, so it keeps its place as it grows.
  assert.equal(lines[0]!.id, "1");
});

test("a line stands once its last piece does, and a blank piece changes nothing", () => {
  const saying = captionLines([said("1", "user", "so what I", true), said("2", "user", "wanted to say", false), said("3", "user", "  ", true)]);
  assert.equal(saying.length, 1);
  assert.equal(saying[0]!.text, "so what I wanted to say");
  assert.equal(saying[0]!.final, false);
  assert.equal(captionLines([said("1", "user", "so what I", true), said("2", "user", "wanted to say", true)])[0]!.final, true);
  assert.deepEqual(captionLines([said("1", "agent", " ", true)]), []);
});

test("what is handed over stays with the line it was handed over in, even with no words, and a line gathers all of it", () => {
  const doc = { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${"d".repeat(64)}`, size: 9 } as never;
  const pic = { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: `sha256:${"e".repeat(64)}`, size: 9 } as never;
  const lines = captionLines([
    { ...said("1", "user", "take a look"), attachments: [doc] },
    { ...said("2", "user", ""), attachments: [pic] },
    said("3", "agent", "On it."),
  ]);
  assert.deepEqual(lines.map((line) => [line.participant, line.text, line.attachments?.length ?? 0]), [["user", "take a look", 2], ["agent", "On it.", 0]]);
  assert.deepEqual(captionLines([{ ...said("1", "user", " "), attachments: [doc] }]).map((line) => line.text), [""]);
});

test("a gallery is as square as it can be, never taller than wide", () => {
  assert.deepEqual(galleryOf(1), { columns: 1, rows: 1 });
  assert.deepEqual(galleryOf(2), { columns: 2, rows: 1 });
  assert.deepEqual(galleryOf(3), { columns: 2, rows: 2 });
  assert.deepEqual(galleryOf(4), { columns: 2, rows: 2 });
  assert.deepEqual(galleryOf(5), { columns: 3, rows: 2 });
  assert.deepEqual(galleryOf(25), { columns: 5, rows: 5 });
});
