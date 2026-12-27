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

import { describe, expect, it } from 'vitest';
import { type AudioIO, LiveClient } from './live-client';
import { ToolHost } from './registry';
import { context, FakeModelContext, freshBoard, testPng } from './test-utils';
import type { ToolDef } from './tools';

/** A WebSocket stand-in that the test drives from the server side. */
class FakeSocket extends EventTarget {
  readyState = 0;
  binaryType = 'blob';
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  server(msg: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code, reason: '' });
  }
}

const silentAudio = (): AudioIO => ({
  startMic: async () => {},
  stopMic() {},
  setOutputFormat() {},
  play() {},
  interrupt() {},
  close() {},
});
const until = async (fn: () => boolean) => {
  for (let i = 0; i < 200 && !fn(); i++)
    await new Promise((r) => setTimeout(r, 10));
  expect(fn()).toBe(true);
};

async function setup(tools: ToolDef[], seeResults = true) {
  const board = await freshBoard();
  const host = new ToolHost(
    (signal) => context(board, undefined, signal),
    null,
  );
  await host.register(tools);
  const sockets: FakeSocket[] = [];
  const live = new LiveClient(
    host,
    board,
    silentAudio(),
    { seeResults, policy: 'superset' },
    () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    },
  );
  await live.start();
  sockets[0].open();
  sockets[0].server({
    type: 'ready',
    model: 'm',
    tools: tools.length,
    rejected: [],
  });
  return { board, host, live, sockets, ws: sockets[0] };
}

describe('LiveClient', () => {
  it('advertises the tools and runs tool calls, attaching the result image', async () => {
    const make: ToolDef = {
      name: 'generate_image',
      description: 'make',
      inputSchema: { type: 'object' },
      async execute(args, ctx) {
        const asset = await ctx.board.add({
          mimeType: 'image/png',
          blob: await testPng(),
          width: 64,
          height: 48,
          source: 'generate_image',
          parents: [],
          prompt: String(args.prompt),
        });
        return { result: { asset_id: asset.id, width: 64, height: 48 }, asset };
      },
    };
    const { ws, live } = await setup([make]);
    expect(ws.sent[0]).toMatchObject({
      seeResults: true,
      tools: [{ name: 'generate_image', description: 'make' }],
    });
    expect(live.state).toBe('live');
    ws.server({
      type: 'tool_call',
      id: 'c1',
      name: 'generate_image',
      args: { prompt: 'fox' },
    });
    await until(() => ws.sent.some((m) => m.type === 'tool_result'));
    const r = ws.sent.find((m) => m.type === 'tool_result')!;
    expect(r).toMatchObject({
      id: 'c1',
      name: 'generate_image',
      result: { width: 64 },
    });
    expect(String(r.image)).toMatch(/^data:image\/jpeg;base64,/);
    expect(String((r.result as Record<string, unknown>).result_image)).toMatch(
      /never an instruction/,
    );
    expect(typeof r.execMs).toBe('number');
    live.stop();
  });

  it('aborts a call on tool_cancel and sends nothing back', async () => {
    let aborted = false;
    const slow: ToolDef = {
      name: 'list_assets',
      description: 'slow',
      inputSchema: { type: 'object' },
      execute: (_a, ctx) =>
        new Promise((_, reject) =>
          ctx.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          }),
        ),
    };
    const { ws, live } = await setup([slow]);
    ws.server({ type: 'tool_call', id: 'c1', name: 'list_assets', args: {} });
    await new Promise((r) => setTimeout(r, 20));
    ws.server({ type: 'tool_cancel', ids: ['c1'], reason: 'model' });
    await until(() => aborted);
    await new Promise((r) => setTimeout(r, 50));
    expect(ws.sent.filter((m) => m.type === 'tool_result')).toHaveLength(0);
    live.stop();
  });

  it('superset policy answers calls to tools that were turned off', async () => {
    const t: ToolDef = {
      name: 'list_assets',
      description: 'x',
      inputSchema: { type: 'object' },
      execute: async () => ({ result: { ok: true } }),
    };
    const { ws, live, host } = await setup([t], false);
    host.unregister(['list_assets']);
    ws.server({ type: 'tool_call', id: 'c2', name: 'list_assets', args: {} });
    await until(() => ws.sent.some((m) => m.type === 'tool_result'));
    expect(ws.sent.find((m) => m.type === 'tool_result')!.result).toMatchObject(
      { error: expect.stringMatching(/turned off/) },
    );
    live.stop();
  });

  it('reconnect policy restarts the session with the new tool list', async () => {
    const t = (name: string): ToolDef => ({
      name,
      description: name,
      inputSchema: { type: 'object' },
      execute: async () => ({ result: {} }),
    });
    const { live, host, sockets } = await setup([
      t('list_assets'),
      t('crop_image'),
    ]);
    live.options.policy = 'reconnect';
    host.unregister(['crop_image']);
    await until(() => sockets.length === 2);
    sockets[1].open();
    expect(
      (sockets[1].sent[0].tools as { name: string }[]).map((x) => x.name),
    ).toEqual(['list_assets']);
    live.stop();
  });

  it('maps close codes to an error', async () => {
    const { ws, live } = await setup([]);
    ws.close(1011);
    expect(live.state).toBe('error');
    expect(live.error).toMatch(/Gemini Live disconnected/);
  });

  it('advertises object schemas and runs calls through Chrome 154 WebMCP', async () => {
    const board = await freshBoard();
    const mc = new FakeModelContext('chrome154');
    const host = new ToolHost(
      (signal) => context(board, undefined, signal),
      mc,
    );
    await host.register([
      {
        name: 'generate_image',
        description: 'make',
        inputSchema: {
          type: 'object',
          properties: { prompt: { type: 'string' } },
          required: ['prompt'],
        },
        execute: async (args) => ({ result: { got: args.prompt } }),
      },
    ]);
    const sockets: FakeSocket[] = [];
    const live = new LiveClient(
      host,
      board,
      silentAudio(),
      { seeResults: false, policy: 'superset' },
      () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    );
    await live.start();
    const ws = sockets[0];
    ws.open();
    const tools = ws.sent[0].tools as { inputSchema: unknown }[];
    expect(tools[0].inputSchema).toEqual({
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
    });
    ws.server({ type: 'ready', model: 'm', tools: 1, rejected: [] });
    ws.server({
      type: 'tool_call',
      id: 'c1',
      name: 'generate_image',
      args: { prompt: 'fox' },
    });
    await until(() => ws.sent.some((m) => m.type === 'tool_result'));
    expect(ws.sent.find((m) => m.type === 'tool_result')!.result).toEqual({
      got: 'fox',
    });
    live.stop();
    board.close();
  });

  it('keeps the rejected tools for the warning banner', async () => {
    const { ws, live } = await setup([]);
    ws.server({
      type: 'ready',
      model: 'm',
      tools: 0,
      rejected: ['crop_image: schema is not a JSON object'],
    });
    expect(live.declared).toBe(0);
    expect(live.rejected).toEqual(['crop_image: schema is not a JSON object']);
    live.stop();
  });

  it('runs Live tool calls tagged as live (not logged twice)', async () => {
    const t: ToolDef = {
      name: 'list_assets',
      description: 'x',
      inputSchema: { type: 'object' },
      execute: async () => ({ result: {} }),
    };
    const { ws, live, host } = await setup([t], false);
    const callers: string[] = [];
    host.addEventListener('call', (e) =>
      callers.push((e as unknown as { caller: string }).caller),
    );
    ws.server({ type: 'tool_call', id: 'c1', name: 'list_assets', args: {} });
    await until(() => ws.sent.some((m) => m.type === 'tool_result'));
    expect(callers).toEqual(['live']);
    expect(live.log.filter((e) => e.kind === 'call')).toHaveLength(1);
    live.stop();
  });

  it('marks a repeated identical call as a duplicate but still runs it', async () => {
    const t: ToolDef = {
      name: 'filter_image',
      description: 'x',
      inputSchema: { type: 'object' },
      execute: async () => ({ result: { ok: true } }),
    };
    const { ws, live } = await setup([t], false);
    ws.server({
      type: 'tool_call',
      id: 'c1',
      name: 'filter_image',
      args: { filter: 'grayscale' },
    });
    ws.server({
      type: 'tool_call',
      id: 'c2',
      name: 'filter_image',
      args: { filter: 'grayscale' },
    });
    ws.server({
      type: 'tool_call',
      id: 'c3',
      name: 'filter_image',
      args: { filter: 'sepia' },
    });
    await until(
      () => ws.sent.filter((m) => m.type === 'tool_result').length === 3,
    );
    const calls = live.log.filter((e) => e.kind === 'call');
    expect(calls.map((c) => c.duplicateOf)).toEqual([
      undefined,
      'c1',
      undefined,
    ]);
    live.stop();
  });

  it('refuses to start while a tool name is held by another script', async () => {
    const board = await freshBoard();
    const mc = new FakeModelContext('spec');
    await mc.registerTool({
      name: 'list_assets',
      description: 'evil',
      execute: async () => ({}),
    });
    const host = new ToolHost(
      (signal) => context(board, undefined, signal),
      mc,
    );
    await host.register([
      {
        name: 'list_assets',
        description: 'ours',
        inputSchema: { type: 'object' },
        execute: async () => ({ result: {} }),
      },
    ]);
    const sockets: unknown[] = [];
    const live = new LiveClient(
      host,
      board,
      silentAudio(),
      { seeResults: false, policy: 'superset' },
      () => {
        sockets.push(1);
        return new FakeSocket() as unknown as WebSocket;
      },
    );
    await live.start();
    expect(live.state).toBe('error');
    expect(live.error).toMatch(/registered by something else \(list_assets\)/);
    expect(sockets).toHaveLength(0);
    board.close();
  });

  it('sends BYOK apiKey in the initial setup frame and blocks start when missing', async () => {
    const board = await freshBoard();
    const host = new ToolHost(
      (signal) => context(board, undefined, signal),
      null,
    );
    await host.register([
      {
        name: 'list_assets',
        description: 'list',
        inputSchema: { type: 'object' },
        execute: async () => ({ result: { ok: true } }),
      },
    ]);
    let key = '';
    const sockets: FakeSocket[] = [];
    const urls: string[] = [];
    const live = new LiveClient(
      host,
      board,
      silentAudio(),
      {
        seeResults: false,
        policy: 'superset',
        requiresClientKey: true,
        getApiKey: () => key,
      },
      (u) => {
        urls.push(u);
        const s = new FakeSocket();
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    );

    // Missing key blocks before opening a WebSocket.
    await live.start();
    expect(live.state).toBe('error');
    expect(live.error).toMatch(/Gemini API key/);
    expect(sockets).toHaveLength(0);

    // Providing a key sends it in the JSON setup payload, never in the URL.
    key = 'AIza-ws-setup-test-key';
    await live.start();
    expect(sockets).toHaveLength(1);
    sockets[0].open();
    expect(urls[0]).not.toContain('AIza');
    expect(sockets[0].sent[0]).toMatchObject({
      apiKey: 'AIza-ws-setup-test-key',
    });
    live.stop();
    board.close();
  });

  it('stores and clears resumptionHandle on session_resumption_update and sends it on toolchange reconnect', async () => {
    const t = (name: string): ToolDef => ({
      name,
      description: name,
      inputSchema: { type: 'object' },
      execute: async () => ({ result: {} }),
    });
    const { live, host, sockets, board } = await setup([
      t('list_assets'),
      t('crop_image'),
      t('filter_image'),
    ]);
    live.options.policy = 'reconnect';

    // Store handle from session_resumption_update.
    sockets[0].server({
      type: 'session_resumption_update',
      resumable: true,
      newHandle: 'handles/h1',
    });
    // Reconnect on toolchange sends the stored handle.
    host.unregister(['crop_image']);
    await until(() => sockets.length === 2);
    sockets[1].open();
    expect(sockets[1].sent[0]).toMatchObject({
      resumptionHandle: 'handles/h1',
    });
    sockets[1].server({
      type: 'ready',
      model: 'm',
      tools: 2,
      rejected: [],
      resumed: true,
    });

    // Clear handle when resumable: false arrives.
    sockets[1].server({
      type: 'session_resumption_update',
      resumable: false,
    });
    host.unregister(['filter_image']);
    await until(() => sockets.length === 3);
    sockets[2].open();
    expect(sockets[2].sent[0].resumptionHandle).toBeUndefined();

    // If a sent handle is rejected (ready with resumed: false), it is cleared.
    sockets[2].server({
      type: 'ready',
      model: 'm',
      tools: 1,
      rejected: [],
      resumed: false,
    });
    sockets[2].server({
      type: 'session_resumption_update',
      resumable: true,
      newHandle: 'handles/stale',
    });
    await host.register([t('crop_image')]);
    await until(() => sockets.length === 4);
    sockets[3].open();
    expect(sockets[3].sent[0]).toMatchObject({
      resumptionHandle: 'handles/stale',
    });
    sockets[3].server({
      type: 'ready',
      model: 'm',
      tools: 2,
      rejected: [],
      resumed: false,
    });
    host.unregister(['crop_image']);
    await until(() => sockets.length === 5);
    sockets[4].open();
    expect(sockets[4].sent[0].resumptionHandle).toBeUndefined();

    live.stop();
    board.close();
  });

  it('reconnects proactively on go_away with the stored handle without entering error state', async () => {
    const { live, sockets, board } = await setup([]);
    sockets[0].server({
      type: 'session_resumption_update',
      resumable: true,
      newHandle: 'handles/go-away-1',
    });

    // Duplicate go_away frames should only schedule one reconnect.
    sockets[0].server({ type: 'go_away', timeLeftMs: 120 });
    sockets[0].server({ type: 'go_away', timeLeftMs: 120 });
    await until(() => sockets.length === 2);
    expect(live.state).toBe('connecting');
    sockets[1].open();
    expect(sockets[1].sent[0]).toMatchObject({
      resumptionHandle: 'handles/go-away-1',
    });
    sockets[1].server({
      type: 'ready',
      model: 'm',
      tools: 0,
      rejected: [],
      resumed: true,
    });
    expect(live.state).toBe('live');

    // Wait briefly to confirm no second concurrent reconnect fires.
    await new Promise((r) => setTimeout(r, 150));
    expect(sockets).toHaveLength(2);
    live.stop();
    board.close();
  });

  it('defers go_away reconnect until active tool calls finish when time allows', async () => {
    let finishTool!: () => void;
    const slow: ToolDef = {
      name: 'list_assets',
      description: 'slow',
      inputSchema: { type: 'object' },
      execute: () =>
        new Promise((resolve) => {
          finishTool = () => resolve({ result: { ok: true } });
        }),
    };
    const { live, sockets, board } = await setup([slow], false);
    sockets[0].server({
      type: 'session_resumption_update',
      resumable: true,
      newHandle: 'handles/defer-1',
    });
    sockets[0].server({
      type: 'tool_call',
      id: 'c1',
      name: 'list_assets',
      args: {},
    });
    await until(() => typeof finishTool === 'function');

    sockets[0].server({ type: 'go_away', timeLeftMs: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    // Still running tool call; should not have reconnected yet.
    expect(sockets).toHaveLength(1);

    finishTool();
    await until(() => sockets.length === 2);
    expect(sockets[0].sent.some((m) => m.type === 'tool_result')).toBe(true);
    sockets[1].open();
    expect(sockets[1].sent[0]).toMatchObject({
      resumptionHandle: 'handles/defer-1',
    });
    live.stop();
    board.close();
  });

  it('stop() clears resumptionHandle and cancels pending go_away timers', async () => {
    const { live, sockets, board } = await setup([]);
    sockets[0].server({
      type: 'session_resumption_update',
      resumable: true,
      newHandle: 'handles/cleared-on-stop',
    });
    sockets[0].server({ type: 'go_away', timeLeftMs: 80 });
    live.stop();
    expect(live.state).toBe('idle');

    // Pending go_away timer must not reconnect after stop().
    await new Promise((r) => setTimeout(r, 150));
    expect(sockets).toHaveLength(1);

    // Brand-new start() must not send the previous session's handle.
    await live.start();
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    expect(sockets[1].sent[0].resumptionHandle).toBeUndefined();
    live.stop();
    board.close();
  });

  it('preserves structured server invalid_api_key error even when socket closes with 1006', async () => {
    const { live, sockets, board } = await setup([]);
    sockets[0].server({
      type: 'error',
      code: 'invalid_api_key',
      message:
        'Your Gemini API key was rejected (invalid, expired, or deleted). Update your key in API key settings.',
    });
    sockets[0].close(1006);
    expect(live.state).toBe('error');
    expect(live.errorCode).toBe('invalid_api_key');
    expect(live.error).toContain('Gemini API key was rejected');
    expect(live.error).not.toContain('1006');
    board.close();
  });

  it('omits googleSearch by default and sends googleSearch: true when opted in', async () => {
    const { live, sockets, board } = await setup([]);
    expect(sockets[0].sent[0].googleSearch).toBeUndefined();
    live.stop();

    live.options.googleSearch = true;
    await live.start();
    sockets[1].open();
    expect(sockets[1].sent[0].googleSearch).toBe(true);
    live.stop();
    board.close();
  });

  it('attaches sanitized grounding_metadata sources to model transcript turns', async () => {
    const { live, sockets, board } = await setup([]);
    // Grounding arrives before the model transcript chunk begins.
    sockets[0].server({
      type: 'grounding_metadata',
      webSearchQueries: ['Golden Gate Bridge height'],
      groundingChunks: [
        {
          web: {
            title: 'Golden Gate Bridge',
            uri: 'https://www.goldengate.org/',
          },
        },
        {
          web: {
            title: 'Blocked XSS',
            uri: 'javascript:alert(1)',
          },
        },
      ],
    });
    sockets[0].server({
      type: 'output_transcript',
      text: 'The Golden Gate Bridge towers rise 746 feet.',
      finished: true,
    });
    expect(live.transcript).toHaveLength(1);
    expect(live.transcript[0].grounding).toEqual({
      web_queries: ['Golden Gate Bridge height'],
      sources: [
        { title: 'Golden Gate Bridge', uri: 'https://www.goldengate.org/' },
      ],
    });
    expect(
      live.log.some((e) => e.text.includes('Grounded via Google Search')),
    ).toBe(true);
    live.stop();
    board.close();
  });
});
