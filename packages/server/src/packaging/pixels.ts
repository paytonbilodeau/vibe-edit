export interface ImageTelemetry {
  width: number;
  height: number;
  fileSizeBytes: number;
  aspectRatio: number;
  contrastRange: number; // 0..100 luminance dynamic range (p95 - p05)
  meanLuminance: number; // 0..255
  edgeDensity: number; // 0..100 clutter proxy
  shortsRisk: number;
  deadZoneRisk: number; // 0..100 edge/contrast inside bottom-right timestamp box
  darkFeedEdgeDiff: number; // 0..100 separation from YouTube #0F0F0F
  lightFeedEdgeDiff: number; // 0..100 separation from YouTube #FFFFFF
  loudestColorQuadrant: "top-left" | "top-right" | "bottom-left" | "bottom-right" | "center";
  meanSaturation: number; // 0..100
  peakSaturation: number; // 0..100
  wcagPeakContrast: number; // WCAG 2.1 p95/p05 luminance contrast ratio (1.0..21.0)
  dominantHueSepDeg: number | null; // 0..180 deg color-wheel separation between top 2 hue clusters
  colorHarmony: "complementary" | "triadic" | "analogous" | "monochrome";
  brightestQuadrant: "top-left" | "top-right" | "bottom-left" | "bottom-right" | "center";
  topHalfWeight: number; // 0..100 share of visual edge activity in the upper 50% (TV below-the-fold peek check)
}

/*!
 * Adapted from Vibe Package (packages/shared/src/pixels.ts and scoring.ts).
 * MIT License
 *
 * Copyright (c) 2026 Payton Bilodeau
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const clamp = (v: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, v)));

export function sampleSize(width: number, height: number) {
  return width < height ? [90, 160] : [160, 90];
}

// Measure a phone-size RGBA sample with the original image dimensions.
export function measurePixels(
  data: Uint8Array | Uint8ClampedArray, w: number, h: number, fileSizeBytes: number
): ImageTelemetry {
  const [sw, sh] = sampleSize(w, h);
  if (data.length !== sw * sh * 4 || !w || !h) throw new Error("Invalid image dimensions.");
  const lum = new Float32Array(sw * sh);
  const relLum = new Float32Array(sw * sh);
  const sat = new Float32Array(sw * sh);
  const hueBins = new Float32Array(36);
  let chromaticCount = 0;
  let lumSum = 0;
  let satSum = 0;
  let maxSat = 0;

  const linSrgb = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };

  for (let i = 0; i < sw * sh; i++) {
    const alpha = data[i * 4 + 3] / 255;
    const r = data[i * 4] * alpha;
    const g = data[i * 4 + 1] * alpha;
    const b = data[i * 4 + 2] * alpha;
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lum[i] = y;
    relLum[i] = 0.2126 * linSrgb(r) + 0.7152 * linSrgb(g) + 0.0722 * linSrgb(b);
    lumSum += y;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const delta = mx - mn;
    const s = mx === 0 ? 0 : (delta / mx) * 100;
    sat[i] = s;
    satSum += s;
    if (s > maxSat) maxSat = s;

    if (s >= 22 && mx >= 32 && mn <= 235 && delta > 0) {
      chromaticCount++;
      let hDeg = 0;
      if (mx === r) hDeg = ((g - b) / delta) % 6;
      else if (mx === g) hDeg = (b - r) / delta + 2;
      else hDeg = (r - g) / delta + 4;
      hDeg = (hDeg * 60 + 360) % 360;
      const bin = Math.min(35, Math.floor(hDeg / 10));
      hueBins[bin] += s;
    }
  }

  const sortedLum = Float32Array.from(lum).sort();
  const p05 = sortedLum[Math.floor(sortedLum.length * 0.05)];
  const p90 = sortedLum[Math.floor(sortedLum.length * 0.90)];
  const p95 = sortedLum[Math.floor(sortedLum.length * 0.95)];
  const contrastRange = clamp(((p95 - p05) / 255) * 100, 0, 100);
  const meanLuminance = Math.round(lumSum / (sw * sh));

  const sortedRelLum = Float32Array.from(relLum).sort();
  const relP05 = sortedRelLum[Math.floor(sortedRelLum.length * 0.05)];
  const relP95 = sortedRelLum[Math.floor(sortedRelLum.length * 0.95)];
  const wcagPeakContrast = Math.round(((relP95 + 0.05) / (relP05 + 0.05)) * 10) / 10;

  let colorHarmony: ImageTelemetry["colorHarmony"] = "monochrome";
  let dominantHueSepDeg = null;
  if (chromaticCount / (sw * sh) >= 0.06) {
    let primaryBin = 0;
    for (let b = 1; b < 36; b++) {
      if (hueBins[b] > hueBins[primaryBin]) primaryBin = b;
    }
    const primaryWt = hueBins[primaryBin];
    const findSecondary = (minBins: number) => {
      let bestBin = -1;
      let bestWt = 0;
      for (let b = 0; b < 36; b++) {
        const dist = Math.min(Math.abs(b - primaryBin), 36 - Math.abs(b - primaryBin));
        if (dist >= minBins && hueBins[b] >= primaryWt * 0.15 && hueBins[b] > bestWt) {
          bestWt = hueBins[b];
          bestBin = b;
        }
      }
      return bestBin;
    };
    const distantBin = findSecondary(5);
    const secBin = distantBin >= 0 ? distantBin : findSecondary(2);
    if (secBin >= 0) {
      const dist = Math.min(Math.abs(secBin - primaryBin), 36 - Math.abs(secBin - primaryBin));
      dominantHueSepDeg = dist * 10;
      colorHarmony = dominantHueSepDeg >= 135 ? "complementary" : dominantHueSepDeg >= 80 ? "triadic" : "analogous";
    } else {
      dominantHueSepDeg = 0;
      colorHarmony = "analogous";
    }
  }

  let edgeTotal = 0;
  let topHalfEdge = 0;
  let dzEdge = 0;
  let dzCount = 0;
  let shortsEdge = 0;
  let shortsCount = 0;
  const dzX = Math.floor(sw * 0.76);
  const dzY = Math.floor(sh * 0.8);
  const midY = sh / 2;

  for (let y = 1; y < sh - 1; y++) {
    for (let x = 1; x < sw - 1; x++) {
      const idx = y * sw + x;
      const gx = Math.abs(lum[idx + 1] - lum[idx - 1]);
      const gy = Math.abs(lum[idx + sw] - lum[idx - sw]);
      const mag = gx + gy;
      edgeTotal += mag;
      if (y < midY) topHalfEdge += mag;
      if (x >= sw * 0.82 || y >= sh * 0.78) {
        shortsEdge += mag;
        shortsCount++;
      }
      if (x >= dzX && y >= dzY) {
        dzEdge += mag;
        dzCount++;
      }
    }
  }
  const edgeDensity = clamp((edgeTotal / ((sw - 2) * (sh - 2))) * 1.4, 0, 100);
  const topHalfWeight = edgeTotal > 0 ? clamp((topHalfEdge / edgeTotal) * 100, 0, 100) : 50;
  const deadZoneRisk = clamp((dzEdge / Math.max(1, dzCount)) * 1.65, 0, 100);

  // Border separation vs YouTube dark (#0F0F0F = 15) and light (#FFFFFF = 255)
  let borderLum = 0;
  let borderCount = 0;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      if (x < 5 || x >= sw - 5 || y < 5 || y >= sh - 5) {
        borderLum += lum[y * sw + x];
        borderCount++;
      }
    }
  }
  const avgBorder = borderLum / Math.max(1, borderCount);
  const darkFeedEdgeDiff = clamp((Math.abs(avgBorder - 15) / 240) * 100, 0, 100);
  const lightFeedEdgeDiff = clamp((Math.abs(255 - avgBorder) / 240) * 100, 0, 100);

  // Loudest color saliency center of mass
  const sortedSat = Float32Array.from(sat).sort();
  const satThresh = Math.max(35, sortedSat[Math.floor(sortedSat.length * 0.86)]);
  let sx = 0;
  let sy = 0;
  let swgt = 0;
  let bx = 0;
  let by = 0;
  let bwgt = 0;
  const brightThresh = Math.max(150, p90);

  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const i = y * sw + x;
      const s = sat[i];
      const l = lum[i];
      const score = s * (l > 30 ? 1 : 0.35);
      if (s >= satThresh && l > 30) {
        sx += x * score;
        sy += y * score;
        swgt += score;
      }
      if (l >= brightThresh) {
        bx += x * l;
        by += y * l;
        bwgt += l;
      }
    }
  }
  const toQuad = (wsum: number, sumX: number, sumY: number): ImageTelemetry["loudestColorQuadrant"] => {
    if (wsum <= 0) return "center";
    const cx = sumX / wsum / sw;
    const cy = sumY / wsum / sh;
    if (cx > 0.34 && cx < 0.66 && cy > 0.32 && cy < 0.68) return "center";
    return `${cy < 0.5 ? "top" : "bottom"}-${cx < 0.5 ? "left" : "right"}`;
  };
  const loudestColorQuadrant = toQuad(swgt, sx, sy);
  const brightestQuadrant = toQuad(bwgt, bx, by);

  return {
    shortsRisk: clamp((shortsEdge / shortsCount) * 1.65, 0, 100),
    width: w,
    height: h,
    fileSizeBytes,
    aspectRatio: w / h,
    contrastRange,
    meanLuminance,
    edgeDensity,
    deadZoneRisk,
    darkFeedEdgeDiff,
    lightFeedEdgeDiff,
    loudestColorQuadrant,
    brightestQuadrant,
    topHalfWeight,
    wcagPeakContrast,
    dominantHueSepDeg,
    colorHarmony,
    meanSaturation: Math.round(satSum / (sw * sh)),
    peakSaturation: Math.round(maxSat),
  };
}
