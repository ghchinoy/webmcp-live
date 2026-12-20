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

import { Board } from './board';
import { FfmpegRunner } from './ffmpeg';
import type {
  ModelContextLike,
  RegisteredTool,
  Tool,
  WebmcpNaturalLanguageProperties,
} from './registry';
import type { ToolContext } from './tools';

/** A solid PNG with a red left half, for checking crops and flips. */
export async function testPng(width = 64, height = 48): Promise<Blob> {
  const c = new OffscreenCanvas(width, height);
  const g = c.getContext('2d')!;
  g.fillStyle = '#0000ff';
  g.fillRect(0, 0, width, height);
  g.fillStyle = '#ff0000';
  g.fillRect(0, 0, width / 2, height);
  return c.convertToBlob({ type: 'image/png' });
}

export async function pixel(
  blob: Blob,
  x: number,
  y: number,
): Promise<number[]> {
  const bmp = await createImageBitmap(blob);
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const g = c.getContext('2d')!;
  g.drawImage(bmp, 0, 0);
  return [...g.getImageData(x, y, 1, 1).data.slice(0, 3)];
}

let n = 0;
export async function freshBoard(): Promise<Board> {
  const b = new Board(`webmcp-test-${Date.now()}-${n++}`);
  await b.open();
  return b;
}

export const sharedFfmpeg = new FfmpegRunner();

export function context(
  board: Board,
  fetchImpl?: typeof fetch,
  signal = new AbortController().signal,
): ToolContext {
  return {
    board,
    ffmpeg: sharedFfmpeg,
    signal,
    fetch:
      fetchImpl ?? (() => Promise.reject(new Error('no network in tests'))),
  };
}

type RegisterInput = Parameters<ModelContextLike['registerTool']>[0];
type Execute = RegisterInput['execute'];
type RegisteredAnnotations = NonNullable<RegisterInput['annotations']>;

export interface FakeTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: RegisteredAnnotations;
  naturalLanguageProperties?: {
    title?: string;
    description: string;
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    annotations?: RegisteredAnnotations;
  };
  execute: Execute;
}

interface NormalizedTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: RegisteredAnnotations;
  execute: Execute;
}

interface StoredTool {
  id: number;
  tool: NormalizedTool;
  source: Window | null;
}

export type FakeWebmcpFlavor = 'toolManager' | 'spec' | 'chrome154';

export interface FakeModelContextOptions {
  /** Simulates webmachinelearning/webmcp#419 (returning parsed JSON objects instead of JSON strings). */
  returnParsedResult?: boolean;
}

const specToolIds = new WeakMap<object, { mc: FakeModelContext; id: number }>();

/**
 * Implements WebMCP's "serialize a JavaScript object to a JSON object string"
 * algorithm (PR #410): throws TypeError if JSON.stringify yields undefined or
 * a non-Object JSON value (e.g. `{ toJSON() { return 1; } }`).
 */
function serializeJsonObject(value: unknown): string {
  const result = JSON.stringify(value);
  if (result === undefined) {
    throw new TypeError('Value cannot be serialized to a JSON object string.');
  }
  const parsed: unknown = JSON.parse(result);
  if (parsed === null || typeof parsed !== 'object') {
    throw new TypeError('Serialized JSON value is not an Object.');
  }
  return result;
}

function normalizeAnnotations(
  a: RegisteredAnnotations | undefined,
): RegisteredAnnotations | null {
  if (!a) return null;
  return {
    readOnlyHint: Boolean(a.readOnlyHint),
    untrustedContentHint: Boolean(a.untrustedContentHint),
    consequentialHint: Boolean(a.consequentialHint),
    debugging: Boolean(a.debugging),
  };
}

/**
 * WebIDL-like `Tool` interface object for Chrome 159 Origin Trial
 * (`document.modelContext`, PR #348 + PR #254): non-enumerable prototype
 * getters, flat metadata, `source`, and opaque internal registration ID
 * checked by `executeTool()`.
 */
class FakeSpecTool implements Tool {
  readonly #name: string;
  readonly #title: string;
  readonly #description: string;
  readonly #inputSchema: Record<string, unknown> | null;
  readonly #outputSchema: Record<string, unknown> | null;
  readonly #source: Window | null;
  readonly #origin: string;
  readonly #annotations: RegisteredAnnotations | null;

  constructor(
    mc: FakeModelContext,
    id: number,
    name: string,
    title: string,
    description: string,
    inputSchema: Record<string, unknown> | null,
    outputSchema: Record<string, unknown> | null,
    source: Window | null,
    origin: string,
    annotations: RegisteredAnnotations | null,
  ) {
    specToolIds.set(this, { mc, id });
    this.#name = name;
    this.#title = title;
    this.#description = description;
    this.#inputSchema = inputSchema;
    this.#outputSchema = outputSchema;
    this.#source = source;
    this.#origin = origin;
    this.#annotations = annotations;
  }

  get name(): string {
    return this.#name;
  }
  get title(): string {
    return this.#title;
  }
  get description(): string {
    return this.#description;
  }
  get inputSchema(): Record<string, unknown> | null {
    return this.#inputSchema;
  }
  get outputSchema(): Record<string, unknown> | null {
    return this.#outputSchema;
  }
  get source(): Window | null {
    return this.#source;
  }
  get origin(): string {
    return this.#origin;
  }
  get annotations(): RegisteredAnnotations | null {
    return this.#annotations;
  }
}

/**
 * WebIDL-like `Tool` interface object for December 2026 W3C WebMCP CG draft
 * (`window.toolManager`, PR #416 + PR #420): metadata nested inside
 * `naturalLanguageProperties`, and execution via `Tool#execute()`.
 */
class FakeToolManagerTool implements Tool {
  readonly #mc: FakeModelContext;
  readonly #id: number;
  readonly #name: string;
  readonly #naturalLanguageProperties: WebmcpNaturalLanguageProperties;
  readonly #source: Window | null;
  readonly #origin: string;

  constructor(
    mc: FakeModelContext,
    id: number,
    name: string,
    naturalLanguageProperties: WebmcpNaturalLanguageProperties,
    source: Window | null,
    origin: string,
  ) {
    specToolIds.set(this, { mc, id });
    this.#mc = mc;
    this.#id = id;
    this.#name = name;
    this.#naturalLanguageProperties = naturalLanguageProperties;
    this.#source = source;
    this.#origin = origin;
  }

  get name(): string {
    return this.#name;
  }
  get naturalLanguageProperties(): WebmcpNaturalLanguageProperties {
    return this.#naturalLanguageProperties;
  }
  get source(): Window | null {
    return this.#source;
  }
  get origin(): string {
    return this.#origin;
  }

  execute(
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    return this.#mc.executeById(this.#id, input, options);
  }
}

/**
 * A fake WebMCP surface supporting three browser flavors:
 * - `toolManager`: Dec 2026 W3C CG draft (`window.toolManager`, PR #416 + #420)
 *   with `naturalLanguageProperties`, `Tool#execute()`, no `executeTool()`,
 *   `waitForToolsUntil`, `OperationError`, and `toolactivated`/`toolcancel`.
 * - `spec`: Chrome 159 Origin Trial (`document.modelContext`) with flat `Tool`
 *   interface getters, object-typed `inputSchema`, `executeTool()`,
 *   `OperationError`, and `toolactivated`/`toolcancel`.
 * - `chrome154`: Chrome 154 (`#enable-webmcp-testing`) plain `RegisteredTool`
 *   dictionaries with `window`, JSON-string `inputSchema`, and DOMString
 *   `executeTool(tool, inputArguments)`.
 */
export class FakeModelContext extends EventTarget implements ModelContextLike {
  readonly flavor: FakeWebmcpFlavor;
  private readonly returnParsedResult: boolean;
  private nextId = 1;
  private entries = new Map<number, StoredTool>();
  private pendingReadinessCount = 0;
  executeCalls: unknown[] = [];

  executeTool?: (
    tool: RegisteredTool,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;

  constructor(
    flavor: FakeWebmcpFlavor = 'spec',
    options: FakeModelContextOptions = {},
  ) {
    super();
    this.flavor = flavor;
    this.returnParsedResult = Boolean(options.returnParsedResult);
    if (flavor !== 'toolManager') {
      this.executeTool = (tool, input, opts) =>
        this.runExecuteTool(tool, input, opts);
    }
  }

  get toolsReady(): boolean {
    return this.pendingReadinessCount === 0;
  }

  waitForToolsUntil(promise: Promise<unknown>): void {
    this.pendingReadinessCount++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.pendingReadinessCount--;
    };
    void promise.then(release, release);
  }

  /** Simulates a tool registered by another same-origin frame or detached doc. */
  addForeignTool(tool: FakeTool, source: Window | null): void {
    const id = this.nextId++;
    this.entries.set(id, {
      id,
      tool: this.normalizeToolInput(tool, false),
      source,
    });
  }

  private normalizeToolInput(tool: FakeTool, strict: boolean): NormalizedTool {
    const nlp = tool.naturalLanguageProperties;
    if (strict && this.flavor === 'toolManager' && !nlp) {
      throw new TypeError(
        "Failed to execute 'registerTool' on 'ToolManager': naturalLanguageProperties is required.",
      );
    }
    const description = nlp?.description ?? tool.description ?? '';
    return {
      name: tool.name,
      title: nlp?.title ?? tool.title,
      description,
      inputSchema: nlp ? nlp.inputSchema : tool.inputSchema,
      outputSchema: nlp ? nlp.outputSchema : tool.outputSchema,
      annotations: nlp ? nlp.annotations : tool.annotations,
      execute: tool.execute,
    };
  }

  async registerTool(
    tool: FakeTool,
    options?: { signal?: AbortSignal; exposedTo?: string[] },
  ) {
    const normalized = this.normalizeToolInput(tool, true);
    for (const entry of this.entries.values()) {
      if (entry.source === window && entry.tool.name === normalized.name) {
        throw new DOMException('duplicate', 'InvalidStateError');
      }
    }
    if (normalized.inputSchema !== undefined) {
      if (
        normalized.inputSchema === null ||
        typeof normalized.inputSchema !== 'object'
      ) {
        throw new TypeError('inputSchema must be an object');
      }
      if (this.flavor !== 'chrome154') {
        serializeJsonObject(normalized.inputSchema);
      }
    }
    if (normalized.outputSchema !== undefined) {
      if (
        normalized.outputSchema === null ||
        typeof normalized.outputSchema !== 'object'
      ) {
        throw new TypeError('outputSchema must be an object');
      }
      if (this.flavor !== 'chrome154') {
        serializeJsonObject(normalized.outputSchema);
      }
    }
    const id = this.nextId++;
    this.entries.set(id, { id, tool: normalized, source: window });
    options?.signal?.addEventListener('abort', () => {
      this.entries.delete(id);
      this.dispatchEvent(new Event('toolchange'));
    });
    this.dispatchEvent(new Event('toolchange'));
  }

  async getTools(): Promise<RegisteredTool[]> {
    const sorted = [...this.entries.values()].sort((a, b) =>
      a.tool.name < b.tool.name ? -1 : a.tool.name > b.tool.name ? 1 : 0,
    );
    if (this.flavor === 'toolManager') {
      return sorted.map(
        ({ id, tool, source }) =>
          new FakeToolManagerTool(
            this,
            id,
            tool.name,
            {
              title: tool.title ?? '',
              description: tool.description,
              inputSchema:
                tool.inputSchema === undefined
                  ? null
                  : (JSON.parse(
                      serializeJsonObject(tool.inputSchema),
                    ) as Record<string, unknown>),
              outputSchema:
                tool.outputSchema === undefined
                  ? null
                  : (JSON.parse(
                      serializeJsonObject(tool.outputSchema),
                    ) as Record<string, unknown>),
              annotations: normalizeAnnotations(tool.annotations),
            },
            source,
            location.origin,
          ),
      );
    }
    if (this.flavor === 'spec') {
      return sorted.map(
        ({ id, tool, source }) =>
          new FakeSpecTool(
            this,
            id,
            tool.name,
            tool.title ?? '',
            tool.description,
            tool.inputSchema === undefined
              ? null
              : (JSON.parse(serializeJsonObject(tool.inputSchema)) as Record<
                  string,
                  unknown
                >),
            tool.outputSchema === undefined
              ? null
              : (JSON.parse(serializeJsonObject(tool.outputSchema)) as Record<
                  string,
                  unknown
                >),
            source,
            location.origin,
            normalizeAnnotations(tool.annotations),
          ),
      );
    }
    return sorted.map(({ tool, source }) => ({
      name: tool.name,
      description: tool.description,
      inputSchema:
        tool.inputSchema === undefined
          ? undefined
          : JSON.stringify(tool.inputSchema),
      window: source ?? undefined,
      origin: location.origin,
    }));
  }

  /** Called by FakeToolManagerTool#execute() (PR #420). */
  async executeById(
    id: number,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    this.executeCalls.push(input);
    const inputObject = input === undefined ? {} : input;
    if (typeof inputObject !== 'object' || inputObject === null) {
      throw new TypeError(
        "Failed to execute 'execute' on 'Tool': parameter 1 is not of type 'object'.",
      );
    }
    const json = serializeJsonObject(inputObject);
    const entry = this.entries.get(id);
    if (!entry) {
      throw new DOMException('Tool not found', 'NotFoundError');
    }
    if (entry.source === null) {
      throw new DOMException('Document is not active', 'InvalidStateError');
    }
    return this.runStoredEntry(entry, json, options);
  }

  private async runExecuteTool(
    tool: RegisteredTool,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    this.executeCalls.push(input);
    let entry: StoredTool | undefined;
    let json: string;
    if (this.flavor === 'chrome154') {
      json = String(input); // WebIDL DOMString conversion
      entry = [...this.entries.values()].find(
        (e) =>
          e.tool.name === tool.name &&
          (tool.window === undefined || e.source === tool.window),
      );
      if (!entry) throw new DOMException('', 'UnknownError');
    } else {
      const meta = specToolIds.get(tool);
      if (!meta || meta.mc !== this) {
        throw new TypeError(
          "Failed to execute 'executeTool' on 'ModelContext': parameter 1 is not of type 'Tool'.",
        );
      }
      const inputObject = input === undefined ? {} : input;
      if (typeof inputObject !== 'object' || inputObject === null) {
        throw new TypeError(
          "Failed to execute 'executeTool' on 'ModelContext': parameter 2 is not of type 'object'.",
        );
      }
      json = serializeJsonObject(inputObject);
      entry = this.entries.get(meta.id);
      if (!entry) {
        throw new DOMException('Tool not found', 'NotFoundError');
      }
      if (entry.source === null) {
        throw new DOMException('Document is not active', 'InvalidStateError');
      }
    }
    return this.runStoredEntry(entry, json, options);
  }

  private async runStoredEntry(
    entry: StoredTool,
    json: string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    let args: unknown;
    try {
      args = JSON.parse(json);
    } catch {
      args = null;
    }
    if (!args || typeof args !== 'object') {
      throw new DOMException('Failed to parse input arguments', 'UnknownError');
    }
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const localController = new AbortController();
    const toolName = entry.tool.name;
    const isSpecLike = this.flavor !== 'chrome154';
    let onAbort: (() => void) | undefined;
    const cancelPromise = callerSignal
      ? new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            localController.abort(callerSignal.reason);
            if (isSpecLike) {
              const ev = Object.assign(new Event('toolcancel'), { toolName });
              this.dispatchEvent(ev);
            }
            reject(
              callerSignal.reason ?? new DOMException('Aborted', 'AbortError'),
            );
          };
          callerSignal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const runPromise = (async (): Promise<unknown> => {
      let value: unknown;
      try {
        const p = entry.tool.execute(args as Record<string, unknown>, {
          signal: localController.signal,
        });
        if (isSpecLike) {
          const ev = Object.assign(new Event('toolactivated'), { toolName });
          this.dispatchEvent(ev);
        }
        value = await p;
      } catch {
        throw new DOMException(
          '',
          isSpecLike ? 'OperationError' : 'UnknownError',
        );
      }
      try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          throw new TypeError('Unserializable result');
        }
        return this.returnParsedResult
          ? (JSON.parse(serialized) as unknown)
          : serialized;
      } catch {
        throw new DOMException(
          '',
          isSpecLike ? 'OperationError' : 'UnknownError',
        );
      }
    })();

    try {
      return await (cancelPromise
        ? Promise.race([runPromise, cancelPromise])
        : runPromise);
    } finally {
      if (callerSignal && onAbort) {
        callerSignal.removeEventListener('abort', onAbort);
      }
    }
  }
}
