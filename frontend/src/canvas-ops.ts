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

import { ToolError } from './board';
import {
  ASPECTS,
  type ImageFormat,
  num,
  oneOf,
  sameFormat,
  type Size,
} from './image-ops';

/**
 * Native browser OffscreenCanvas implementations for basic geometry, collage,
 * and format-conversion tools. Running these directly on the browser's
 * hardware-accelerated 2D canvas avoids downloading the 8 MiB Brotli
 * ffmpeg.wasm core until DSP filters, color adjustments, or GIF/MP4
 * animations are requested.
 */

export interface CanvasOpResult {
  blob: Blob;
  width: number;
  height: number;
  ms: number;
}

const MIME_BY_FORMAT: Record<ImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

async function encodeCanvas(
  canvas: OffscreenCanvas,
  format: ImageFormat,
  quality = 90,
): Promise<Blob> {
  const type = MIME_BY_FORMAT[format];
  if (format === 'png') {
    return canvas.convertToBlob({ type });
  }
  return canvas.convertToBlob({
    type,
    quality: Math.min(1, Math.max(0.01, quality / 100)),
  });
}

export async function cropCanvas(
  blob: Blob,
  mimeType: string,
  size: Size,
  opts: Record<string, unknown>,
): Promise<CanvasOpResult> {
  const started = performance.now();
  let x: number, y: number, w: number, h: number;
  if (opts.aspect_ratio !== undefined) {
    const ratio = oneOf(opts.aspect_ratio, 'aspect_ratio', ASPECTS);
    const [rw, rh] = ratio.split(':').map(Number);
    w = size.width;
    h = (w * rh) / rw;
    if (h > size.height) {
      h = size.height;
      w = (h * rw) / rh;
    }
    x = (size.width - w) / 2;
    y = (size.height - h) / 2;
  } else {
    const left = num(opts.left, 'left', 0, 1, 0);
    const top = num(opts.top, 'top', 0, 1, 0);
    const right = num(opts.right, 'right', 0, 1, 1);
    const bottom = num(opts.bottom, 'bottom', 0, 1, 1);
    if (right - left < 0.02 || bottom - top < 0.02) {
      throw new ToolError(
        'The crop rectangle is empty: right > left and bottom > top.',
      );
    }
    x = left * size.width;
    y = top * size.height;
    w = (right - left) * size.width;
    h = (bottom - top) * size.height;
  }
  const rx = Math.round(x);
  const ry = Math.round(y);
  const rw = Math.max(1, Math.round(w));
  const rh = Math.max(1, Math.round(h));

  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(rw, rh);
  const ctx = canvas.getContext('2d')!;
  const format = sameFormat(mimeType);
  if (format === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, rw, rh);
  }
  ctx.drawImage(bmp, rx, ry, rw, rh, 0, 0, rw, rh);
  bmp.close();
  const out = await encodeCanvas(canvas, format);
  return {
    blob: out,
    width: rw,
    height: rh,
    ms: Math.max(1, Math.round(performance.now() - started)),
  };
}

export async function resizeCanvas(
  blob: Blob,
  mimeType: string,
  size: Size,
  opts: Record<string, unknown>,
): Promise<CanvasOpResult> {
  const started = performance.now();
  let w: number, h: number;
  if (opts.scale !== undefined) {
    const s = num(opts.scale, 'scale', 0.05, 4);
    w = size.width * s;
    h = size.height * s;
  } else if (opts.width !== undefined || opts.height !== undefined) {
    const width =
      opts.width === undefined ? undefined : num(opts.width, 'width', 16, 4096);
    const height =
      opts.height === undefined
        ? undefined
        : num(opts.height, 'height', 16, 4096);
    w = width ?? (size.width * height!) / size.height;
    h = height ?? (size.height * width!) / size.width;
  } else {
    throw new ToolError('Give scale, or width and/or height in pixels.');
  }
  if (w > 4096 || h > 4096) {
    throw new ToolError('The result would exceed 4096 pixels.');
  }
  const tw = even(w);
  const th = even(h);

  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(tw, th);
  const ctx = canvas.getContext('2d')!;
  const format = sameFormat(mimeType);
  if (format === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, tw, th);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, tw, th);
  bmp.close();
  const out = await encodeCanvas(canvas, format);
  return {
    blob: out,
    width: tw,
    height: th,
    ms: Math.max(1, Math.round(performance.now() - started)),
  };
}

export async function rotateFlipCanvas(
  blob: Blob,
  mimeType: string,
  opts: Record<string, unknown>,
): Promise<CanvasOpResult> {
  const started = performance.now();
  const rotate = num(opts.rotate, 'rotate', -270, 270, 0);
  if (rotate % 90 !== 0) {
    throw new ToolError('rotate must be a multiple of 90 degrees.');
  }
  const flip = oneOf(
    opts.flip,
    'flip',
    ['none', 'horizontal', 'vertical'] as const,
    'none',
  );
  const turns = (((rotate / 90) % 4) + 4) % 4;
  if (turns === 0 && flip === 'none') {
    throw new ToolError('Nothing to do: give rotate and/or flip.');
  }

  const bmp = await createImageBitmap(blob);
  const swapped = turns === 1 || turns === 3;
  const outW = swapped ? bmp.height : bmp.width;
  const outH = swapped ? bmp.width : bmp.height;

  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext('2d')!;
  const format = sameFormat(mimeType);
  if (format === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
  }
  // Apply flip AFTER rotation (matching ffmpeg filter chain order: transpose -> hflip/vflip).
  ctx.translate(outW / 2, outH / 2);
  if (flip === 'horizontal') ctx.scale(-1, 1);
  if (flip === 'vertical') ctx.scale(1, -1);
  if (turns > 0) ctx.rotate((turns * Math.PI) / 2);
  ctx.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  bmp.close();

  const out = await encodeCanvas(canvas, format);
  return {
    blob: out,
    width: outW,
    height: outH,
    ms: Math.max(1, Math.round(performance.now() - started)),
  };
}

export async function convertCanvas(
  blob: Blob,
  opts: Record<string, unknown>,
): Promise<CanvasOpResult> {
  const started = performance.now();
  const format = oneOf(opts.format, 'format', ['png', 'jpeg', 'webp'] as const);
  const quality = num(opts.quality, 'quality', 1, 100, 90);

  const bmp = await createImageBitmap(blob);
  const width = bmp.width;
  const height = bmp.height;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  if (format === 'jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  }
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const out = await encodeCanvas(canvas, format, quality);
  return {
    blob: out,
    width,
    height,
    ms: Math.max(1, Math.round(performance.now() - started)),
  };
}

export async function combineCanvas(
  blobs: readonly Blob[],
  opts: Record<string, unknown>,
): Promise<CanvasOpResult> {
  const started = performance.now();
  const n = blobs.length;
  if (n < 2 || n > 4) {
    throw new ToolError('combine_images takes 2 to 4 asset_ids.');
  }
  const layout = oneOf(
    opts.layout,
    'layout',
    ['horizontal', 'vertical', 'grid'] as const,
    'horizontal',
  );
  const cell = even(
    Math.round(num(opts.cell_size, 'cell_size', 128, 1536, 768)),
  );
  const gap = Math.round(num(opts.gap, 'gap', 0, 64, 0));

  const bmps = await Promise.all(blobs.map((b) => createImageBitmap(b)));
  try {
    const tiles = bmps.map((bmp) => {
      if (layout === 'horizontal') {
        const w = even((bmp.width * cell) / bmp.height);
        return {
          bmp,
          drawW: w,
          drawH: cell,
          tileW: w + gap * 2,
          tileH: cell + gap * 2,
        };
      }
      if (layout === 'vertical') {
        const h = even((bmp.height * cell) / bmp.width);
        return {
          bmp,
          drawW: cell,
          drawH: h,
          tileW: cell + gap * 2,
          tileH: h + gap * 2,
        };
      }
      const scale = Math.min(cell / bmp.width, cell / bmp.height);
      const drawW = Math.max(1, Math.round(bmp.width * scale));
      const drawH = Math.max(1, Math.round(bmp.height * scale));
      return {
        bmp,
        drawW,
        drawH,
        tileW: cell + gap * 2,
        tileH: cell + gap * 2,
      };
    });

    let totalW = 0;
    let totalH = 0;
    if (layout === 'horizontal') {
      totalW = tiles.reduce((sum, t) => sum + t.tileW, 0);
      totalH = tiles[0].tileH;
    } else if (layout === 'vertical') {
      totalW = tiles[0].tileW;
      totalH = tiles.reduce((sum, t) => sum + t.tileH, 0);
    } else {
      const tileSide = cell + gap * 2;
      totalW = tileSide * 2;
      totalH = n > 2 ? tileSide * 2 : tileSide;
    }

    const canvas = new OffscreenCanvas(totalW, totalH);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, totalW, totalH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    let cursorX = 0;
    let cursorY = 0;
    tiles.forEach((t, i) => {
      if (layout === 'horizontal') {
        ctx.drawImage(t.bmp, cursorX + gap, gap, t.drawW, t.drawH);
        cursorX += t.tileW;
      } else if (layout === 'vertical') {
        ctx.drawImage(t.bmp, gap, cursorY + gap, t.drawW, t.drawH);
        cursorY += t.tileH;
      } else {
        const col = i % 2;
        const row = Math.floor(i / 2);
        const ox = col * t.tileW + gap + Math.floor((cell - t.drawW) / 2);
        const oy = row * t.tileH + gap + Math.floor((cell - t.drawH) / 2);
        ctx.drawImage(t.bmp, ox, oy, t.drawW, t.drawH);
      }
    });

    const out = await encodeCanvas(canvas, 'png');
    return {
      blob: out,
      width: totalW,
      height: totalH,
      ms: Math.max(1, Math.round(performance.now() - started)),
    };
  } finally {
    for (const bmp of bmps) bmp.close();
  }
}
