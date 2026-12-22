import assert from "node:assert/strict";
import { test } from "node:test";
import { compare } from "../packaging/scoring.js";
import { measurePixels } from "../packaging/pixels.js";
import type { Brief } from "../packaging/brief.js";

const brief: Brief = {
  topic: "Testing a battery", titles: [], formats: ["youtube", "shorts"], updatedAt: "",
  briefId: "sample", revision: 1, variants: [],
};

// A high-contrast, low-detail subject in the middle of an otherwise dark image.
const rgba = Buffer.alloc(160 * 90 * 4, 255);
for (let i = 0; i < 160 * 90; i++) {
  if (i % 160 < 55 || i % 160 > 105) rgba.fill(24, i * 4, i * 4 + 3);
}
const metrics = measurePixels(rgba, 1280, 720, 4096);
const candidate = {
  version: 1, variantId: "subject", source: "provided" as const,
  digest: "sample", filePath: "subject.png", thumbnailText: "", metrics,
};

test("complete scores use measured contrast, detail, the correct overlay zone and a framing cap", () => {
  const titles = ["How I tested a new battery without a charger"];
  const wide = compare(brief, "youtube", titles, [candidate]);
  const tall = compare(brief, "shorts", titles, [candidate]);
  assert.ok(metrics.wcagPeakContrast > 10 && metrics.edgeDensity < 28);
  assert.equal(wide.images[0].overlayRisk, metrics.deadZoneRisk);
  assert.equal(tall.images[0].overlayRisk, metrics.shortsRisk);
  assert.ok(wide.pairs[0].totalScore! > 65);
  assert.ok(tall.pairs[0].totalScore! <= 65);
  assert.match(tall.images[0].fixes.join(" "), /9:16/);
  assert.match(tall.titles[0].preview, /…$/);
  assert.equal(wide.titles[0].preview, titles[0]);
  const small = compare(brief, "youtube", titles, [{ ...candidate, metrics: { ...metrics, width: 320, height: 180 } }]);
  assert.ok(small.pairs[0].totalScore! <= 45);
  assert.match(small.images[0].fixes.join(" "), /640/);
  assert.deepEqual(compare(brief, "youtube", [], [candidate]).pairs, []);
});

test("a planned script cannot validate figures and a percentage is different from a count", () => {
  const draft = { ...brief, proof: "The test took 4 hours and 15 batteries.", script: "Sales rose 15% in 4 days." };
  const result = compare(draft, "youtube", ["4 days", "4 hours", "15%", "$15"], [candidate]);
  assert.deepEqual(result.titles.map(t => t.unconfirmed), [["4 days"], [], ["15%"], ["$15"]]);
  assert.equal(result.pairs.filter(p => p.totalScore !== null).length, 1);
  assert.match(result.checks.join(" "), /15%.*4 days/);
  assert.ok(result.titles.every(t => t.points >= 0 && t.points <= 30));
});
