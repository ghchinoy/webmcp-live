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

import { afterEach, describe, expect, it } from 'vitest';
import type { Board } from './board';
import { FfmpegRunner } from './ffmpeg';
import { decodeImageSizes, parseImageHeaderSize } from './media';
import {
  context,
  freshBoard,
  pixel,
  sharedFfmpeg,
  testPng,
} from './test-utils';
import { nearestAspect, TOOLS } from './tools';

const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
let board: Board;

async function seed(width = 64, height = 48) {
  board = await freshBoard();
  return board.add({
    mimeType: 'image/png',
    blob: await testPng(width, height),
    width,
    height,
    source: 'upload',
    parents: [],
  });
}

afterEach(async () => {
  await board?.clear();
  board?.close();
});

describe('tools (real ffmpeg.wasm)', () => {
  it('crops the selected image by default and selects the result', async () => {
    const src = await seed();
    const out = await tool('crop_image').execute(
      { left: 0, right: 0.5 },
      context(board),
    );
    expect(out.result).toMatchObject({
      width: 32,
      height: 48,
      parents: [src.id],
      selected: true,
    });
    expect(board.selectedId).toBe(out.result.asset_id);
    expect(await pixel(out.asset!.blob, 30, 10)).toEqual([255, 0, 0]);
  });

  it('rotates, filters, resizes and converts', async () => {
    await seed();
    const ctx = context(board);
    expect(
      (await tool('rotate_flip_image').execute({ rotate: 90 }, ctx)).result,
    ).toMatchObject({ width: 48, height: 64 });
    const gray = await tool('filter_image').execute(
      { filter: 'grayscale' },
      ctx,
    );
    const [r, g, b] = await pixel(gray.asset!.blob, 5, 5);
    expect(Math.abs(r - g) + Math.abs(g - b)).toBeLessThan(6);
    expect(
      (await tool('resize_image').execute({ width: 24 }, ctx)).result,
    ).toMatchObject({ width: 24, height: 32 });
    expect(
      (
        await tool('convert_image').execute(
          { format: 'jpeg', quality: 70 },
          ctx,
        )
      ).result,
    ).toMatchObject({ mime_type: 'image/jpeg' });
    expect(
      (
        await tool('adjust_image').execute(
          { brightness: 0.2, saturation: 1.5 },
          ctx,
        )
      ).result.source,
    ).toBe('adjust_image');
  });

  it('combines images and makes GIF and MP4 animations', async () => {
    const a = await seed();
    const b = await board.add({
      mimeType: 'image/png',
      blob: await testPng(48, 48),
      width: 48,
      height: 48,
      source: 'upload',
      parents: [],
    });
    const ctx = context(board);
    const row = await tool('combine_images').execute(
      { asset_ids: [a.id, b.id], layout: 'horizontal', cell_size: 128 },
      ctx,
    );
    expect(row.result).toMatchObject({ height: 128, width: 128 + 170 });
    const gif = await tool('make_animation').execute(
      { asset_ids: [a.id, b.id], width: 128, seconds_per_frame: 0.2 },
      ctx,
    );
    expect(gif.result).toMatchObject({
      mime_type: 'image/gif',
      kind: 'animation',
      width: 128,
      height: 128,
    });
    expect(gif.asset!.blob.size).toBeGreaterThan(100);
    const rectGif = await tool('make_animation').execute(
      {
        asset_ids: [a.id, b.id],
        width: 161,
        height: 129,
        seconds_per_frame: 0.2,
      },
      ctx,
    );
    expect(rectGif.result).toMatchObject({
      mime_type: 'image/gif',
      kind: 'animation',
      width: 162,
      height: 130,
    });
    const mp4 = await tool('make_animation').execute(
      {
        asset_ids: [a.id, b.id],
        format: 'mp4',
        width: 160,
        height: 128,
        seconds_per_frame: 0.2,
      },
      ctx,
    );
    expect(mp4.result).toMatchObject({
      mime_type: 'video/mp4',
      width: 160,
      height: 128,
    });
    const head = new Uint8Array(
      await mp4.asset!.blob.slice(4, 8).arrayBuffer(),
    );
    expect(String.fromCharCode(...head)).toBe('ftyp');
  });

  it('runs basic geometry, collage, and convert tools on OffscreenCanvas without loading ffmpeg.wasm', async () => {
    const a = await seed(64, 48);
    const b = await board.add({
      mimeType: 'image/png',
      blob: await testPng(48, 48),
      width: 48,
      height: 48,
      source: 'upload',
      parents: [],
    });
    const coldFfmpeg = new FfmpegRunner();
    const ctx = { ...context(board), ffmpeg: coldFfmpeg };
    const cropped = await tool('crop_image').execute(
      { asset_id: a.id, aspect_ratio: '1:1' },
      ctx,
    );
    expect(cropped.result).toMatchObject({ width: 48, height: 48 });
    expect(typeof cropped.result.canvas_ms).toBe('number');

    const resized = await tool('resize_image').execute(
      { asset_id: a.id, scale: 0.5 },
      ctx,
    );
    expect(resized.result).toMatchObject({ width: 32, height: 24 });

    const rotated = await tool('rotate_flip_image').execute(
      { asset_id: a.id, rotate: 90 },
      ctx,
    );
    expect(rotated.result).toMatchObject({ width: 48, height: 64 });

    const combined = await tool('combine_images').execute(
      { asset_ids: [a.id, b.id], layout: 'horizontal', cell_size: 128 },
      ctx,
    );
    expect(combined.result).toMatchObject({ width: 298, height: 128 });

    const converted = await tool('convert_image').execute(
      { asset_id: a.id, format: 'webp', quality: 80 },
      ctx,
    );
    expect(converted.result).toMatchObject({ mime_type: 'image/webp' });
    expect(coldFfmpeg.firstLoadMs).toBeNull();
  });

  it('parses PNG, JPEG, WebP, and GIF dimensions from headers without full decode', async () => {
    const c = new OffscreenCanvas(90, 54);
    c.getContext('2d')!.fillRect(0, 0, 90, 54);
    for (const type of ['image/png', 'image/jpeg', 'image/webp'] as const) {
      const blob = await c.convertToBlob({ type, quality: 0.85 });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      expect(parseImageHeaderSize(bytes), type).toEqual({
        width: 90,
        height: 54,
      });
    }
    // Minimal GIF89a header: 320x240 little-endian at bytes 6..9.
    const gifHeader = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00,
    ]);
    expect(parseImageHeaderSize(gifHeader)).toEqual({
      width: 320,
      height: 240,
    });
  });

  it('draws text with canvas', async () => {
    const src = await seed(400, 300);
    const out = await tool('add_text').execute(
      { text: 'Hello', position: 'center', color: 'yellow', size: 'large' },
      context(board),
    );
    expect(out.result).toMatchObject({
      width: 400,
      height: 300,
      parents: [src.id],
    });
  });

  async function captionedJpeg() {
    // generate_image (JPEG) + add_text: the combination that crashed the
    // wasm mjpeg encoder on the deployed site.
    board = await freshBoard();
    const c = new OffscreenCanvas(896, 1200);
    const g = c.getContext('2d')!;
    g.fillStyle = '#c63';
    g.fillRect(0, 0, 896, 1200);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    await board.add({
      mimeType: 'image/jpeg',
      blob,
      width: 896,
      height: 1200,
      source: 'generate_image',
      parents: [],
    });
    return (
      await tool('add_text').execute(
        { text: 'WIDOWS BAY', position: 'top', size: 'large' },
        context(board),
      )
    ).asset!;
  }

  it('edits a captioned JPEG with ffmpeg (sepia, grayscale, saturation 0)', async () => {
    await captionedJpeg();
    sharedFfmpeg.cancel(); // first call on a fresh core, as on the deployed site
    const ctx = context(board);
    for (const [name, args] of [
      ['filter_image', { filter: 'sepia' }],
      ['filter_image', { filter: 'grayscale' }],
      ['adjust_image', { saturation: 0 }],
    ] as const) {
      const out = await tool(name).execute({ ...args }, ctx);
      expect(out.result).toMatchObject({
        mime_type: 'image/jpeg',
        width: 896,
        height: 1200,
      });
    }
  });

  it('replaces a crashed ffmpeg worker so later calls still work', async () => {
    const captioned = await captionedJpeg();
    sharedFfmpeg.cancel(); // the trap shows up on a freshly loaded core
    const restarts = sharedFfmpeg.restarts;
    // Optimal Huffman tables on this image trap the wasm core.
    const crash = sharedFfmpeg.run(
      {
        inputs: ['in.jpg'],
        args: ['-i', 'in.jpg', '-frames:v', '1', '-q:v', '5', '-y', 'out.jpg'],
        output: 'out.jpg',
        mimeType: 'image/jpeg',
      },
      [captioned.blob],
    );
    await expect(crash).rejects.toThrow(
      /ffmpeg crashed: .*memory access out of bounds/,
    );
    expect(sharedFfmpeg.restarts).toBe(restarts + 1);
    const out = await tool('filter_image').execute(
      { filter: 'grayscale' },
      context(board),
    );
    expect(out.result.width).toBe(896);
  });

  it('reports actionable errors', async () => {
    await seed();
    await expect(
      tool('crop_image').execute({ asset_id: 'nope' }, context(board)),
    ).rejects.toThrow(/list_assets/);
    await expect(
      tool('filter_image').execute({ filter: 'drawtext=x' }, context(board)),
    ).rejects.toThrow(/must be one of/);
  });

  it('cancels a running ffmpeg job', async () => {
    const a = await seed(1024, 1024);
    const ac = new AbortController();
    const p = tool('make_animation').execute(
      {
        asset_ids: [a.id, a.id, a.id, a.id],
        format: 'mp4',
        width: 1280,
        seconds_per_frame: 5,
      },
      context(board, undefined, ac.signal),
    );
    setTimeout(() => ac.abort(), 300);
    await expect(p).rejects.toThrow();
    // The runner recovers with a fresh worker.
    expect(
      (
        await tool('rotate_flip_image').execute(
          { asset_id: a.id, flip: 'vertical' },
          context(board),
        )
      ).result.width,
    ).toBe(1024);
  });

  it('calls the image API for generate and edit', async () => {
    await seed();
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const png = await testPng(32, 32);
    const b64 = btoa(
      String.fromCharCode(...new Uint8Array(await png.arrayBuffer())),
    );
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return new Response(
        JSON.stringify({
          mime_type: 'image/png',
          data: b64,
          model: 'm',
          millis: 7,
        }),
      );
    }) as unknown as typeof fetch;
    const gen = await tool('generate_image').execute(
      { prompt: 'a fox', aspect_ratio: '16:9' },
      context(board, fakeFetch),
    );
    expect(gen.result).toMatchObject({
      source: 'generate_image',
      prompt: 'a fox',
      model_ms: 7,
      width: 32,
    });
    const edit = await tool('edit_image').execute(
      { instruction: 'night' },
      context(board, fakeFetch),
    );
    expect(edit.result.parents).toEqual([gen.result.asset_id]);
    expect(calls[0]).toEqual({
      url: '/api/images/generate',
      body: { prompt: 'a fox', aspect_ratio: '16:9', quality: 'fast' },
    });
    expect(String(calls[1].body.image)).toMatch(/^data:image\/png;base64,/);
    expect(calls[1].body.quality).toBe('fast');
    expect(gen.result).toMatchObject({ quality: 'fast', model: 'm' });
    // quality "high" unlocks the extra ratios; fast rejects them with a hint.
    await tool('generate_image').execute(
      { prompt: 'a fox', aspect_ratio: '21:9', quality: 'high' },
      context(board, fakeFetch),
    );
    expect(calls[2].body).toEqual({
      prompt: 'a fox',
      aspect_ratio: '21:9',
      quality: 'high',
    });
    await expect(
      tool('generate_image').execute(
        { prompt: 'x', aspect_ratio: '21:9' },
        context(board, fakeFetch),
      ),
    ).rejects.toThrow(/needs quality "high"/);
    await expect(
      tool('edit_image').execute(
        { instruction: 'x', quality: 'gemini-3-pro-image' },
        context(board, fakeFetch),
      ),
    ).rejects.toThrow(/quality must be one of fast, high/);
    expect(calls).toHaveLength(3);
    // The model and tier are stored with the asset (caption badge, redo).
    expect(board.get(String(gen.result.asset_id))).toMatchObject({
      model: 'm',
      quality: 'fast',
    });
    expect(gen.result.quality).toBe('fast');

    // Reference assets can be passed to generate_image and edit_image.
    const refGen = await tool('generate_image').execute(
      {
        prompt: 'in this style',
        reference_asset_ids: [String(gen.result.asset_id)],
        quality: 'high',
      },
      context(board, fakeFetch),
    );
    expect(refGen.result.parents).toEqual([gen.result.asset_id]);
    expect(Array.isArray(calls[3].body.images)).toBe(true);
    expect((calls[3].body.images as string[])[0]).toMatch(
      /^data:image\/png;base64,/,
    );

    const refEdit = await tool('edit_image').execute(
      {
        asset_id: gen.result.asset_id,
        instruction: 'transfer palette',
        reference_asset_ids: [String(edit.result.asset_id)],
      },
      context(board, fakeFetch),
    );
    expect(refEdit.result.parents).toEqual([
      gen.result.asset_id,
      edit.result.asset_id,
    ]);
    expect((calls[4].body.images as string[])[0]).toMatch(
      /^data:image\/png;base64,/,
    );

    // Undocumented asset_id is ignored by generate_image; only reference_asset_ids applies.
    const ignoredAssetId = await tool('generate_image').execute(
      {
        prompt: 'without refs',
        asset_id: String(gen.result.asset_id),
      },
      context(board, fakeFetch),
    );
    expect(ignoredAssetId.result.parents).toEqual([]);
    expect(calls[5].body.images).toBeUndefined();
  });

  it('uploads images to the board via upload_image', async () => {
    const pngBlob = await testPng(48, 36);
    const file = new File([pngBlob], 'style-ref.png', { type: 'image/png' });
    let gotPrompt: string | undefined;
    let usedInteractionWrapper = false;
    const out = await tool('upload_image').execute(
      { prompt: 'Pick a style reference photo' },
      {
        ...context(board),
        requestUserInteraction: async (cb) => {
          usedInteractionWrapper = true;
          return cb();
        },
        pickFiles: async (p) => {
          gotPrompt = p;
          return [file];
        },
      },
    );
    expect(gotPrompt).toBe('Pick a style reference photo');
    expect(usedInteractionWrapper).toBe(true);
    expect(out.result).toMatchObject({
      source: 'upload',
      width: 48,
      height: 36,
      count: 1,
      selected: true,
    });
    expect(out.asset?.name).toBe('style-ref.png');
  });

  it('batches multi-file upload_image into one transaction and change event while preserving order', async () => {
    board = await freshBoard();
    const files = [
      new File([await testPng(32, 24)], 'first.png', { type: 'image/png' }),
      new File(['not an image'], 'notes.txt', { type: 'text/plain' }),
      new File([await testPng(48, 36)], 'second.png', { type: 'image/png' }),
      new File([await testPng(64, 48)], 'third.png', { type: 'image/png' }),
    ];

    let readwriteTxCount = 0;
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
      if (mode === 'readwrite') readwriteTxCount++;
      return origTx.call(this, storeNames, mode, options);
    };

    let changeCount = 0;
    board.addEventListener('change', () => changeCount++);

    try {
      const out = await tool('upload_image').execute(
        {},
        {
          ...context(board),
          pickFiles: async () => files,
        },
      );

      expect(readwriteTxCount).toBe(1);
      expect(changeCount).toBe(1);

      const list = board.list();
      expect(list.map((a) => [a.name, a.width, a.height])).toEqual([
        ['first.png', 32, 24],
        ['second.png', 48, 36],
        ['third.png', 64, 48],
      ]);
      expect(board.selectedId).toBe(list[2].id);
      expect(out.result).toMatchObject({
        asset_id: list[2].id,
        source: 'upload',
        width: 64,
        height: 48,
        count: 3,
        selected: true,
        uploaded: list.map((a) => a.id),
      });

      // Verify persistence across reload.
      const name = (board as unknown as { dbName: string }).dbName;
      const { Board } = await import('./board');
      const again = new Board(name);
      await again.open();
      expect(again.list().map((a) => a.id)).toEqual(list.map((a) => a.id));
      expect(again.selectedId).toBe(list[2].id);
      again.close();
    } finally {
      IDBDatabase.prototype.transaction = origTx;
    }
  });

  it('leaves board unchanged and resets inFlightUpload when upload_image decode fails', async () => {
    const existing = await seed(32, 24);
    let changeCount = 0;
    board.addEventListener('change', () => changeCount++);

    const validFile = new File([await testPng(40, 30)], 'ok.png', {
      type: 'image/png',
    });
    const corruptFile = new File(
      [new Uint8Array([0, 1, 2, 3, 4])],
      'corrupt.png',
      { type: 'image/png' },
    );

    await expect(
      tool('upload_image').execute(
        {},
        {
          ...context(board),
          pickFiles: async () => [validFile, corruptFile],
        },
      ),
    ).rejects.toThrow();

    expect(changeCount).toBe(0);
    expect(board.list().map((a) => a.id)).toEqual([existing.id]);
    expect(board.selectedId).toBe(existing.id);

    // Subsequent upload_image must succeed (inFlightUpload was cleared).
    const recovered = await tool('upload_image').execute(
      {},
      {
        ...context(board),
        pickFiles: async () => [validFile],
      },
    );
    expect(recovered.result).toMatchObject({
      count: 1,
      width: 40,
      height: 30,
      selected: true,
    });
    expect(board.list()).toHaveLength(2);
  });
});

describe('board', () => {
  it('persists assets in IndexedDB', async () => {
    const a = await seed();
    const name = (board as unknown as { dbName: string }).dbName;
    board.close();
    const { Board } = await import('./board');
    const again = new Board(name);
    await again.open();
    expect(again.get(a.id)?.width).toBe(64);
    expect(await (again.get(a.id)!.blob as Blob).arrayBuffer()).toBeInstanceOf(
      ArrayBuffer,
    );
    await again.delete(a.id);
    expect(again.list()).toHaveLength(0);
    board = again;
  });

  it('addMany preserves order, default naming, selection, persistence, and batches writes', async () => {
    board = await freshBoard();
    let readwriteTxCount = 0;
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
      if (mode === 'readwrite') readwriteTxCount++;
      return origTx.call(this, storeNames, mode, options);
    };

    let changeCount = 0;
    board.addEventListener('change', () => changeCount++);

    try {
      const added = await board.addMany([
        {
          mimeType: 'image/png',
          blob: await testPng(16, 16),
          width: 16,
          height: 16,
          source: 'upload',
          parents: [],
        },
        {
          mimeType: 'image/png',
          blob: await testPng(24, 24),
          width: 24,
          height: 24,
          source: 'upload',
          parents: [],
          name: 'custom.png',
        },
        {
          mimeType: 'image/png',
          blob: await testPng(32, 32),
          width: 32,
          height: 32,
          source: 'upload',
          parents: [],
        },
      ]);

      expect(readwriteTxCount).toBe(1);
      expect(changeCount).toBe(1);
      expect(added).toHaveLength(3);
      expect(added.map((a) => a.name)).toEqual([
        'upload 1',
        'custom.png',
        'upload 3',
      ]);
      expect(added[0].createdAt).toBeLessThan(added[1].createdAt);
      expect(added[1].createdAt).toBeLessThan(added[2].createdAt);
      expect(board.list().map((a) => a.id)).toEqual(added.map((a) => a.id));
      expect(board.selectedId).toBe(added[2].id);

      const name = (board as unknown as { dbName: string }).dbName;
      const { Board } = await import('./board');
      const again = new Board(name);
      await again.open();
      expect(again.list().map((a) => a.id)).toEqual(added.map((a) => a.id));
      expect(again.selectedId).toBe(added[2].id);
      again.close();
    } finally {
      IDBDatabase.prototype.transaction = origTx;
    }
  });

  it('addMany([]) is a no-op with no transaction or change event', async () => {
    const existing = await seed();
    let readwriteTxCount = 0;
    const origTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
      if (mode === 'readwrite') readwriteTxCount++;
      return origTx.call(this, storeNames, mode, options);
    };

    let changeCount = 0;
    board.addEventListener('change', () => changeCount++);

    try {
      const added = await board.addMany([]);
      expect(added).toEqual([]);
      expect(readwriteTxCount).toBe(0);
      expect(changeCount).toBe(0);
      expect(board.selectedId).toBe(existing.id);
      expect(board.list().map((a) => a.id)).toEqual([existing.id]);
    } finally {
      IDBDatabase.prototype.transaction = origTx;
    }
  });

  it('addMany leaves board state unchanged when the IndexedDB transaction aborts', async () => {
    const existing = await seed();
    let changeCount = 0;
    board.addEventListener('change', () => changeCount++);

    const db = (board as unknown as { db: IDBDatabase }).db;
    const origTx = db.transaction.bind(db);
    db.transaction = ((
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) => {
      const tx = origTx(storeNames, mode, options);
      if (mode === 'readwrite') {
        queueMicrotask(() => tx.abort());
      }
      return tx;
    }) as typeof db.transaction;

    try {
      await expect(
        board.addMany([
          {
            mimeType: 'image/png',
            blob: await testPng(20, 20),
            width: 20,
            height: 20,
            source: 'upload',
            parents: [],
          },
        ]),
      ).rejects.toThrow();

      expect(changeCount).toBe(0);
      expect(board.list().map((a) => a.id)).toEqual([existing.id]);
      expect(board.selectedId).toBe(existing.id);
    } finally {
      db.transaction = origTx;
    }
  });

  it('decodeImageSizes decodes dimensions in input order with bounded concurrency', async () => {
    expect(await decodeImageSizes([])).toEqual([]);
    const blobs = await Promise.all([
      testPng(32, 16),
      testPng(48, 24),
      testPng(64, 32),
      testPng(80, 40),
      testPng(96, 48),
    ]);
    const dims = await decodeImageSizes(blobs, 2);
    expect(dims).toEqual([
      { width: 32, height: 16 },
      { width: 48, height: 24 },
      { width: 64, height: 32 },
      { width: 80, height: 40 },
      { width: 96, height: 48 },
    ]);
  });
});

describe('delete and undo', () => {
  it('deletes, selects the neighbour, and restores in place', async () => {
    board = await freshBoard();
    const add = async (n: number) =>
      board.add({
        mimeType: 'image/png',
        blob: await testPng(),
        width: 64,
        height: 48,
        source: 'upload',
        parents: [],
        name: `t${n}`,
      });
    const [a, b, c] = [await add(0), await add(1), await add(2)];
    board.select(b.id);
    const events: { ids: string[]; sel: string | null }[] = [];
    board.addEventListener('removed', (e) => {
      const r = e as unknown as {
        assets: { id: string }[];
        selectedId: string | null;
      };
      events.push({ ids: r.assets.map((x) => x.id), sel: r.selectedId });
    });
    await board.delete(b.id);
    expect(board.selectedId).toBe(c.id);
    expect(events).toEqual([{ ids: [b.id], sel: b.id }]);
    await board.restore([b], b.id);
    expect(board.list().map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    expect(board.selectedId).toBe(b.id);
    // Persisted: a fresh Board on the same database sees it.
    const name = (board as unknown as { dbName: string }).dbName;
    const { Board } = await import('./board');
    const again = new Board(name);
    await again.open();
    expect(again.list().map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    again.close();
  });

  it('clear_board removes everything and can be undone; delete_asset says undo is available', async () => {
    const src = await seed();
    await board.add({
      mimeType: 'image/png',
      blob: await testPng(),
      width: 64,
      height: 48,
      source: 'upload',
      parents: [],
    });
    let removed: unknown[] = [];
    board.addEventListener(
      'removed',
      (e) => (removed = (e as unknown as { assets: unknown[] }).assets),
    );
    const out = await tool('clear_board').execute({}, context(board));
    expect(out.result).toEqual({ deleted: 2, undo_available: true });
    expect(board.list()).toHaveLength(0);
    await board.restore(removed as never[]);
    expect(board.list()).toHaveLength(2);
    expect(
      (await tool('delete_asset').execute({ asset_id: src.id }, context(board)))
        .result,
    ).toMatchObject({ deleted: src.id, undo_available: true });
    expect(tool('clear_board').consequential).toBe(true);
  });
});

describe('nearestAspect', () => {
  it('maps image sizes to the closest supported ratio', () => {
    expect(nearestAspect(1024, 1024)).toBe('1:1');
    expect(nearestAspect(896, 1200)).toBe('3:4');
    expect(nearestAspect(848, 1264)).toBe('2:3');
    expect(nearestAspect(1536, 2752)).toBe('9:16');
    expect(nearestAspect(1344, 576)).toBe('21:9');
  });
});

describe('WebMCP tool schema hygiene', () => {
  it('gives every tool a title, bounded agent-agnostic description, and described input parameters', () => {
    expect(TOOLS.length).toBeGreaterThan(0);
    for (const t of TOOLS) {
      expect((t.title ?? '').trim(), `${t.name} title`).not.toBe('');
      expect(t.description.trim(), `${t.name} description`).not.toBe('');
      expect(
        [...t.description].length,
        `${t.name} description length`,
      ).toBeLessThanOrEqual(1024);
      expect(t.description, `${t.name} leaks model name`).not.toMatch(
        /nano banana/i,
      );
      expect(t.inputSchema.type, `${t.name} schema type`).toBe('object');
      const props = (t.inputSchema.properties ?? {}) as Record<
        string,
        { description?: unknown }
      >;
      for (const [propName, prop] of Object.entries(props)) {
        expect(
          typeof prop.description === 'string' &&
            prop.description.trim().length > 0,
          `${t.name}.${propName} missing description`,
        ).toBe(true);
        expect(
          String(prop.description),
          `${t.name}.${propName} leaks model name`,
        ).not.toMatch(/nano banana/i);
      }
    }
  });

  it('declares combine_images.cell_size and make_animation.height with handler bounds', () => {
    const combineProps = (tool('combine_images').inputSchema.properties ??
      {}) as Record<string, Record<string, unknown>>;
    expect(combineProps.cell_size).toMatchObject({
      type: 'integer',
      minimum: 128,
      maximum: 1536,
    });
    expect(String(combineProps.cell_size.description)).toContain('768');

    const animProps = (tool('make_animation').inputSchema.properties ??
      {}) as Record<string, Record<string, unknown>>;
    expect(animProps.height).toMatchObject({
      type: 'integer',
      minimum: 128,
      maximum: 1280,
    });

    const genProps = (tool('generate_image').inputSchema.properties ??
      {}) as Record<string, Record<string, unknown>>;
    expect(genProps.asset_id).toBeUndefined();
  });

  it('requires every consequential tool description to instruct user confirmation', () => {
    const consequential = TOOLS.filter((t) => t.consequential);
    expect(consequential.map((t) => t.name)).toEqual([
      'delete_asset',
      'clear_board',
    ]);
    for (const t of consequential) {
      expect(
        t.description,
        `${t.name} missing user confirmation guidance`,
      ).toMatch(/confirm with the user/i);
    }
  });

  it('marks every prompt- or name-returning tool with untrusted: true', () => {
    const expectedUntrusted = [
      'list_assets',
      'describe_board',
      'select_asset',
      'upload_image',
      'generate_image',
      'edit_image',
      'add_text',
    ];
    for (const name of expectedUntrusted) {
      expect(tool(name).untrusted, `${name} missing untrusted: true`).toBe(
        true,
      );
    }
  });

  it('gives every tool a bounded, agent-agnostic object outputSchema with described properties and valid required keys', () => {
    interface SchemaNode {
      type?: string | string[];
      description?: unknown;
      properties?: Record<string, SchemaNode>;
      required?: unknown;
      items?: SchemaNode;
    }

    const checkObjectSchema = (node: SchemaNode, path: string) => {
      const props = node.properties ?? {};
      expect(
        Object.keys(props).length,
        `${path} has no properties`,
      ).toBeGreaterThan(0);
      if (node.required !== undefined) {
        expect(Array.isArray(node.required), `${path}.required is array`).toBe(
          true,
        );
        const req = node.required as string[];
        expect(new Set(req).size, `${path}.required has duplicates`).toBe(
          req.length,
        );
        for (const key of req) {
          expect(
            Object.prototype.hasOwnProperty.call(props, key),
            `${path}.required references undeclared key "${key}"`,
          ).toBe(true);
        }
      }
      for (const [propName, prop] of Object.entries(props)) {
        const propPath = `${path}.${propName}`;
        expect(
          typeof prop.description === 'string' &&
            prop.description.trim().length > 0,
          `${propPath} missing description`,
        ).toBe(true);
        expect(
          String(prop.description),
          `${propPath} leaks model name`,
        ).not.toMatch(/nano banana/i);
        if (prop.properties) {
          checkObjectSchema(prop, propPath);
        }
        if (prop.items?.properties) {
          checkObjectSchema(prop.items, `${propPath}[]`);
        }
      }
    };

    expect(TOOLS).toHaveLength(17);
    for (const t of TOOLS) {
      expect(t.outputSchema, `${t.name} missing outputSchema`).toBeDefined();
      const schema = t.outputSchema as SchemaNode;
      expect(schema.type, `${t.name} outputSchema.type`).toBe('object');
      const byteLength = new TextEncoder().encode(
        JSON.stringify(schema),
      ).length;
      expect(
        byteLength,
        `${t.name} outputSchema byte length (${byteLength})`,
      ).toBeLessThanOrEqual(4096);
      checkObjectSchema(schema, `${t.name}.outputSchema`);
    }
  });

  it('matches runtime return keys and types against each tool outputSchema', async () => {
    interface SchemaNode {
      type?: string | string[];
      enum?: unknown[];
      properties?: Record<string, SchemaNode>;
      required?: string[];
      items?: SchemaNode;
    }

    const matchesType = (
      value: unknown,
      expected: string | string[] | undefined,
    ): boolean => {
      if (!expected) return true;
      const types = Array.isArray(expected) ? expected : [expected];
      return types.some((t) => {
        if (t === 'null') return value === null;
        if (t === 'array') return Array.isArray(value);
        if (t === 'integer')
          return typeof value === 'number' && Number.isInteger(value);
        if (t === 'object')
          return (
            typeof value === 'object' && value !== null && !Array.isArray(value)
          );
        return typeof value === t;
      });
    };

    const assertMatchesSchema = (
      schema: SchemaNode,
      value: unknown,
      path: string,
    ) => {
      expect(
        matchesType(value, schema.type),
        `${path} type mismatch: got ${JSON.stringify(value)}`,
      ).toBe(true);
      if (schema.enum) {
        expect(
          schema.enum,
          `${path} value ${JSON.stringify(value)} not in enum`,
        ).toContain(value);
      }
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        schema.properties
      ) {
        const record = value as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          expect(
            Object.prototype.hasOwnProperty.call(schema.properties, key),
            `${path} returned undeclared key "${key}"`,
          ).toBe(true);
          assertMatchesSchema(
            schema.properties[key],
            record[key],
            `${path}.${key}`,
          );
        }
        for (const reqKey of schema.required ?? []) {
          expect(
            Object.prototype.hasOwnProperty.call(record, reqKey),
            `${path} missing required key "${reqKey}"`,
          ).toBe(true);
        }
      }
      if (Array.isArray(value) && schema.items) {
        value.forEach((item, i) =>
          assertMatchesSchema(schema.items!, item, `${path}[${i}]`),
        );
      }
    };

    board = await freshBoard();
    const png = await testPng(32, 32);
    const b64 = btoa(
      String.fromCharCode(...new Uint8Array(await png.arrayBuffer())),
    );
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          mime_type: 'image/png',
          data: b64,
          model: 'test-model',
          millis: 12,
        }),
      )) as unknown as typeof fetch;

    const tested = new Set<string>();
    const runAndCheck = async (
      name: string,
      args: Record<string, unknown>,
      overrideCtx?: Partial<ReturnType<typeof context>>,
    ) => {
      const t = tool(name);
      const out = await t.execute(args, {
        ...context(board, fakeFetch),
        ...overrideCtx,
      });
      assertMatchesSchema(
        t.outputSchema as SchemaNode,
        out.result,
        `${name}.result`,
      );
      tested.add(name);
      return out.result;
    };

    // Empty board state (nullable selected fields).
    await runAndCheck('list_assets', {});
    await runAndCheck('describe_board', {});

    // Upload and populated board state.
    const uploaded = await runAndCheck(
      'upload_image',
      {},
      {
        pickFiles: async () => [
          new File([png], 'a.png', { type: 'image/png' }),
          new File([await testPng(32, 32)], 'b.png', { type: 'image/png' }),
        ],
      },
    );
    const uploadedIds = uploaded.uploaded as string[];
    await runAndCheck('list_assets', {});
    await runAndCheck('describe_board', {});
    await runAndCheck('select_asset', { asset_id: uploadedIds[0] });

    // AI generation and edit (including grounded search result parity).
    await runAndCheck('generate_image', { prompt: 'a sunset' });
    await runAndCheck('edit_image', { instruction: 'add clouds' });
    const bodies: Record<string, unknown>[] = [];
    const groundedFetch = (async (
      _url: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      bodies.push(
        JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      );
      return new Response(
        JSON.stringify({
          mime_type: 'image/png',
          data: b64,
          model: 'gemini-nano-banana-2.1',
          millis: 42,
          grounded: true,
          grounding: {
            web_queries: ['Sagrada Familia'],
            sources: [
              { title: 'Official Site', uri: 'https://sagradafamilia.org' },
              { title: 'Bad Link', uri: 'javascript:alert(1)' },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    const groundedOut = await runAndCheck(
      'generate_image',
      { prompt: 'Sagrada Familia' },
      { fetch: groundedFetch, groundImageSearch: () => true },
    );
    expect(bodies[0].ground_with_search).toBe(true);
    expect(groundedOut.grounded).toBe(true);
    const groundedGrounding = groundedOut.grounding as {
      sources?: { uri: string }[];
    };
    expect(groundedGrounding.sources).toEqual([
      { title: 'Official Site', uri: 'https://sagradafamilia.org' },
    ]);
    expect(board.get(String(groundedOut.asset_id))?.grounding).toEqual(
      groundedOut.grounding,
    );
    await runAndCheck(
      'edit_image',
      { instruction: 'match sunset', ground_with_search: false },
      { fetch: groundedFetch, groundImageSearch: () => true },
    );
    expect(bodies[1].ground_with_search).toBeUndefined();

    // Local canvas and FFmpeg transforms.
    await runAndCheck('add_text', { text: 'Hello' });
    await runAndCheck('crop_image', { left: 0, right: 0.5 });
    await runAndCheck('resize_image', { width: 32 });
    await runAndCheck('rotate_flip_image', { rotate: 90 });
    await runAndCheck('adjust_image', { brightness: 0.1 });
    await runAndCheck('filter_image', { filter: 'grayscale' });
    await runAndCheck('combine_images', {
      asset_ids: uploadedIds,
      cell_size: 128,
    });
    await runAndCheck('make_animation', {
      asset_ids: uploadedIds,
      width: 128,
      seconds_per_frame: 0.2,
    });
    await runAndCheck('convert_image', {
      asset_id: uploadedIds[0],
      format: 'jpeg',
      quality: 80,
    });

    // Deletions.
    await runAndCheck('delete_asset', { asset_id: uploadedIds[0] });
    await runAndCheck('clear_board', {});

    expect(tested.size).toBe(TOOLS.length);
  });
});
