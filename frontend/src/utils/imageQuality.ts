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
 * Applies a 3x3 Gaussian Luminance Unsharp-Mask clarity filter directly onto a canvas.
 * Sharpens text, barcodes, and book details evenly in all directions (including diagonals)
 * while preserving clean color channels (no chroma noise speckles) and clamping halos.
 * @param canvas Target canvas containing the captured photo
 * @param amount Clarity strength from 0 to 100 (0 = no-op)
 */
export function applySharpnessBoost(canvas: HTMLCanvasElement, amount: number): void {
  if (!amount || amount <= 0) return;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  if (w < 3 || h < 3) return;

  const normalized = Math.min(1, Math.max(0, amount / 100));
  // Fixed-point strength (0..2.1x) tuned for crisp document/book text without harsh ringing
  const strengthFixed = Math.round(normalized * 2.1 * 256);
  // Subtle noise-coring threshold prevents amplifying flat-paper sensor grain
  const coringThreshold = 2;
  // Clamp per-pixel luminance delta to eliminate white/black halo ringing around bold text
  const maxDelta = Math.round(28 + normalized * 34);

  const imgData = ctx.getImageData(0, 0, w, h);
  const src = imgData.data;
  const pixelCount = w * h;

  // 1. Precompute integer luminance buffer (Rec. 601: 0.299R + 0.587G + 0.114B)
  const luma = new Uint8Array(pixelCount);
  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    luma[p] = (77 * src[i] + 150 * src[i + 1] + 29 * src[i + 2] + 128) >> 8;
  }

  // 2. Apply isotropic 3x3 Gaussian unsharp mask to luminance and add delta equally to RGB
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

  ctx.putImageData(imgData, 0, 0);
}

