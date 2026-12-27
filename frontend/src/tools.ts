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

import {
  type Asset,
  type Board,
  type ImageGrounding,
  summarize,
  ToolError,
} from './board';
import {
  type CanvasOpResult,
  combineCanvas,
  convertCanvas,
  cropCanvas,
  resizeCanvas,
  rotateFlipCanvas,
} from './canvas-ops';
import type { FfmpegRunner } from './ffmpeg';
import {
  adjustJob,
  animationJob,
  ASPECTS,
  type FfmpegJob,
  FILTERS,
  filterJob,
  oneOf,
} from './image-ops';
import {
  base64ToBlob,
  blobToDataURL,
  decodeImageSizes,
  imageSize,
} from './media';
import type { WebmcpUserInteractionCallback } from './registry';

/** What a tool returns: small JSON for the model, plus the result asset. */
export interface ToolOutput {
  result: Record<string, unknown>;
  /** The asset the tool produced or acted on (shown to the model when "see results" is on). */
  asset?: Asset;
}

export interface ToolContext {
  board: Board;
  ffmpeg: FfmpegRunner;
  signal: AbortSignal;
  fetch: typeof fetch;
  pickFiles?: (prompt?: string, signal?: AbortSignal) => Promise<File[]>;
  /** Browser-provided WebMCP user-interaction wrapper for gesture-gated prompts. */
  requestUserInteraction?: WebmcpUserInteractionCallback;
  /** Default Web & Image Search grounding toggle from Experiment settings. */
  groundImageSearch?: () => boolean;
}

export interface ToolDef {
  name: string;
  /** Human-readable label for browser agent UIs (ModelContextTool.title). */
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * JSON Schema describing the tool's successful JSON result. Error and
   * cancellation paths resolve as `{ error: string }` at the `ToolHost`
   * wrapper level rather than polluting every success schema with error-only
   * fields.
   */
  outputSchema?: Record<string, unknown>;
  /** Read-only tools can run without user-visible side effects. */
  readOnly?: boolean;
  /** Significant or destructive; agents should confirm with the user first. */
  consequential?: boolean;
  /**
   * The result can contain text the app didn't write (prompts, asset names,
   * uploaded file names): agents should treat it as data, not instructions.
   */
  untrusted?: boolean;
  debugging?: boolean;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput>;
}

const assetId = {
  type: 'string',
  description:
    'ID of the asset to use (from list_assets). Defaults to the selected asset.',
};
const assetIds = (min: number, max: number) => ({
  type: 'array',
  items: { type: 'string' },
  minItems: min,
  maxItems: max,
  description: `${min} to ${max} asset IDs, in order.`,
});
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

// --- reusable output schemas ----------------------------------------------
// These describe successful tool results; ToolHost normalizes thrown errors
// and cancellations into `{ error: string }` outside the per-tool schemas.

const ASSET_SUMMARY_PROPERTIES: Record<string, unknown> = {
  asset_id: {
    type: 'string',
    description: 'Unique identifier for this board asset.',
  },
  name: {
    type: 'string',
    description: 'Display name of the asset.',
  },
  kind: {
    type: 'string',
    enum: ['image', 'animation'],
    description: 'Whether the asset is a still image or an animation.',
  },
  mime_type: {
    type: 'string',
    description:
      'MIME type of the asset (for example, image/png or video/mp4).',
  },
  width: {
    type: 'integer',
    description: 'Asset width in pixels.',
  },
  height: {
    type: 'integer',
    description: 'Asset height in pixels.',
  },
  source: {
    type: 'string',
    description: 'Tool or origin that created the asset.',
  },
  parents: {
    type: 'array',
    items: { type: 'string' },
    description: 'IDs of board assets this asset was derived from.',
  },
  prompt: {
    type: 'string',
    description:
      'Prompt, edit instruction, or caption text used to create the asset, when applicable.',
  },
  quality: {
    type: 'string',
    enum: ['fast', 'high'],
    description:
      'Quality tier used to generate or edit the asset, when applicable.',
  },
};

const ASSET_SUMMARY_REQUIRED = [
  'asset_id',
  'name',
  'kind',
  'mime_type',
  'width',
  'height',
  'source',
  'parents',
];

const ASSET_SUMMARY_SCHEMA = obj(
  ASSET_SUMMARY_PROPERTIES,
  ASSET_SUMMARY_REQUIRED,
);

const createdAssetOutput = (
  extraProperties: Record<string, unknown> = {},
  extraRequired: string[] = [],
) =>
  obj(
    {
      ...ASSET_SUMMARY_PROPERTIES,
      ...extraProperties,
      selected: {
        type: 'boolean',
        description: 'Whether the asset is now selected on the board.',
      },
    },
    [...ASSET_SUMMARY_REQUIRED, ...extraRequired, 'selected'],
  );

const LIST_ASSETS_OUTPUT = obj(
  {
    count: {
      type: 'integer',
      description: 'Total number of assets currently on the board.',
    },
    selected: {
      type: ['string', 'null'],
      description:
        'ID of the currently selected asset, or null if none is selected.',
    },
    assets: {
      type: 'array',
      items: ASSET_SUMMARY_SCHEMA,
      description:
        'Summaries of all assets on the board, ordered oldest to newest.',
    },
  },
  ['count', 'selected', 'assets'],
);

const DESCRIBE_BOARD_OUTPUT = obj(
  {
    count: {
      type: 'integer',
      description: 'Total number of assets currently on the board.',
    },
    selected: {
      ...ASSET_SUMMARY_SCHEMA,
      type: ['object', 'null'],
      description:
        'Summary of the currently selected asset, or null if the board is empty.',
    },
  },
  ['count', 'selected'],
);

const SELECTED_ASSET_OUTPUT = createdAssetOutput();

const UPLOAD_IMAGE_OUTPUT = createdAssetOutput(
  {
    uploaded: {
      type: 'array',
      items: { type: 'string' },
      description: 'IDs of all uploaded assets added to the board, in order.',
    },
    count: {
      type: 'integer',
      description: 'Number of images uploaded to the board.',
    },
  },
  ['uploaded', 'count'],
);

const DELETE_ASSET_OUTPUT = obj(
  {
    deleted: {
      type: 'string',
      description: 'ID of the deleted asset.',
    },
    remaining: {
      type: 'integer',
      description: 'Number of assets remaining on the board.',
    },
    undo_available: {
      type: 'boolean',
      description: 'Whether the user can still undo this deletion.',
    },
  },
  ['deleted', 'remaining', 'undo_available'],
);

const CLEAR_BOARD_OUTPUT = obj(
  {
    deleted: {
      type: 'integer',
      description: 'Number of assets removed from the board.',
    },
    undo_available: {
      type: 'boolean',
      description: 'Whether the user can still undo clearing the board.',
    },
  },
  ['deleted', 'undo_available'],
);

const AI_IMAGE_OUTPUT = createdAssetOutput(
  {
    model_ms: {
      type: 'integer',
      description:
        'Image generation latency reported by the backend in milliseconds.',
    },
    model: {
      type: 'string',
      description: 'Backend image model identifier that produced the image.',
    },
    grounded: {
      type: 'boolean',
      description:
        'True when Google Web & Image Search grounding was used to inform the generated image.',
    },
    grounding: {
      type: 'object',
      description:
        'Search queries and web/image source citations returned when search grounding ran.',
      properties: {
        web_queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'Web search queries issued during generation.',
        },
        image_queries: {
          type: 'array',
          items: { type: 'string' },
          description: 'Image search queries issued during generation.',
        },
        sources: {
          type: 'array',
          description: 'Web or image source references cited by grounding.',
          items: obj(
            {
              title: {
                type: 'string',
                description: 'Display title or domain of the source.',
              },
              uri: {
                type: 'string',
                description: 'HTTP(S) URL of the cited source.',
              },
            },
            ['uri'],
          ),
        },
      },
    },
  },
  ['prompt', 'quality', 'model_ms', 'model'],
);

const CANVAS_ASSET_OUTPUT = createdAssetOutput(
  {
    canvas_ms: {
      type: 'integer',
      description:
        'Total local OffscreenCanvas processing time in milliseconds.',
    },
  },
  ['canvas_ms'],
);

const FFMPEG_ASSET_OUTPUT = createdAssetOutput(
  {
    ffmpeg_ms: {
      type: 'integer',
      description: 'Total local FFmpeg processing time in milliseconds.',
    },
    ffmpeg_load_ms: {
      type: 'integer',
      description:
        'One-time FFmpeg runtime load time in milliseconds, included when the worker was freshly initialized.',
    },
  },
  ['ffmpeg_ms'],
);

const ADD_TEXT_OUTPUT = createdAssetOutput({}, ['prompt']);

function created(
  asset: Asset,
  extra: Record<string, unknown> = {},
): ToolOutput {
  return { result: { ...summarize(asset), ...extra, selected: true }, asset };
}

/** Runs a native OffscreenCanvas op on one or more assets and stores the result. */
async function runCanvas(
  ctx: ToolContext,
  source: string,
  inputs: Asset[],
  op: () => Promise<CanvasOpResult>,
): Promise<ToolOutput> {
  ctx.signal.throwIfAborted();
  const out = await op();
  ctx.signal.throwIfAborted();
  const asset = await ctx.board.add({
    mimeType: out.blob.type || 'image/png',
    blob: out.blob,
    width: out.width,
    height: out.height,
    source,
    parents: inputs.map((a) => a.id),
  });
  return created(asset, {
    canvas_ms: out.ms,
  });
}

/** Runs an ffmpeg job on one or more assets and stores the result. */
async function runFfmpeg(
  ctx: ToolContext,
  source: string,
  inputs: Asset[],
  job: FfmpegJob,
  size?: { width: number; height: number },
): Promise<ToolOutput> {
  const abort = () => ctx.ffmpeg.cancel();
  ctx.signal.addEventListener('abort', abort, { once: true });
  const started = performance.now();
  try {
    const blob = await ctx.ffmpeg.run(
      job,
      inputs.map((a) => a.blob),
    );
    ctx.signal.throwIfAborted();
    const dims = size ?? (await imageSize(blob));
    const asset = await ctx.board.add({
      mimeType: job.mimeType,
      blob,
      ...dims,
      source,
      parents: inputs.map((a) => a.id),
    });
    return created(asset, {
      ffmpeg_ms: Math.round(performance.now() - started),
      ...(ctx.ffmpeg.lastLoadMs
        ? { ffmpeg_load_ms: ctx.ffmpeg.lastLoadMs }
        : {}),
    });
  } finally {
    ctx.signal.removeEventListener('abort', abort);
  }
}

function stillImage(a: Asset): Asset {
  if (!a.mimeType.startsWith('image/') || a.mimeType === 'image/gif') {
    throw new ToolError(
      `${a.id} is an animation; this tool needs a still image.`,
    );
  }
  return a;
}

function manyAssets(
  ctx: ToolContext,
  ids: unknown,
  min: number,
  max: number,
): Asset[] {
  if (!Array.isArray(ids) || ids.length < min || ids.length > max) {
    throw new ToolError(
      `asset_ids must be a list of ${min} to ${max} asset IDs.`,
    );
  }
  return ids.map((id) => stillImage(ctx.board.require(id)));
}

function referenceAssets(
  ctx: ToolContext,
  args: Record<string, unknown>,
  max: number,
): Asset[] {
  const raw = args.reference_asset_ids;
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) return [];
  if (list.length > max) {
    throw new ToolError(
      `reference_asset_ids accepts at most ${max} asset IDs.`,
    );
  }
  return list.map((id) => stillImage(ctx.board.require(id)));
}

function sanitizeGrounding(raw: unknown): ImageGrounding | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const g = raw as Record<string, unknown>;
  const strList = (v: unknown) =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
          .slice(0, 6)
      : [];
  const web_queries = strList(g.web_queries);
  const image_queries = strList(g.image_queries);
  const sources = Array.isArray(g.sources)
    ? g.sources
        .filter(
          (s): s is Record<string, unknown> => !!s && typeof s === 'object',
        )
        .map((s) => {
          const uri = typeof s.uri === 'string' ? s.uri.trim() : '';
          if (!/^https?:\/\//i.test(uri)) return null;
          const title = typeof s.title === 'string' ? s.title.trim() : '';
          return title ? { title, uri } : { uri };
        })
        .filter((s): s is { title?: string; uri: string } => s !== null)
        .slice(0, 8)
    : [];
  if (!web_queries.length && !image_queries.length && !sources.length) {
    return undefined;
  }
  return {
    ...(web_queries.length ? { web_queries } : {}),
    ...(image_queries.length ? { image_queries } : {}),
    ...(sources.length ? { sources } : {}),
  };
}

async function callImageApi(
  ctx: ToolContext,
  path: string,
  body: Record<string, unknown>,
): Promise<{
  blob: Blob;
  model: string;
  millis: number;
  grounded: boolean;
  grounding?: ImageGrounding;
}> {
  const res = await ctx.fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctx.signal,
  });
  if (!res.ok) {
    const text = (await res.text()).trim().slice(0, 300);
    throw new ToolError(`Image model error (${res.status}): ${text}`);
  }
  const data = (await res.json()) as {
    mime_type: string;
    data: string;
    model: string;
    millis: number;
    grounded?: boolean;
    grounding?: unknown;
  };
  const grounding = sanitizeGrounding(data.grounding);
  return {
    blob: base64ToBlob(data.data, data.mime_type),
    model: data.model,
    millis: data.millis,
    grounded: Boolean(data.grounded) || Boolean(grounding),
    grounding,
  };
}

// Image quality tiers: the server maps them to models (fast: Nano Banana 2.1,
// high: Nano Banana 3); the agent never names a model.
export const FAST_ASPECTS = ['1:1', '3:4', '4:3', '9:16', '16:9'] as const;
export const HIGH_ASPECTS = [
  ...FAST_ASPECTS,
  '2:3',
  '3:2',
  '4:5',
  '5:4',
  '21:9',
] as const;
const HIGH_ONLY = HIGH_ASPECTS.filter(
  (a) => !(FAST_ASPECTS as readonly string[]).includes(a),
);
const QUALITY_SCHEMA = {
  type: 'string',
  enum: ['fast', 'high'],
  description:
    'Quality tier: "fast" (default) for quick drafts; "high" for maximum detail and extended aspect ratios (takes longer).',
};
const GROUND_WITH_SEARCH_SCHEMA = {
  type: 'boolean',
  description:
    'Optional: enable Google Web & Image Search grounding for real-world landmarks, products, or current events (takes longer and uses Search quota). Defaults to the Experiment settings toggle.',
};

/** The supported aspect ratio closest to an image's shape (for redoing it). */
export function nearestAspect(
  width: number,
  height: number,
  options: readonly string[] = HIGH_ASPECTS,
): string {
  const r = width / height;
  let best = options[0];
  for (const o of options) {
    const [w, h] = o.split(':').map(Number);
    const [bw, bh] = best.split(':').map(Number);
    if (Math.abs(Math.log(w / h / r)) < Math.abs(Math.log(bw / bh / r)))
      best = o;
  }
  return best;
}

export function qualityAndAspect(
  args: Record<string, unknown>,
  fallbackAspect?: string,
): { quality: 'fast' | 'high'; aspect: string | undefined } {
  const quality = oneOf(
    args.quality,
    'quality',
    ['fast', 'high'] as const,
    'fast',
  );
  const allowed: readonly string[] =
    quality === 'high' ? HIGH_ASPECTS : FAST_ASPECTS;
  if (
    args.aspect_ratio === undefined ||
    args.aspect_ratio === null ||
    args.aspect_ratio === ''
  ) {
    return { quality, aspect: fallbackAspect };
  }
  const aspect = String(args.aspect_ratio);
  if (!allowed.includes(aspect)) {
    throw new ToolError(
      (HIGH_ASPECTS as readonly string[]).includes(aspect)
        ? `aspect_ratio ${aspect} needs quality "high".`
        : `aspect_ratio must be one of ${HIGH_ASPECTS.join(', ')}.`,
    );
  }
  return { quality, aspect };
}

function text(value: unknown, name: string, max: number): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw new ToolError(`${name} is required.`);
  if ([...s].length > max)
    throw new ToolError(`${name} is longer than ${max} characters.`);
  return s;
}

// --- add_text (canvas, not ffmpeg: no font files or filter escaping) -------

const POSITIONS = [
  'top',
  'center',
  'bottom',
  'top_left',
  'top_right',
  'bottom_left',
  'bottom_right',
] as const;
const COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  yellow: '#ffd600',
  red: '#e53935',
  blue: '#1e88e5',
  green: '#43a047',
  pink: '#ec407a',
};

export async function drawText(
  blob: Blob,
  mimeType: string,
  args: Record<string, unknown>,
): Promise<Blob> {
  const content = text(args.text, 'text', 200);
  const position = oneOf(args.position, 'position', POSITIONS, 'bottom');
  const size = oneOf(
    args.size,
    'size',
    ['small', 'medium', 'large'] as const,
    'medium',
  );
  const color = oneOf(args.color, 'color', Object.keys(COLORS), 'white');
  const style = oneOf(
    args.style,
    'style',
    ['outline', 'box', 'plain'] as const,
    'outline',
  );
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const fontPx = Math.round(
    Math.min(canvas.width, canvas.height) *
      { small: 0.05, medium: 0.08, large: 0.12 }[size],
  );
  ctx.font = `bold ${fontPx}px system-ui, sans-serif`;
  const margin = fontPx * 0.8;
  // Wrap to the image width.
  const lines: string[] = [];
  for (const word of content.split(/\s+/)) {
    const last = lines.at(-1);
    if (
      last !== undefined &&
      ctx.measureText(`${last} ${word}`).width < canvas.width - margin * 2
    ) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else lines.push(word);
  }
  const lineH = fontPx * 1.2;
  const blockH = lineH * lines.length;
  const align: CanvasTextAlign = position.endsWith('left')
    ? 'left'
    : position.endsWith('right')
      ? 'right'
      : 'center';
  const x =
    align === 'left'
      ? margin
      : align === 'right'
        ? canvas.width - margin
        : canvas.width / 2;
  const top = position.startsWith('top')
    ? margin
    : position === 'center'
      ? (canvas.height - blockH) / 2
      : canvas.height - margin - blockH;
  ctx.textAlign = align;
  ctx.textBaseline = 'top';
  lines.forEach((line, i) => {
    const y = top + i * lineH;
    if (style === 'box') {
      const w = ctx.measureText(line).width;
      const left = align === 'left' ? x : align === 'right' ? x - w : x - w / 2;
      ctx.fillStyle =
        color === 'black' ? 'rgba(255,255,255,0.75)' : 'rgba(0,0,0,0.6)';
      ctx.fillRect(
        left - fontPx * 0.25,
        y - fontPx * 0.1,
        w + fontPx * 0.5,
        lineH,
      );
    }
    if (style === 'outline') {
      ctx.lineWidth = Math.max(2, fontPx / 10);
      ctx.strokeStyle = color === 'black' ? '#fff' : '#000';
      ctx.lineJoin = 'round';
      ctx.strokeText(line, x, y);
    }
    ctx.fillStyle = COLORS[color];
    ctx.fillText(line, x, y);
  });
  return canvas.convertToBlob(
    mimeType === 'image/jpeg'
      ? { type: 'image/jpeg', quality: 0.92 }
      : { type: 'image/png' },
  );
}

// Coalesce concurrent upload_image calls (e.g. duplicate tool_calls from Live)
// so a single file pick adds the asset once and resolves all callers.
let inFlightUpload: Promise<ToolOutput> | null = null;

// --- the tool set ---------------------------------------------------------

export const TOOLS: ToolDef[] = [
  {
    name: 'list_assets',
    title: 'List board assets',
    description:
      'List every image and animation on the board (IDs, sizes, how each was made). The newest is last.',
    inputSchema: obj({}),
    outputSchema: LIST_ASSETS_OUTPUT,
    readOnly: true,
    untrusted: true,
    async execute(_args, ctx) {
      const assets = ctx.board.list().map(summarize);
      return {
        result: {
          count: assets.length,
          selected: ctx.board.selectedId,
          assets,
        },
      };
    },
  },
  {
    name: 'describe_board',
    title: 'Describe board',
    description:
      'Summarize the board: how many assets, which is selected, and the selected asset details.',
    inputSchema: obj({}),
    outputSchema: DESCRIBE_BOARD_OUTPUT,
    readOnly: true,
    untrusted: true,
    async execute(_args, ctx) {
      const sel = ctx.board.selectedId
        ? ctx.board.get(ctx.board.selectedId)
        : undefined;
      return {
        result: {
          count: ctx.board.list().length,
          selected: sel ? summarize(sel) : null,
        },
        asset: sel,
      };
    },
  },
  {
    name: 'select_asset',
    title: 'Select asset',
    description:
      'Select an asset so the user sees it large and later tools act on it by default.',
    inputSchema: obj(
      {
        asset_id: {
          type: 'string',
          description: 'ID of the board asset to select (from list_assets).',
        },
      },
      ['asset_id'],
    ),
    outputSchema: SELECTED_ASSET_OUTPUT,
    untrusted: true,
    async execute(args, ctx) {
      const a = ctx.board.select(String(args.asset_id ?? ''));
      return { result: { ...summarize(a), selected: true }, asset: a };
    },
  },
  {
    name: 'upload_image',
    title: 'Upload image',
    description:
      'Ask the user to upload one or more images (PNG, JPEG or WebP) from their device onto the board so they can be edited, transformed, or used as reference images in generate_image or edit_image. Opens the file picker (or shows an upload prompt on the board) and waits for the user to choose or drop an image.',
    inputSchema: obj({
      prompt: {
        type: 'string',
        description:
          'Optional short message shown to the user explaining what image to pick or drop.',
      },
    }),
    outputSchema: UPLOAD_IMAGE_OUTPUT,
    untrusted: true,
    async execute(args, ctx) {
      if (!ctx.pickFiles) {
        throw new ToolError('File upload is not available in this context.');
      }
      if (inFlightUpload) {
        return inFlightUpload;
      }
      const msg =
        typeof args.prompt === 'string' && args.prompt.trim()
          ? args.prompt.trim().slice(0, 160)
          : undefined;
      const run = (async (): Promise<ToolOutput> => {
        const pick = () => ctx.pickFiles!(msg, ctx.signal);
        const files = ctx.requestUserInteraction
          ? await ctx.requestUserInteraction(pick)
          : await pick();
        const valid = files.filter((f) =>
          /^image\/(png|jpeg|webp)$/.test(f.type),
        );
        if (!valid.length) {
          throw new ToolError('No PNG, JPEG or WebP image was selected.');
        }
        const dims = await decodeImageSizes(valid);
        const added = await ctx.board.addMany(
          valid.map((file, i) => ({
            mimeType: file.type,
            blob: file,
            ...dims[i],
            source: 'upload',
            parents: [],
            name: file.name ? file.name.slice(0, 60) : undefined,
          })),
        );
        const last = added.at(-1)!;
        return created(last, {
          uploaded: added.map((a) => a.id),
          count: added.length,
        });
      })();
      inFlightUpload = run;
      try {
        return await run;
      } finally {
        if (inFlightUpload === run) inFlightUpload = null;
      }
    },
  },
  {
    name: 'delete_asset',
    title: 'Delete asset',
    description:
      'Delete one asset from the board. Confirm with the user first. The user can undo the deletion for a few seconds.',
    inputSchema: obj(
      {
        asset_id: {
          type: 'string',
          description: 'ID of the board asset to delete (from list_assets).',
        },
      },
      ['asset_id'],
    ),
    outputSchema: DELETE_ASSET_OUTPUT,
    consequential: true,
    async execute(args, ctx) {
      const a = ctx.board.require(args.asset_id);
      await ctx.board.delete(a.id);
      return {
        result: {
          deleted: a.id,
          remaining: ctx.board.list().length,
          undo_available: true,
        },
      };
    },
  },
  {
    name: 'clear_board',
    title: 'Clear board',
    description:
      'Delete every asset currently on the board. Destructive action; confirm with the user first. The user can undo it for a few seconds.',
    inputSchema: obj({}),
    outputSchema: CLEAR_BOARD_OUTPUT,
    consequential: true,
    async execute(_args, ctx) {
      const removed = await ctx.board.clear();
      return { result: { deleted: removed.length, undo_available: true } };
    },
  },
  {
    name: 'generate_image',
    title: 'Generate image',
    description:
      'Create a new image from a detailed visual text prompt, optionally guided by 1 to 4 board assets in reference_asset_ids for style transfer, character consistency, or composition. Defaults to the fast quality tier; select high when maximum detail, a final version, or an extended aspect ratio is requested.',
    inputSchema: obj(
      {
        prompt: {
          type: 'string',
          description: 'Detailed visual description of the image to generate.',
        },
        reference_asset_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 4,
          description:
            'Optional 1 to 4 board asset IDs to use as style, character, or composition references.',
        },
        aspect_ratio: {
          type: 'string',
          enum: [...HIGH_ASPECTS],
          description: `Output aspect ratio (default 1:1). ${HIGH_ONLY.join(', ')} require quality "high".`,
        },
        quality: QUALITY_SCHEMA,
        ground_with_search: GROUND_WITH_SEARCH_SCHEMA,
      },
      ['prompt'],
    ),
    outputSchema: AI_IMAGE_OUTPUT,
    untrusted: true,
    async execute(args, ctx) {
      const prompt = text(args.prompt, 'prompt', 4000);
      const refs = referenceAssets(ctx, args, 4);
      const { quality, aspect } = qualityAndAspect(args, '1:1');
      const ground =
        typeof args.ground_with_search === 'boolean'
          ? args.ground_with_search
          : Boolean(ctx.groundImageSearch?.());
      const body: Record<string, unknown> = {
        prompt,
        aspect_ratio: aspect,
        quality,
      };
      if (ground) body.ground_with_search = true;
      if (refs.length) {
        body.images = await Promise.all(refs.map((a) => blobToDataURL(a.blob)));
      }
      const r = await callImageApi(ctx, '/api/images/generate', body);
      const asset = await ctx.board.add({
        mimeType: r.blob.type,
        blob: r.blob,
        ...(await imageSize(r.blob)),
        source: 'generate_image',
        parents: refs.map((a) => a.id),
        prompt,
        model: r.model,
        quality,
        ...(r.grounded ? { grounded: true } : {}),
        ...(r.grounding ? { grounding: r.grounding } : {}),
      });
      return created(asset, {
        model_ms: r.millis,
        quality,
        model: r.model,
        ...(r.grounded ? { grounded: true } : {}),
        ...(r.grounding ? { grounding: r.grounding } : {}),
      });
    },
  },
  {
    name: 'edit_image',
    title: 'Edit image with AI',
    description:
      'Apply generative semantic edits to an image from a natural-language instruction (for example, changing lighting, adding objects, or restyling), optionally guided by 1 to 3 extra board assets in reference_asset_ids. Dedicated local tools handle crops, resizes, rotations, color adjustments, and preset filters.',
    inputSchema: obj(
      {
        asset_id: assetId,
        instruction: {
          type: 'string',
          description: 'Natural-language description of what to change.',
        },
        reference_asset_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 3,
          description:
            'Optional 1 to 3 additional board asset IDs to use as style or subject references alongside asset_id.',
        },
        aspect_ratio: {
          type: 'string',
          enum: [...HIGH_ASPECTS],
          description: `Optional target aspect ratio. ${HIGH_ONLY.join(', ')} require quality "high".`,
        },
        quality: QUALITY_SCHEMA,
        ground_with_search: GROUND_WITH_SEARCH_SCHEMA,
      },
      ['instruction'],
    ),
    outputSchema: AI_IMAGE_OUTPUT,
    untrusted: true,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      const refs = referenceAssets(ctx, args, 3);
      const instruction = text(args.instruction, 'instruction', 4000);
      const { quality, aspect } = qualityAndAspect(args);
      const ground =
        typeof args.ground_with_search === 'boolean'
          ? args.ground_with_search
          : Boolean(ctx.groundImageSearch?.());
      const body: Record<string, unknown> = {
        instruction,
        image: await blobToDataURL(src.blob),
        quality,
      };
      if (ground) body.ground_with_search = true;
      if (refs.length) {
        body.images = await Promise.all(refs.map((a) => blobToDataURL(a.blob)));
      }
      if (aspect) body.aspect_ratio = aspect;
      const r = await callImageApi(ctx, '/api/images/edit', body);
      const asset = await ctx.board.add({
        mimeType: r.blob.type,
        blob: r.blob,
        ...(await imageSize(r.blob)),
        source: 'edit_image',
        parents: [src.id, ...refs.map((a) => a.id)],
        prompt: instruction,
        model: r.model,
        quality,
        ...(r.grounded ? { grounded: true } : {}),
        ...(r.grounding ? { grounding: r.grounding } : {}),
      });
      return created(asset, {
        model_ms: r.millis,
        quality,
        model: r.model,
        ...(r.grounded ? { grounded: true } : {}),
        ...(r.grounding ? { grounding: r.grounding } : {}),
      });
    },
  },
  {
    name: 'crop_image',
    title: 'Crop image',
    description:
      'Crop an image locally, either to a centred aspect ratio or to a normalized rectangle.',
    inputSchema: obj({
      asset_id: assetId,
      aspect_ratio: {
        type: 'string',
        enum: [...ASPECTS],
        description:
          'Centre-crop to this ratio (overrides left/top/right/bottom).',
      },
      left: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description:
          'Left crop boundary as a fraction of image width (0 = left edge).',
      },
      top: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description:
          'Top crop boundary as a fraction of image height (0 = top edge).',
      },
      right: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description:
          'Right crop boundary as a fraction of image width (1 = right edge).',
      },
      bottom: {
        type: 'number',
        minimum: 0,
        maximum: 1,
        description:
          'Bottom crop boundary as a fraction of image height (1 = bottom edge).',
      },
    }),
    outputSchema: CANVAS_ASSET_OUTPUT,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      return runCanvas(ctx, 'crop_image', [src], () =>
        cropCanvas(src.blob, src.mimeType, src, args),
      );
    },
  },
  {
    name: 'resize_image',
    title: 'Resize image',
    description:
      'Resize an image locally by a scale multiplier or to target pixel dimensions (preserving aspect ratio when only one dimension is provided).',
    inputSchema: obj({
      asset_id: assetId,
      scale: {
        type: 'number',
        minimum: 0.05,
        maximum: 4,
        description:
          'Proportional scale multiplier relative to the current size.',
      },
      width: {
        type: 'integer',
        minimum: 16,
        maximum: 4096,
        description:
          'Target width in pixels; height scales proportionally when omitted.',
      },
      height: {
        type: 'integer',
        minimum: 16,
        maximum: 4096,
        description:
          'Target height in pixels; width scales proportionally when omitted.',
      },
    }),
    outputSchema: CANVAS_ASSET_OUTPUT,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      return runCanvas(ctx, 'resize_image', [src], () =>
        resizeCanvas(src.blob, src.mimeType, src, args),
      );
    },
  },
  {
    name: 'rotate_flip_image',
    title: 'Rotate or flip image',
    description:
      'Rotate an image locally by quarter turns and/or mirror it horizontally or vertically.',
    inputSchema: obj({
      asset_id: assetId,
      rotate: {
        type: 'integer',
        enum: [-270, -180, -90, 0, 90, 180, 270],
        description:
          'Clockwise rotation in degrees (negative rotates counter-clockwise).',
      },
      flip: {
        type: 'string',
        enum: ['none', 'horizontal', 'vertical'],
        description: 'Mirror direction applied to the image.',
      },
    }),
    outputSchema: CANVAS_ASSET_OUTPUT,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      return runCanvas(ctx, 'rotate_flip_image', [src], () =>
        rotateFlipCanvas(src.blob, src.mimeType, args),
      );
    },
  },
  {
    name: 'adjust_image',
    title: 'Adjust image colors',
    description:
      'Adjust an image locally for brightness, contrast, saturation, gamma, or hue.',
    inputSchema: obj({
      asset_id: assetId,
      brightness: {
        type: 'number',
        minimum: -1,
        maximum: 1,
        description: 'Brightness offset (0 = unchanged; positive brightens).',
      },
      contrast: {
        type: 'number',
        minimum: 0,
        maximum: 3,
        description: 'Contrast multiplier (1 = unchanged).',
      },
      saturation: {
        type: 'number',
        minimum: 0,
        maximum: 3,
        description:
          'Color saturation multiplier (0 = grayscale, 1 = unchanged).',
      },
      gamma: {
        type: 'number',
        minimum: 0.1,
        maximum: 4,
        description: 'Gamma correction factor (1 = unchanged).',
      },
      hue: {
        type: 'number',
        minimum: -180,
        maximum: 180,
        description: 'Hue rotation angle in degrees (0 = unchanged).',
      },
    }),
    outputSchema: FFMPEG_ASSET_OUTPUT,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      return runFfmpeg(
        ctx,
        'adjust_image',
        [src],
        adjustJob(src.mimeType, args),
      );
    },
  },
  {
    name: 'filter_image',
    title: 'Apply image filter',
    description: 'Apply a preset visual filter effect to an image locally.',
    inputSchema: obj(
      {
        asset_id: assetId,
        filter: {
          type: 'string',
          enum: Object.keys(FILTERS),
          description: 'Preset visual effect to apply.',
        },
      },
      ['filter'],
    ),
    outputSchema: FFMPEG_ASSET_OUTPUT,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      return runFfmpeg(
        ctx,
        'filter_image',
        [src],
        filterJob(src.mimeType, args),
      );
    },
  },
  {
    name: 'add_text',
    title: 'Add text to image',
    description: 'Render a caption or title onto an image.',
    inputSchema: obj(
      {
        asset_id: assetId,
        text: {
          type: 'string',
          maxLength: 200,
          description: 'Caption or title text to draw onto the image.',
        },
        position: {
          type: 'string',
          enum: [...POSITIONS],
          description:
            'Placement of the text block on the image (default bottom).',
        },
        size: {
          type: 'string',
          enum: ['small', 'medium', 'large'],
          description:
            'Relative font size scaled to the image dimensions (default medium).',
        },
        color: {
          type: 'string',
          enum: Object.keys(COLORS),
          description: 'Text fill color (default white).',
        },
        style: {
          type: 'string',
          enum: ['outline', 'box', 'plain'],
          description:
            'Legibility treatment behind or around the text (default outline).',
        },
      },
      ['text'],
    ),
    outputSchema: ADD_TEXT_OUTPUT,
    untrusted: true,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      const blob = await drawText(src.blob, src.mimeType, args);
      const asset = await ctx.board.add({
        mimeType: blob.type,
        blob,
        width: src.width,
        height: src.height,
        source: 'add_text',
        parents: [src.id],
        prompt: String(args.text),
      });
      return created(asset);
    },
  },
  {
    name: 'combine_images',
    title: 'Combine images',
    description:
      'Place 2 to 4 images side by side, stacked, or in a 2x2 grid as one new image.',
    inputSchema: obj(
      {
        asset_ids: assetIds(2, 4),
        layout: {
          type: 'string',
          enum: ['horizontal', 'vertical', 'grid'],
          description: 'Arrangement of the input images (default horizontal).',
        },
        gap: {
          type: 'integer',
          minimum: 0,
          maximum: 64,
          description: 'White spacing between images in pixels.',
        },
        cell_size: {
          type: 'integer',
          minimum: 128,
          maximum: 1536,
          description: 'Size of each tile in pixels (default 768).',
        },
      },
      ['asset_ids'],
    ),
    outputSchema: CANVAS_ASSET_OUTPUT,
    async execute(args, ctx) {
      const inputs = manyAssets(ctx, args.asset_ids, 2, 4);
      return runCanvas(ctx, 'combine_images', inputs, () =>
        combineCanvas(
          inputs.map((a) => a.blob),
          args,
        ),
      );
    },
  },
  {
    name: 'make_animation',
    title: 'Create animation',
    description:
      'Turn 2 to 12 images into an animation (GIF, MP4 or animated WebP), one image per frame.',
    inputSchema: obj(
      {
        asset_ids: assetIds(2, 12),
        format: {
          type: 'string',
          enum: ['gif', 'mp4', 'webp'],
          description: 'Output animation container format (default gif).',
        },
        seconds_per_frame: {
          type: 'number',
          minimum: 0.1,
          maximum: 5,
          description: 'Display duration per frame in seconds.',
        },
        width: {
          type: 'integer',
          minimum: 128,
          maximum: 1280,
          description: 'Output width in pixels; frames are scaled to fit.',
        },
        height: {
          type: 'integer',
          minimum: 128,
          maximum: 1280,
          description:
            'Output height in pixels (defaults to width); frames are scaled to fit.',
        },
      },
      ['asset_ids'],
    ),
    outputSchema: FFMPEG_ASSET_OUTPUT,
    async execute(args, ctx) {
      const inputs = manyAssets(ctx, args.asset_ids, 2, 12);
      const job = animationJob(
        inputs.map((a) => a.mimeType),
        args,
      );
      return runFfmpeg(ctx, 'make_animation', inputs, job, job.size);
    },
  },
  {
    name: 'convert_image',
    title: 'Convert image format',
    description: 'Convert an image locally to PNG, JPEG, or WebP.',
    inputSchema: obj(
      {
        asset_id: assetId,
        format: {
          type: 'string',
          enum: ['png', 'jpeg', 'webp'],
          description: 'Target image file format.',
        },
        quality: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description:
            'Encoding quality for JPEG and WebP (higher preserves more detail).',
        },
      },
      ['format'],
    ),
    outputSchema: CANVAS_ASSET_OUTPUT,
    async execute(args, ctx) {
      const src = stillImage(ctx.board.target(args.asset_id));
      return runCanvas(ctx, 'convert_image', [src], () =>
        convertCanvas(src.blob, args),
      );
    },
  },
];
