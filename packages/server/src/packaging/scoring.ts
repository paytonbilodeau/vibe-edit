import type { ImageTelemetry } from "./pixels.js";
import type { Brief, Format, ImageVersion } from "./brief.js";

/*! Adapted from Vibe Package. See pixels.ts for the MIT license. */
const GENERIC_PHRASES = [
  "unleash",
  "unlock",
  "delve",
  "leverage",
  "revolutionize",
  "game-changer",
  "game changer",
  "mindblowing",
  "mind-blowing",
  "ultimate guide",
  "everything you need to know",
  "synergy",
  "seamlessly",
  "elevate",
  "harness",
];

const STOP_WORDS = new Set([
  "the", "a", "an", "to", "of", "in", "on", "for", "with", "is", "are", "was", "were",
  "be", "been", "this", "that", "it", "you", "your", "my", "i", "we", "they", "how",
  "why", "what", "when", "from", "by", "at", "as", "into", "about", "not", "do", "does",
]);

const BIG_RE = /(\$[\d,.]+[kmb]?|\b\d+[kmb]\+?|\b\d+x\b|\b100%|\bmillion|\bbillion|\bthousand|\beverything|\bchanged\b|\bfull\b|\bcomplete\b|\bdouble|\btriple|\b10x\b|\b90%\b|\bforever\b|\bmost\b|\bbiggest\b)/i;
const EASY_RE = /(\bwithout\b|\bzero\b|\bno[- ]code\b|\bsimple\b|\beasy\b|\blaziest\b|\bfast\b|\bin\s+\d+\s*(min|minute|minutes|sec|seconds|hour|hours|day|days|step|steps)\b|\b1[- ]click\b|\bone\s+(prompt|trick|rule|habit|client|tool|system)\b|\bfree\b|\bbeginner|\bstep[- ]by[- ]step\b)/i;
const NEW_RE = /(\bnew\b|\b202[5-9]\b|\bactually\b|\bsecret\b|\btruth\b|\bwrong\b|\bbackwards\b|\bstill\b|\bchanged\b|\binstead\b|\bnobody\b|\bstop\b|\bdon'?t\b|\bnever\b|\bstrange\b|\bweird\b|\bhidden\b|\banti[- ]\w+|\bvs\.?\b|\breplaced\b|\bdead\b|\bover\b|\bmyth\b|\blie\b|\bscam\b)/i;
const SAFE_RE = /(\bi\s+(tested|tried|built|spent|analyzed|studied|made|quit|audited|tracked|gave|ran|watched|read|replaced)\b|\bproof\b|\breal\b|\bhonest\b|\bdata\b|\bstudy\b|\bscience\b|\bscientist\b|\bdoctor\b|\b\d+\s+(days|hours|months|years|videos|uploads|clients|tests|tools|tasks|apps)\b|\bstep[- ]by[- ]step\b|\bblueprint\b|\bsystem\b|\bsetup\b)/i;
const IDENTITY_RE = /(\bif you('re| are)\b|\bfor\s+(beginners|creators|founders|youtubers|solo|small|business|agencies|designers|developers|editors|coaches|students)\b|\bsmall\s+channel|\bbeginner|\bcreator|\bfounder|\bbusiness|\bviewer|\byour\b|\bpeople\s+(who|that)\b)/i;
const STAKES_RE = /(\bstop\b|\bavoid\b|\bmistake|\bkilling\b|\bwast(e|ing)\b|\bfail|\bruin|\bcost(s|ing)?\b|\blos(e|ing)\b|\bbefore\s+you\b|\bdanger|\bwarning|\bscam\b|\btrap\b|\bregret\b|\bawful\b|\bworst\b|\bproblem\b|\bnever\b|\bdon'?t\b|\bwhy\s+most\b)/i;
const CURIOSITY_RE = /(\bwhy\b|\bhere'?s\b|\bactually\b|\bsecret\b|\bstrange\b|\btruth\b|\bhappens\b|\bchanged\b|\bbackwards\b|\bnobody\b|\bwhat\s+really\b|\bthis\s+is\b|\bthe\s+real\b|\bwithout\b|\binstead\b|\buntil\b|\bnever\b|\bstop\b|\bdon'?t\b|\bhow\s+i\b|\bhow\s+everything\b|\b[?]$)/i;
const CONCRETE_RE = /(\$[\d,.]+|\b\d+(\.\d+)?[%kmbx]?\b|\b(ai|camera|microphone|podcast|youtube|shorts|reels|tiktok)\b)/i;
const TIMID_BORING_RE = /^(how to use|introduction to|overview of|my thoughts on|tips for|a (?:practical )?guide to|a different way to|talking about|update on|should you be using|everything you need to know about)\b/i;

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}$%'\s-]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
}

// Keep units and currency. A script is a plan, so only supplied proof can clear a numeric warning.
function figures(value: string) {
  return value.toLowerCase().match(/[+-]?[$€£]?\d+(?:[,.]\d+)*(?:%|[kmbx]\b|[ -]?(?:secs?|seconds?|mins?|minutes?|hrs?|hours?|days?|weeks?|months?|years?)\b)?/gu) ?? [];
}

function unsupported(value: string, proof: string) {
  const evidence = new Set(figures(proof));
  return [...new Set(figures(value).filter(n => !evidence.has(n)))];
}

function titleCheck(title: string, brief: Brief, vertical: boolean, opening: string) {
  const words = title.split(/\s+/);
  const chars = [...title];
  const limit = vertical ? 38 : 58;
  const findings: string[] = [];
  const fixes: string[] = [];
  const proof = brief.proof ?? "";
  const unconfirmed = unsupported(title, proof);
  const tokens = tokenize(title);
  const context = new Set(tokenize([brief.topic, proof, brief.script].join(" ")));
  const match = tokens.filter(t => context.has(t)).length / Math.max(1, tokens.length);
  let points = 6;
  function signal(value: number, reason: string) {
    points += value;
    findings.push(reason);
  }
  if (words.length >= 3 && chars.length <= limit) signal(5, "Fits the main preview.");
  if (chars.length > limit) {
    signal(chars.length > limit + 14 ? -4 : -1, "The end may disappear on a phone.");
    fixes.push("Move the payoff into the first " + limit + " characters.");
  }
  if (SAFE_RE.test(title)) signal(5, "Uses the language of a test or example. Check the evidence.");
  if (unconfirmed.length) fixes.unshift("Verify or remove " + unconfirmed.join(", ") + ". These figures are absent from proof.");
  else if (/\d/.test(title)) signal(5, "The figures also appear in the supplied proof.");
  else if (CONCRETE_RE.test(title)) signal(2, "Names a recognizable topic.");
  if (NEW_RE.test(title) || CURIOSITY_RE.test(title)) signal(5, "The wording suggests a change or question.");
  if (EASY_RE.test(title)) signal(4, "Names a shortcut or a constraint.");
  if (STAKES_RE.test(title) || IDENTITY_RE.test(title)) signal(3, "Names a viewer or a problem.");
  if (/^(should|can|is|are|do|does|will)\b.*\?$/i.test(title)) {
    signal(-6, "A yes or no could answer the whole title.");
    fixes.push("Give the answer and leave the reason for the video.");
  }
  if (TIMID_BORING_RE.test(title) || GENERIC_PHRASES.some(w => title.toLowerCase().includes(w))) {
    signal(-7, "This opening could describe many videos.");
    fixes.push("Lead with the specific change or demonstration.");
  }
  if (words.filter(w => /^[A-Z]{4,}$/.test(w)).length > 2) signal(-3, "Several words compete for emphasis.");
  if (tokens.length && match < 0.25) fixes.push("Few shared terms with the brief. Check what the video promises.");
  const firstWords = tokenize(opening);
  if (tokens.length && firstWords.length >= 4 && !tokens.some(t => firstWords.includes(t))) {
    fixes.push("No shared keywords with the opening. Check that the first shot or line delivers the title.");
  }
  if (points < 15 && !fixes.length) fixes.push("Name the problem or result you can show.");
  return {
    title, characters: chars.length, points: clamp(points, 0, 30), unconfirmed, findings, fixes,
    preview: chars.length > limit ? chars.slice(0, limit - 1).join("").trimEnd() + "…" : title,
  };
}

function imageCheck(m: ImageTelemetry, vertical: boolean) {
  const { contrastRange, edgeDensity, wcagPeakContrast: ratio } = m;
  const fixes: string[] = [];
  const flat = contrastRange < 20 || ratio < 2.5;
  let points = 0;
  if (flat) fixes.push("Separate the subject from the background with light or shade.");
  else {
    points = contrastRange >= 55 ? 17 : contrastRange >= 35 ? 12 : 6;
    if (edgeDensity <= 28 && contrastRange >= 35 && ratio >= 3.5) points += 8;
    if (Math.min(m.darkFeedEdgeDiff, m.lightFeedEdgeDiff) >= 14) points += 3;
    if (m.peakSaturation >= 48 && m.loudestColorQuadrant !== "bottom-right") points += 2;
    if (contrastRange < 35 || ratio < 4.5) fixes.push("Increase contrast. Check any lettering separately.");
    if (edgeDensity > 28) fixes.push("Check for clutter at phone size. Simplify around the subject.");
    if (edgeDensity > 46) points = Math.min(points, 8);
  }
  const misframed = Math.abs(m.aspectRatio - (vertical ? 9 / 16 : 16 / 9)) > 0.08;
  const small = (vertical ? m.height : m.width) < 640;
  const large = !vertical && m.fileSizeBytes > 50 * 1024 * 1024;
  if (misframed) fixes.push(vertical ? "Reframe a copy to 9:16." : "Reframe a copy to 16:9.");
  if (small) fixes.push(vertical ? "Try a source at least 640 pixels high." : "Try a source at least 640 pixels wide.");
  if (large) fixes.push("Compress a copy below 50 MiB and check the current upload limit.");
  const overlayRisk = vertical ? m.shortsRisk : m.deadZoneRisk;
  if (overlayRisk > 26 || m.brightestQuadrant === "bottom-right") {
    fixes.push(vertical ? "Check the right buttons and bottom captions for overlap." : "Check the lower right under the timestamp.");
  }
  if (!vertical && m.topHalfWeight < 28) fixes.push("Look at the top half alone. Is the subject still clear?");
  const framing = clamp((small || large ? 0 : 16) - (misframed ? 5 : 0) + (overlayRisk <= 26 ? 3 : -3), 0, 20);
  const cap = small || large || points < 10 ? 45 : misframed || points < 15 ? 65 : 100;
  return { points, framing, overlayRisk, cap, fixes };
}

// Original familiarity, novelty and specificity calculation, used only for the title/image fit rubric.
function pairCheck(title: string, copy: string) {
  const combined = title + " " + copy;
  const label = tokenize(copy);
  const words = tokenize(title);
  const shared = label.filter(t => words.includes(t));
  const overlap = shared.length / Math.max(1, label.length);
  const count = copy ? copy.split(/\s+/).length : 0;
  let points = 11 + (count <= 4 ? 3 : count <= 6 ? 1 : -3);
  if (words.length && label.length) points += overlap >= 0.6 ? -4 : overlap === 0 ? 4 : 2;
  const familiarity = clamp((title.split(/\s+/).length >= 4 ? 62 : 35) + (IDENTITY_RE.test(title) ? 18 : 0)
    + (title.length >= 20 && title.length <= 72 ? 8 : 0), 15, 98);
  const novelty = clamp((NEW_RE.test(combined) ? 52 : 22) + (CURIOSITY_RE.test(title) ? 24 : 0)
    + (STAKES_RE.test(combined) ? 14 : 0) - (TIMID_BORING_RE.test(title) ? 28 : 0), 10, 98);
  const specificity = clamp((CONCRETE_RE.test(title) || /\d/.test(combined) ? 58 : 28)
    + (SAFE_RE.test(combined) ? 22 : 0) + (BIG_RE.test(combined) ? 14 : 0)
    - (GENERIC_PHRASES.some(w => title.toLowerCase().includes(w)) ? 22 : 0), 12, 98);
  if (Math.round(Math.cbrt(familiarity * novelty * specificity)) >= 62) points += 3;
  const fixes: string[] = [];
  if (count > 4) fixes.push("Try four words or fewer on the image.");
  if (overlap >= 0.6) fixes.push("The image repeats the title. Show a detail that adds evidence.");
  return { fit: clamp(points, 0, 20), shared, fixes };
}

const guidance: Record<Format, string> = {
  youtube: "Check the 16:9 thumbnail at phone size, including the lower-right timestamp.",
  shorts: "Check a real 9:16 frame in the Short. Leave room on the right and below for controls.",
  reels: "Check the 9:16 cover in a centered profile-grid crop too. Keep the subject clear of captions.",
  tiktok: "Check the 9:16 cover and first moving frame with sound off. Keep text clear of right-side controls.",
};

export function compare(brief: Brief, format: Format, ideas: string[], candidates: (ImageVersion & { variantId: string })[]) {
  const vertical = format !== "youtube";
  const opening = brief.hook || brief.script?.slice(0, 300) || "";
  const greeting = /welcome back to (my|the) channel|hey guys|what's up everyone/i.test(opening);
  const checks: string[] = [];
  if (!brief.proof) checks.push("No proof supplied. Treat outcomes as proposals.");
  if (!opening) checks.push("Draft an opening that demonstrates the promise.");
  if (greeting) checks.push("Lead with the result before the greeting.");
  if (!ideas.length) checks.push("Supply at least one title for a complete comparison.");
  if (!candidates.length) checks.push("Add a local image in this format to check the full package.");
  const hookClaims = unsupported(opening, brief.proof ?? "");
  if (hookClaims.length) checks.push("Check " + hookClaims.join(", ") + " in the opening against the evidence.");
  if (new Set(candidates.map(c => c.digest)).size < candidates.length) {
    checks.push("Some candidates contain identical image bytes. Keep their marks separate and check the supplied wording.");
  }
  if (candidates.some(c => c.source === "generated")) checks.push("Use generated imagery as illustration only.");
  const titles = ideas.map(t => titleCheck(t, brief, vertical, opening));
  const images = candidates.map(image => ({
    ...image, ...imageCheck(image.metrics, vertical),
    unconfirmed: unsupported(image.thumbnailText ?? "", brief.proof ?? ""),
  }));
  const pairs = titles.flatMap(t => images.map(image => {
    const { fit, shared, fixes } = pairCheck(t.title, image.thumbnailText ?? "");
    const framing = clamp(image.framing + (brief.proof ? 2 : 0) - (greeting ? 3 : 0), 0, 20);
    const cap = Math.min(image.cap, t.points < 12 ? 65 : 100);
    const blocked = t.unconfirmed.length > 0 || image.unconfirmed.length > 0;
    if (blocked) fixes.unshift("Check unsupported figures before comparing this pair.");
    if (image.thumbnailText === undefined) fixes.push("Confirm any words on the image. No text was supplied for overlap checks.");
    return {
      title: t.title, variantId: image.variantId, version: image.version, fit, shared, framing, cap, fixes,
      totalScore: blocked ? null : clamp(t.points + image.points + fit + framing, 0, cap),
    };
  })).sort((a, b) => (b.totalScore ?? -1) - (a.totalScore ?? -1));
  return {
    briefId: brief.briefId, revision: brief.revision, format, guidance: guidance[format],
    rubric: "English wording heuristics and first-frame measurements. Title 30, image 30, fit 20, framing and opening 20. Weak or misframed candidates cap totals. No audience prediction, OCR or fact checking.",
    checks, titles, images, pairs,
  };
}
