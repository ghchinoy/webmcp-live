/**
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export function base64ToBlob(b64: string, mimeType: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

export async function imageSize(
  blob: Blob,
): Promise<{ width: number; height: number }> {
  const bmp = await createImageBitmap(blob);
  const size = { width: bmp.width, height: bmp.height };
  bmp.close();
  return size;
}

/**
 * Decodes dimensions for multiple image blobs concurrently with a bounded
 * worker limit, returning `{ width, height }` in the exact input order.
 */
export async function decodeImageSizes(
  blobs: readonly Blob[],
  concurrency = 4,
): Promise<{ width: number; height: number }[]> {
  if (!blobs.length) return [];
  const limit = Math.min(
    Math.max(1, Math.floor(concurrency) || 1),
    blobs.length,
  );
  const results = new Array<{ width: number; height: number }>(blobs.length);
  let nextIndex = 0;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= blobs.length) return;
      try {
        results[index] = await imageSize(blobs[index]);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

/**
 * A JPEG of at most `maxSide` pixels, used to show the model a result (as a
 * single video frame) without sending megabytes over the socket. Returns
 * null for formats the browser cannot decode into a bitmap (e.g. MP4).
 */
export async function previewJpeg(
  blob: Blob,
  maxSide = 1024,
): Promise<Blob | null> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    return null;
  }
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(bmp.width * scale)),
    Math.max(1, Math.round(bmp.height * scale)),
  );
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
}
