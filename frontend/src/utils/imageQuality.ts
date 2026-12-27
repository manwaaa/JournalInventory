/**
 * Computes sharpness score using Laplacian Variance on an HTMLCanvasElement.
 * Returns a score roughly between 0 and 100+ (higher is sharper).
 * Typically:
 *  - < 25: Very blurry (motion blur / unfocused)
 *  - 25 - 50: Borderline acceptable
 *  - > 50: Sharp and clear
 */
export function calculateSharpnessScore(canvas: HTMLCanvasElement): number {
  try {
    // Create downscaled canvas for fast processing (320px wide)
    const targetWidth = 320;
    const targetHeight = Math.round((canvas.height / canvas.width) * targetWidth);

    const offscreen = document.createElement('canvas');
    offscreen.width = targetWidth;
    offscreen.height = targetHeight;
    const ctx = offscreen.getContext('2d', { willReadFrequently: true });
    if (!ctx) return 100; // Fallback to safe score if context fails

    ctx.drawImage(canvas, 0, 0, targetWidth, targetHeight);
    const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    const data = imgData.data;

    // Convert to grayscale matrix
    const gray = new Float32Array(targetWidth * targetHeight);
    for (let i = 0, j = 0; i < data.length; i += 4, j++) {
      // Luminance: 0.299 R + 0.587 G + 0.114 B
      gray[j] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }

    // Apply discrete 3x3 Laplacian operator kernel:
    // [  0,  1,  0 ]
    // [  1, -4,  1 ]
    // [  0,  1,  0 ]
    let sum = 0;
    let sumSq = 0;
    let count = 0;

    for (let y = 1; y < targetHeight - 1; y++) {
      const rowOffset = y * targetWidth;
      const prevRow = (y - 1) * targetWidth;
      const nextRow = (y + 1) * targetWidth;

      for (let x = 1; x < targetWidth - 1; x++) {
        const laplacian =
          gray[prevRow + x] +
          gray[nextRow + x] +
          gray[rowOffset + (x - 1)] +
          gray[rowOffset + (x + 1)] -
          4 * gray[rowOffset + x];

        sum += laplacian;
        sumSq += laplacian * laplacian;
        count++;
      }
    }

    if (count === 0) return 100;

    const mean = sum / count;
    const variance = (sumSq / count) - (mean * mean);

    return Math.max(0, Math.round(variance));
  } catch (err) {
    console.warn('Sharpness calculation failed:', err);
    return 100;
  }
}

/**
 * Checks whether an image is considered blurry based on a threshold
 */
export function isImageBlurry(sharpnessScore: number, threshold: number = 28): boolean {
  return sharpnessScore < threshold;
}

/**
 * Applies a resolution-aware Gaussian Luminance Unsharp-Mask clarity filter directly onto a canvas.
 * Uses a 5x5 separable Gaussian kernel on high-MP captures (>= 2400px wide) so printed letter strokes
 * and barcodes sharpen crisply without amplifying single-pixel sensor grain, and a 3x3 kernel on smaller frames.
 * @param canvas Target canvas containing the captured photo
 * @param amount Clarity strength from 0 to 100 (0 = no-op)
 */
export function applySharpnessBoost(canvas: HTMLCanvasElement, amount: number): void {
  if (!amount || amount <= 0) return;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  if (w < 5 || h < 5) return;

  const normalized = Math.min(1, Math.max(0, amount / 100));
  // Fixed-point strength (0..2.4x) tuned for crisp document/book text without harsh ringing
  const strengthFixed = Math.round(normalized * 2.4 * 256);
  // Subtle noise-coring threshold prevents amplifying flat-paper sensor grain
  const coringThreshold = w >= 2400 ? 3 : 2;
  // Clamp per-pixel luminance delta to eliminate white/black halo ringing around bold text
  const maxDelta = Math.round(30 + normalized * 38);

  const imgData = ctx.getImageData(0, 0, w, h);
  const src = imgData.data;
  const pixelCount = w * h;

  // 1. Precompute integer luminance buffer (Rec. 601: 0.299R + 0.587G + 0.114B)
  const luma = new Uint8Array(pixelCount);
  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    luma[p] = (77 * src[i] + 150 * src[i + 1] + 29 * src[i + 2] + 128) >> 8;
  }

  // 2. Apply luminance unsharp mask
  if (w >= 2400) {
    // Separable 5x5 Gaussian blur ([1, 4, 6, 4, 1] / 16) ideal for 5MP–19.5MP document text strokes
    const horiz = new Uint8Array(pixelCount);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      horiz[row] = luma[row];
      horiz[row + 1] = luma[row + 1];
      horiz[row + w - 2] = luma[row + w - 2];
      horiz[row + w - 1] = luma[row + w - 1];
      for (let x = 2; x < w - 2; x++) {
        const idx = row + x;
        horiz[idx] =
          (luma[idx - 2] +
            (luma[idx - 1] << 2) +
            luma[idx] * 6 +
            (luma[idx + 1] << 2) +
            luma[idx + 2] +
            8) >>
          4;
      }
    }

    const w2 = w << 1;
    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const p = row + x;
        const blur =
          (horiz[p - w2] +
            (horiz[p - w] << 2) +
            horiz[p] * 6 +
            (horiz[p + w] << 2) +
            horiz[p + w2] +
            8) >>
          4;

        const diff = luma[p] - blur;
        if (diff >= -coringThreshold && diff <= coringThreshold) {
          continue;
        }

        const effectiveDiff = diff > 0 ? diff - coringThreshold : diff + coringThreshold;
        let delta = (strengthFixed * effectiveDiff) >> 8;
        if (delta > maxDelta) delta = maxDelta;
        else if (delta < -maxDelta) delta = -maxDelta;

        const idx = p << 2;
        const r = src[idx] + delta;
        const g = src[idx + 1] + delta;
        const b = src[idx + 2] + delta;

        src[idx] = r < 0 ? 0 : r > 255 ? 255 : r;
        src[idx + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
        src[idx + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      }
    }
  } else {
    // 3x3 Gaussian unsharp mask for standard resolutions (< 2400px wide)
    for (let y = 1; y < h - 1; y++) {
      const rowOffset = y * w;
      const prevRow = rowOffset - w;
      const nextRow = rowOffset + w;

      for (let x = 1; x < w - 1; x++) {
        const p = rowOffset + x;
        const pPrev = prevRow + x;
        const pNext = nextRow + x;

        const center = luma[p];
        const blur =
          (luma[pPrev - 1] +
            (luma[pPrev] << 1) +
            luma[pPrev + 1] +
            (luma[p - 1] << 1) +
            (center << 2) +
            (luma[p + 1] << 1) +
            luma[pNext - 1] +
            (luma[pNext] << 1) +
            luma[pNext + 1] +
            8) >>
          4;

        const diff = center - blur;
        if (diff >= -coringThreshold && diff <= coringThreshold) {
          continue;
        }

        const effectiveDiff = diff > 0 ? diff - coringThreshold : diff + coringThreshold;
        let delta = (strengthFixed * effectiveDiff) >> 8;
        if (delta > maxDelta) delta = maxDelta;
        else if (delta < -maxDelta) delta = -maxDelta;

        const idx = p << 2;
        const r = src[idx] + delta;
        const g = src[idx + 1] + delta;
        const b = src[idx + 2] + delta;

        src[idx] = r < 0 ? 0 : r > 255 ? 255 : r;
        src[idx + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
        src[idx + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

export interface PillarboxCropResult {
  hasBars: boolean;
  leftFrac: number;
  rightFrac: number;
  barFrac: number;
  scale: number;
  edgeLit: boolean;
}

const NO_PILLARBOX: PillarboxCropResult = {
  hasBars: false,
  leftFrac: 0,
  rightFrac: 0,
  barFrac: 0,
  scale: 1,
  edgeLit: false
};

/**
 * Detects genuine, symmetric pure-black pillarbox bars baked into a camera frame
 * (common on CZUR / Sunplus 04fc:6333 cameras outputting 4:3 sensor frames padded
 * inside a 16:9 3072×1728 or 1920×1080 stream).
 */
export function detectPillarboxCrop(
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
  reusableCanvas?: HTMLCanvasElement
): PillarboxCropResult {
  if (!source || srcWidth < 64 || srcHeight < 64) {
    return NO_PILLARBOX;
  }

  try {
    const sampleW = 320;
    const sampleH = Math.max(48, Math.round((srcHeight / srcWidth) * sampleW));
    const canvas = reusableCanvas || document.createElement('canvas');
    if (canvas.width !== sampleW) canvas.width = sampleW;
    if (canvas.height !== sampleH) canvas.height = sampleH;

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return NO_PILLARBOX;

    ctx.drawImage(source, 0, 0, sampleW, sampleH);
    const data = ctx.getImageData(0, 0, sampleW, sampleH).data;

    // Sample 16 evenly spaced rows between 8% and 92% height (skips top/bottom housing edges)
    const rowCount = 16;
    const sampleRows: number[] = [];
    for (let i = 0; i < rowCount; i++) {
      const y = Math.round(sampleH * (0.08 + (0.84 * i) / (rowCount - 1)));
      sampleRows.push(Math.min(sampleH - 1, Math.max(0, y)));
    }

    const isColumnBlack = (x: number): boolean => {
      let darkPixels = 0;
      let lumaSum = 0;
      for (let i = 0; i < rowCount; i++) {
        const idx = (sampleRows[i] * sampleW + x) << 2;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const maxCh = r > g ? (r > b ? r : b) : (g > b ? g : b);
        if (maxCh <= 18) darkPixels++;
        lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
      }
      return darkPixels >= rowCount - 1 && lumaSum / rowCount <= 8;
    };

    const getRegionMeanLuma = (xStart: number, xEnd: number): number => {
      const clampedStart = Math.max(0, Math.min(sampleW - 1, xStart));
      const clampedEnd = Math.max(clampedStart, Math.min(sampleW - 1, xEnd));
      let sum = 0;
      let count = 0;
      for (let x = clampedStart; x <= clampedEnd; x++) {
        for (let i = 0; i < rowCount; i++) {
          const idx = (sampleRows[i] * sampleW + x) << 2;
          sum += 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          count++;
        }
      }
      return count > 0 ? sum / count : 0;
    };

    // Detect if outer 3% strips on both sides are clearly lit (indicates true full-frame video)
    const outerSpan = Math.max(4, Math.floor(sampleW * 0.03));
    const outerLeftLuma = getRegionMeanLuma(0, outerSpan - 1);
    const outerRightLuma = getRegionMeanLuma(sampleW - outerSpan, sampleW - 1);
    const edgeLit = outerLeftLuma >= 22 || outerRightLuma >= 22;

    const maxBarCols = Math.floor(sampleW * 0.25);

    let leftCols = 0;
    while (leftCols < maxBarCols && isColumnBlack(leftCols)) {
      leftCols++;
    }

    let rightCols = 0;
    while (rightCols < maxBarCols && isColumnBlack(sampleW - 1 - rightCols)) {
      rightCols++;
    }

    const leftFrac = leftCols / sampleW;
    const rightFrac = rightCols / sampleW;

    // Require genuine bilateral bars (>= 3% each side) with close symmetry
    if (leftFrac < 0.03 || rightFrac < 0.03 || Math.abs(leftFrac - rightFrac) > 0.04) {
      return { ...NO_PILLARBOX, edgeLit };
    }

    // Require a clear brightness jump just inside both bars (avoids false crops in dark rooms)
    const innerLeftLuma = getRegionMeanLuma(leftCols + 2, leftCols + 6);
    const innerRightLuma = getRegionMeanLuma(sampleW - 1 - rightCols - 6, sampleW - 1 - rightCols - 2);
    if (innerLeftLuma < 28 || innerRightLuma < 28) {
      return { ...NO_PILLARBOX, edgeLit: false };
    }

    // Small safety margin (+0.5%) hides JPEG/MJPEG compression fringe right at the bar seam
    const rawMaxBar = Math.max(leftFrac, rightFrac);
    const barFrac = Math.min(0.26, rawMaxBar + 0.005);
    const scale = Math.min(1.85, 1 / Math.max(0.4, 1 - 2 * barFrac));

    return {
      hasBars: true,
      leftFrac,
      rightFrac,
      barFrac,
      scale,
      edgeLit: false
    };
  } catch {
    return NO_PILLARBOX;
  }
}

