/** The API proxy refuses requests over 4.5 MB; this leaves room for the rest of the request. */
const MAX_CHARS = 4_000_000;

export const TOO_LARGE = 'This picture is too large to send. Please use a smaller one.';

/** Returns the picture as it is when it fits, otherwise a smaller JPEG copy of it. */
export async function fitForUpload(dataUrl: string): Promise<string> {
  if (dataUrl.length <= MAX_CHARS || /^data:(video|audio)\//.test(dataUrl)) return dataUrl;
  const image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error('This picture could not be read.'));
    image.src = dataUrl;
  });
  const canvas = document.createElement('canvas');
  for (let scale = 1; ; scale *= 0.75) {
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error(TOO_LARGE);
    // JPEG has no transparency; without this, clear areas turn black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const smaller = canvas.toDataURL('image/jpeg', 0.9);
    // A canvas the browser cannot hold comes back empty.
    if (!smaller.startsWith('data:image/')) throw new Error(TOO_LARGE);
    if (smaller.length <= MAX_CHARS || canvas.width <= 64) return smaller;
  }
}
