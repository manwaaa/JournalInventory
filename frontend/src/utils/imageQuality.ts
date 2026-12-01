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
 * Applies a subtle 3x3 unsharp-mask clarity filter directly onto a canvas.
 * Useful for making small journal text and barcodes crisp on document cameras.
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

  // Map 0..100 slider to a controlled sharpening weight (0..1.35) to keep text crisp without heavy halos
  const mix = Math.min(1.35, Math.max(0, amount / 100) * 1.35);
  const mixFixed = Math.round(mix * 256);
  const imgData = ctx.getImageData(0, 0, w, h);
  const src = imgData.data;
  const out = new Uint8ClampedArray(src.length);

  const rowStride = w * 4;
  // Copy top & bottom border rows untouched
  out.set(src.subarray(0, rowStride), 0);
  out.set(src.subarray((h - 1) * rowStride), (h - 1) * rowStride);

  for (let y = 1; y < h - 1; y++) {
    const row = y * rowStride;
    // Copy left & right edge pixels untouched
    out[row] = src[row];
    out[row + 1] = src[row + 1];
    out[row + 2] = src[row + 2];
    out[row + 3] = src[row + 3];

    const rightEdge = row + (w - 1) * 4;
    out[rightEdge] = src[rightEdge];
    out[rightEdge + 1] = src[rightEdge + 1];
    out[rightEdge + 2] = src[rightEdge + 2];
    out[rightEdge + 3] = src[rightEdge + 3];

    for (let x = 1; x < w - 1; x++) {
      const idx = row + x * 4;
      const top = idx - rowStride;
      const bot = idx + rowStride;
      const left = idx - 4;
      const right = idx + 4;

      const rC = src[idx];
      const rAvg = (src[top] + src[bot] + src[left] + src[right]) >> 2;
      const rVal = rC + ((mixFixed * (rC - rAvg)) >> 8);
      out[idx] = rVal < 0 ? 0 : rVal > 255 ? 255 : rVal;

      const gC = src[idx + 1];
      const gAvg = (src[top + 1] + src[bot + 1] + src[left + 1] + src[right + 1]) >> 2;
      const gVal = gC + ((mixFixed * (gC - gAvg)) >> 8);
      out[idx + 1] = gVal < 0 ? 0 : gVal > 255 ? 255 : gVal;

      const bC = src[idx + 2];
      const bAvg = (src[top + 2] + src[bot + 2] + src[left + 2] + src[right + 2]) >> 2;
      const bVal = bC + ((mixFixed * (bC - bAvg)) >> 8);
      out[idx + 2] = bVal < 0 ? 0 : bVal > 255 ? 255 : bVal;

      out[idx + 3] = src[idx + 3];
    }
  }

  imgData.data.set(out);
  ctx.putImageData(imgData, 0, 0);
}

