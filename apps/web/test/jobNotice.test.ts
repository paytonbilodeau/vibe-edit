import test from "node:test";
import assert from "node:assert/strict";
import { jobNotice } from "../src/friendly.ts";

test("a finished job is named in words a creator uses", () => {
  assert.equal(jobNotice("apply_cut_feedback", "succeeded"), "Cut render done.");
  assert.equal(jobNotice("apply_cut_feedback", "failed"), "Cut render failed.");
  assert.equal(jobNotice("first_cut", "succeeded"), "First cut done.");
  assert.equal(jobNotice("master_audio_color", "succeeded"), "Sound and color master done.");
  assert.equal(jobNotice("render_plan", "failed"), "Edit render failed.");
  assert.equal(jobNotice("export_nle", "succeeded"), "Export done.");
});

test("no job kind shows its internal name", () => {
  const kinds = ["first_cut", "apply_cut_feedback", "master_audio_color", "plan_beats", "render_motion", "export_nle",
    "setup_tool", "agent_run", "video_op", "color_op", "audio_op", "inspect", "render_plan", "import_media",
    "generate_media", "analysis"];
  for (const kind of kinds) {
    const text = jobNotice(kind, "succeeded");
    assert.match(text, /^[A-Z][a-z]+( [a-z]+)* done\.$/, kind);
    assert.doesNotMatch(text, /_|\bnle\b|\bop\b|\btool\b|feedback|audio color/i, kind);
  }
  // A kind added later still reads as a sentence.
  assert.equal(jobNotice("something_new", "failed"), "Job failed.");
});
