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

/**
 * Builders that turn validated, typed tool options into ffmpeg argument
 * lists. The agent never supplies raw ffmpeg arguments or filter strings:
 * every value is a checked number or an enum member, so nothing it says can
 * reach the ffmpeg command line unescaped.
 */

export interface FfmpegJob {
  /** Input file names, in the order the caller writes them. */
  inputs: string[];
  args: string[];
  output: string;
  mimeType: string;
  size?: Size;
}

export type ImageFormat = 'png' | 'jpeg' | 'webp';

const EXT: Record<ImageFormat, string> = {
  png: 'png',
  jpeg: 'jpg',
  webp: 'webp',
};
const MIME: Record<ImageFormat, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

export function extFor(mimeType: string): string {
  switch (mimeType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'video/mp4':
      return 'mp4';
    default:
      return 'png';
  }
}

/** Keeps JPEG as JPEG; everything else becomes PNG. */
export function sameFormat(mimeType: string): ImageFormat {
  return mimeType === 'image/jpeg' ? 'jpeg' : 'png';
}

function encode(format: ImageFormat, quality?: number): string[] {
  const q = quality === undefined ? 90 : quality;
  switch (format) {
    case 'jpeg':
      // ffmpeg's mjpeg qscale runs 2 (best) .. 31 (worst). The default
      // "optimal" Huffman tables crash the ffmpeg.wasm 0.12 core ("memory
      // access out of bounds") on some images, e.g. canvas JPEGs with text;
      // the standard tables don't, and cost only a few percent in size.
      return [
        '-q:v',
        String(Math.round(2 + ((100 - q) / 100) * 29)),
        '-huffman',
        'default',
      ];
    case 'webp':
      return ['-c:v', 'libwebp', '-quality', String(q)];
    default:
      return [];
  }
}

function single(
  inputExt: string,
  filter: string,
  format: ImageFormat,
  quality?: number,
): FfmpegJob {
  const input = `in.${inputExt}`;
  const output = `out.${EXT[format]}`;
  const args = ['-i', input];
  if (filter) args.push('-vf', filter);
  args.push('-frames:v', '1', ...encode(format, quality), '-y', output);
  return { inputs: [input], args, output, mimeType: MIME[format] };
}

// --- validation helpers ---------------------------------------------------

export function num(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback?: number,
): number {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback;
    throw new ToolError(`${name} is required.`);
  }
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new ToolError(`${name} must be a number.`);
  }
  if (n < min || n > max) {
    throw new ToolError(`${name} must be between ${min} and ${max}.`);
  }
  return n;
}

export function oneOf<T extends string>(
  value: unknown,
  name: string,
  options: readonly T[],
  fallback?: T,
): T {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new ToolError(`${name} is required (one of ${options.join(', ')}).`);
  }
  const v = String(value).toLowerCase() as T;
  if (!options.includes(v)) {
    throw new ToolError(`${name} must be one of ${options.join(', ')}.`);
  }
  return v;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

// --- single-image operations ----------------------------------------------

export interface Size {
  width: number;
  height: number;
}

/**
 * Crop to a rectangle given as fractions of the image (0..1), which the
 * model can reason about without knowing pixel sizes, or to an aspect ratio
 * centred on the image.
 */
export function cropJob(
  mimeType: string,
  size: Size,
  opts: Record<string, unknown>,
): FfmpegJob {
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
  const r = Math.round;
  return single(
    extFor(mimeType),
    `crop=${r(w)}:${r(h)}:${r(x)}:${r(y)}`,
    sameFormat(mimeType),
  );
}

export const ASPECTS = [
  '1:1',
  '3:4',
  '4:3',
  '9:16',
  '16:9',
  '2:3',
  '3:2',
  '21:9',
] as const;

export function resizeJob(
  mimeType: string,
  size: Size,
  opts: Record<string, unknown>,
): FfmpegJob {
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
  if (w > 4096 || h > 4096)
    throw new ToolError('The result would exceed 4096 pixels.');
  return single(
    extFor(mimeType),
    `scale=${even(w)}:${even(h)}:flags=lanczos`,
    sameFormat(mimeType),
  );
}

export function rotateFlipJob(
  mimeType: string,
  opts: Record<string, unknown>,
): FfmpegJob {
  const rotate = num(opts.rotate, 'rotate', -270, 270, 0);
  if (rotate % 90 !== 0)
    throw new ToolError('rotate must be a multiple of 90 degrees.');
  const flip = oneOf(
    opts.flip,
    'flip',
    ['none', 'horizontal', 'vertical'] as const,
    'none',
  );
  const filters: string[] = [];
  const turns = (((rotate / 90) % 4) + 4) % 4; // clockwise quarter turns
  if (turns === 1) filters.push('transpose=1');
  if (turns === 2) filters.push('hflip', 'vflip');
  if (turns === 3) filters.push('transpose=2');
  if (flip === 'horizontal') filters.push('hflip');
  if (flip === 'vertical') filters.push('vflip');
  if (filters.length === 0)
    throw new ToolError('Nothing to do: give rotate and/or flip.');
  return single(extFor(mimeType), filters.join(','), sameFormat(mimeType));
}

export function adjustJob(
  mimeType: string,
  opts: Record<string, unknown>,
): FfmpegJob {
  const brightness = num(opts.brightness, 'brightness', -1, 1, 0);
  const contrast = num(opts.contrast, 'contrast', 0, 3, 1);
  const saturation = num(opts.saturation, 'saturation', 0, 3, 1);
  const gamma = num(opts.gamma, 'gamma', 0.1, 4, 1);
  const hue = num(opts.hue, 'hue', -180, 180, 0);
  const f = (n: number) => n.toFixed(3);
  const filters = [
    `eq=brightness=${f(brightness)}:contrast=${f(contrast)}:saturation=${f(saturation)}:gamma=${f(gamma)}`,
  ];
  if (hue !== 0) filters.push(`hue=h=${f(hue)}`);
  return single(extFor(mimeType), filters.join(','), sameFormat(mimeType));
}

export const FILTERS = {
  grayscale: 'hue=s=0',
  sepia: 'colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131',
  invert: 'negate',
  blur: 'gblur=sigma=6',
  sharpen: 'unsharp=7:7:1.5',
  vignette: 'vignette=PI/4',
  edges: 'edgedetect=low=0.1:high=0.3',
  posterize:
    'format=rgb24,lutrgb=r=floor(val/64)*64:g=floor(val/64)*64:b=floor(val/64)*64',
  pixelate: 'scale=iw/16:ih/16:flags=neighbor,scale=iw*16:ih*16:flags=neighbor',
} as const;
export type FilterName = keyof typeof FILTERS;

export function filterJob(
  mimeType: string,
  opts: Record<string, unknown>,
): FfmpegJob {
  const name = oneOf(
    opts.filter,
    'filter',
    Object.keys(FILTERS) as FilterName[],
  );
  return single(extFor(mimeType), FILTERS[name], sameFormat(mimeType));
}

export function convertJob(
  mimeType: string,
  opts: Record<string, unknown>,
): FfmpegJob {
  const format = oneOf(opts.format, 'format', ['png', 'jpeg', 'webp'] as const);
  const quality = num(opts.quality, 'quality', 1, 100, 90);
  return single(extFor(mimeType), '', format, quality);
}

// --- multi-image operations -----------------------------------------------

export function combineJob(
  mimeTypes: string[],
  opts: Record<string, unknown>,
): FfmpegJob {
  const n = mimeTypes.length;
  if (n < 2 || n > 4)
    throw new ToolError('combine_images takes 2 to 4 asset_ids.');
  const layout = oneOf(
    opts.layout,
    'layout',
    ['horizontal', 'vertical', 'grid'] as const,
    'horizontal',
  );
  const cell = Math.round(num(opts.cell_size, 'cell_size', 128, 1536, 768));
  const gap = Math.round(num(opts.gap, 'gap', 0, 64, 0));
  const inputs = mimeTypes.map((m, i) => `in${i}.${extFor(m)}`);
  const parts: string[] = [];
  // Normalise every input to the same cell so the stack filters line up.
  const sizeFor =
    layout === 'horizontal'
      ? `-2:${even(cell)}`
      : layout === 'vertical'
        ? `${even(cell)}:-2`
        : `${even(cell)}:${even(cell)}`;
  inputs.forEach((_, i) => {
    let f = `[${i}:v]scale=${sizeFor}${layout === 'grid' ? ':force_original_aspect_ratio=decrease' : ''}`;
    if (layout === 'grid')
      f += `,pad=${even(cell)}:${even(cell)}:(ow-iw)/2:(oh-ih)/2:color=white`;
    if (gap > 0)
      f += `,pad=iw+${gap * 2}:ih+${gap * 2}:${gap}:${gap}:color=white`;
    parts.push(`${f},setsar=1,format=rgb24[v${i}]`);
  });
  const labels = inputs.map((_, i) => `[v${i}]`).join('');
  if (layout === 'horizontal') parts.push(`${labels}hstack=inputs=${n}[out]`);
  else if (layout === 'vertical')
    parts.push(`${labels}vstack=inputs=${n}[out]`);
  else {
    const layouts =
      n === 2 ? '0_0|w0_0' : n === 3 ? '0_0|w0_0|0_h0' : '0_0|w0_0|0_h0|w0_h0';
    parts.push(`${labels}xstack=inputs=${n}:layout=${layouts}:fill=white[out]`);
  }
  const args = inputs.flatMap((f) => ['-i', f]);
  args.push(
    '-filter_complex',
    parts.join(';'),
    '-map',
    '[out]',
    '-frames:v',
    '1',
    '-y',
    'out.png',
  );
  return { inputs, args, output: 'out.png', mimeType: 'image/png' };
}

export function animationJob(
  mimeTypes: string[],
  opts: Record<string, unknown>,
): FfmpegJob {
  const n = mimeTypes.length;
  if (n < 2 || n > 12)
    throw new ToolError('make_animation takes 2 to 12 asset_ids.');
  const format = oneOf(
    opts.format,
    'format',
    ['gif', 'mp4', 'webp'] as const,
    'gif',
  );
  const seconds = num(opts.seconds_per_frame, 'seconds_per_frame', 0.1, 5, 0.8);
  const width = even(num(opts.width, 'width', 128, 1280, 512));
  const height = even(num(opts.height, 'height', 128, 1280, width));
  const fps = 12;
  const repeatCount = Math.max(1, Math.round(seconds * fps));
  const inputs = mimeTypes.map((m, i) => `in${i}.${extFor(m)}`);
  const args: string[] = [];
  for (const f of inputs) args.push('-i', f);
  // Scale and pad each static input once before cloning frames, avoiding
  // redundant per-frame software scaling inside ffmpeg.wasm.
  const parts = inputs.map(
    (_, i) =>
      `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,loop=loop=${repeatCount - 1}:size=1:start=0,setpts=N/(${fps}*TB)[v${i}]`,
  );
  const labels = inputs.map((_, i) => `[v${i}]`).join('');
  parts.push(`${labels}concat=n=${n}:v=1:a=0[cat]`);
  let output: string, mimeType: string;
  if (format === 'gif') {
    parts.push(
      '[cat]split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer[out]',
    );
    args.push(
      '-filter_complex',
      parts.join(';'),
      '-map',
      '[out]',
      '-loop',
      '0',
    );
    output = 'out.gif';
    mimeType = 'image/gif';
  } else if (format === 'mp4') {
    parts.push('[cat]null[out]');
    args.push(
      '-filter_complex',
      parts.join(';'),
      '-map',
      '[out]',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    );
    output = 'out.mp4';
    mimeType = 'video/mp4';
  } else {
    parts.push('[cat]null[out]');
    args.push(
      '-filter_complex',
      parts.join(';'),
      '-map',
      '[out]',
      '-c:v',
      'libwebp_anim',
      '-loop',
      '0',
      '-quality',
      '80',
    );
    output = 'out.webp';
    mimeType = 'image/webp';
  }
  args.push('-y', output);
  return { inputs, args, output, mimeType, size: { width, height } };
}
