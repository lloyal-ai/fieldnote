/**
 * SPIKE (2026-12-04; provisional): what a sub-agent of a call is told when it is started. It is not on the call and
 * has heard nothing said there, so a file the reader shared in the chat reaches it only if its own prompt lists it,
 * as each source lists what it reads: a document is then named to its tools by the title it is listed under.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Ability } from "@lloyal-labs/rig";
import type { Attachment } from "@lloyal-labs/media";
import { taskPrompt } from "../../src/harness/meeting.js";

const paper = { digest: "sha256:" + "a".repeat(64), mediaType: "application/vnd.oci.image.manifest.v1+json", size: 1 } as Attachment;

/** A source that reads documents, as the documents ability lists them: one line per root it is given. */
const documents = {
  manifest: { name: "documents", protocol: { name: "document_research", tools: ["search_documents", "read_document"], useWhen: "reading the documents attached" } },
  source: { promptData: (roots: readonly Attachment[] = []) => ({ toc: roots.map(() => "Fixture Paper — 1 page").join("\n") }) },
} as unknown as Ability;

test("a sub-agent started after a file was shared is told the file, as the source that reads it lists it", () => {
  const prompt = taskPrompt([documents], [paper], "report");
  assert.match(prompt, /# document_research — available files\nFixture Paper — 1 page/);
});

test("with nothing shared, a sub-agent is told no files", () => {
  assert.doesNotMatch(taskPrompt([documents], [], "report"), /available files/);
});
