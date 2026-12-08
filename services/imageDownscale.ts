/**
 * Client-side image downscale for chat attachments (I3/H4).
 *
 * A 12MP phone photo is ~4MB of base64 — one of them blows the 4.5MB proxy
 * body cap, and every later turn re-sends it. Every attached image is reduced
 * to <=1568 px on its longest side as WebP/JPEG at ~0.85 before it is stored in
 * the conversation, so the stored history is always sendable.
 */

export const MAX_IMAGE_SIDE = 1568;
export const IMAGE_QUALITY = 0.85;

/** Longest side capped at `max`, aspect ratio kept. Pure: unit-tested. */
export const fitWithin = (width: number, height: number, max = MAX_IMAGE_SIDE): { width: number; height: number } => {
  const longest = Math.max(width, height);
  if (longest <= max || longest === 0) return { width, height };
  const scale = max / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
};

const readAsDataUrl = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });

const loadImage = (dataUrl: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode the image'));
    img.src = dataUrl;
  });

/**
 * Returns a data URL at <=MAX_IMAGE_SIDE. Any decode failure falls back to the
 * original data URL — never blocks the attach.
 */
export const downscaleImage = async (source: Blob | string): Promise<string> => {
  const original = typeof source === 'string' ? source : await readAsDataUrl(source);
  try {
    const img = await loadImage(original);
    const naturalWidth = img.naturalWidth || img.width;
    const naturalHeight = img.naturalHeight || img.height;
    const target = fitWithin(naturalWidth, naturalHeight);
    if (target.width === naturalWidth && target.height === naturalHeight) return original;

    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return original;
    ctx.drawImage(img, 0, 0, target.width, target.height);
    // WebP keeps alpha and is ~30% smaller; Safari without WebP export silently
    // returns PNG, which is larger but still safe.
    const webp = canvas.toDataURL('image/webp', IMAGE_QUALITY);
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
  } catch {
    return original;
  }
};

/** MIME type carried by a data URL, or the fallback when it is not one. */
export const dataUrlMime = (dataUrl: string, fallback: string): string =>
  dataUrl.startsWith('data:') ? dataUrl.slice(5, dataUrl.indexOf(';')) || fallback : fallback;
