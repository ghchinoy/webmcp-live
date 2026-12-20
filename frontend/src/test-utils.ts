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
  ModelContextDiscoveryLike,
  ModelContextLike,
  NaturalLanguageProperties,
  RegisteredTool,
  Tool,
  ToolManagerLike,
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

type Execute = Parameters<ModelContextLike['registerTool']>[0]['execute'];
type RegisteredAnnotations = NonNullable<
  Parameters<ModelContextLike['registerTool']>[0]['annotations']
>;
interface FakeTool {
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
  tool: FakeTool;
  source: Window | null;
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
 * WebIDL-like `Tool` interface object (WebMCP PR #348 + PR #254):
 * non-enumerable prototype getters (`JSON.stringify(t) === "{}"`, `{ ...t }`
 * is `{}`), `source` instead of `window`, nullable `inputSchema`/
 * `outputSchema`/`annotations`, and an opaque internal registration ID checked
 * by `executeTool()`.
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
 * A fake document.modelContext. `spec` follows the Dec 2026 CG draft (`Tool`
 * interface with prototype getters, `title`, `outputSchema`, `annotations`,
 * `source`, `waitForToolsUntil`, `OperationError` on callback rejection,
 * `TypeError` on non-Object JSON serialization, `toolactivated`/`toolcancel`
 * events); `chrome154` follows what Chrome 154.0.8037.x ships: plain
 * `RegisteredTool` dictionaries with `window`, `inputSchema` as a JSON string,
 * and `executeTool(tool, inputArguments)` taking a DOMString (so an object
 * argument becomes "[object Object]" and fails with "Failed to parse input
 * arguments").
 */
export class FakeModelContext extends EventTarget implements ModelContextLike {
  readonly flavor: 'spec' | 'chrome154';
  private nextId = 1;
  private entries = new Map<number, StoredTool>();
  private pendingReadinessCount = 0;
  executeCalls: unknown[] = [];

  constructor(flavor: 'spec' | 'chrome154' = 'spec') {
    super();
    this.flavor = flavor;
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
    this.entries.set(id, { id, tool, source });
  }

  async registerTool(
    tool: FakeTool,
    options?: { signal?: AbortSignal; exposedTo?: string[] },
  ) {
    for (const entry of this.entries.values()) {
      if (entry.source === window && entry.tool.name === tool.name) {
        throw new DOMException('duplicate', 'InvalidStateError');
      }
    }
    if (tool.inputSchema !== undefined) {
      if (tool.inputSchema === null || typeof tool.inputSchema !== 'object') {
        throw new TypeError('inputSchema must be an object');
      }
      if (this.flavor === 'spec') serializeJsonObject(tool.inputSchema);
    }
    if (tool.outputSchema !== undefined) {
      if (tool.outputSchema === null || typeof tool.outputSchema !== 'object') {
        throw new TypeError('outputSchema must be an object');
      }
      if (this.flavor === 'spec') serializeJsonObject(tool.outputSchema);
    }
    const id = this.nextId++;
    this.entries.set(id, { id, tool, source: window });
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

  async executeTool(
    tool: RegisteredTool,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<string | null> {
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
    let onAbort: (() => void) | undefined;
    const cancelPromise = callerSignal
      ? new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            localController.abort(callerSignal.reason);
            if (this.flavor === 'spec') {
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

    const runPromise = (async (): Promise<string> => {
      let value: unknown;
      try {
        const p = entry.tool.execute(args as Record<string, unknown>, {
          signal: localController.signal,
        });
        if (this.flavor === 'spec') {
          const ev = Object.assign(new Event('toolactivated'), { toolName });
          this.dispatchEvent(ev);
        }
        value = await p;
      } catch {
        throw new DOMException(
          '',
          this.flavor === 'spec' ? 'OperationError' : 'UnknownError',
        );
      }
      try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          throw new TypeError('Unserializable result');
        }
        return serialized;
      } catch {
        throw new DOMException(
          '',
          this.flavor === 'spec' ? 'OperationError' : 'UnknownError',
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

type SplitRegisterArg = Parameters<ToolManagerLike['registerTool']>[0];

interface StoredSplitTool {
  id: number;
  tool: SplitRegisterArg;
  source: Window | null;
}

/**
 * WebIDL-like `Tool` interface object for W3C WebMCP PR #416 + PR #420:
 * non-enumerable prototype getters (`JSON.stringify(t) === "{}"`, `{ ...t }`
 * is `{}`), `naturalLanguageProperties` / flat getters, `source`, and
 * `Tool#execute(input, options)` directly on the `Tool` handle.
 */
class FakeSplitTool implements Tool {
  readonly #owner: FakeSplitWebmcp;
  readonly #id: number;
  readonly #name: string;
  readonly #title: string;
  readonly #description: string;
  readonly #inputSchema: Record<string, unknown> | null;
  readonly #outputSchema: Record<string, unknown> | null;
  readonly #source: Window | null;
  readonly #origin: string;
  readonly #annotations: RegisteredAnnotations | null;

  constructor(
    owner: FakeSplitWebmcp,
    id: number,
    nlp: NaturalLanguageProperties,
    inputSchema: Record<string, unknown> | null,
    outputSchema: Record<string, unknown> | null,
    source: Window | null,
    origin: string,
    annotations: RegisteredAnnotations | null,
  ) {
    this.#owner = owner;
    this.#id = id;
    this.#name = nlp.name;
    this.#title = nlp.title ?? '';
    this.#description = nlp.description;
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
  get naturalLanguageProperties(): NaturalLanguageProperties {
    return {
      name: this.#name,
      ...(this.#title ? { title: this.#title } : {}),
      description: this.#description,
    };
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

  execute(
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<string | null> {
    return this.#owner.executeHandle(this.#id, input, options);
  }
}

/**
 * Fake split-surface W3C WebMCP pair (PR #416 + PR #420):
 * - `toolManager` (`window.toolManager`): `registerTool()` requiring
 *   `naturalLanguageProperties`, `waitForToolsUntil()`, and `toolactivated` /
 *   `toolcancel` events.
 * - `modelContext` (`document.modelContext`): `getTools()` and `toolchange`
 *   only (no `registerTool` and no `executeTool`).
 * - Returned `Tool` instances expose `Tool#execute()`.
 */
export class FakeSplitWebmcp {
  readonly toolManager: ToolManagerLike & { readonly toolsReady: boolean };
  readonly modelContext: ModelContextDiscoveryLike;
  readonly registeredPayloads: SplitRegisterArg[] = [];
  readonly executeCalls: unknown[] = [];

  private nextId = 1;
  private entries = new Map<number, StoredSplitTool>();
  private pendingReadinessCount = 0;

  constructor() {
    const self = this;

    class FakeToolManagerImpl extends EventTarget implements ToolManagerLike {
      get toolsReady(): boolean {
        return self.pendingReadinessCount === 0;
      }

      waitForToolsUntil(promise: Promise<unknown>): void {
        self.pendingReadinessCount++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          self.pendingReadinessCount--;
        };
        void promise.then(release, release);
      }

      async registerTool(
        tool: SplitRegisterArg,
        options?: { signal?: AbortSignal; exposedTo?: string[] },
      ): Promise<void> {
        if (
          !tool.naturalLanguageProperties ||
          typeof tool.naturalLanguageProperties.name !== 'string' ||
          typeof tool.naturalLanguageProperties.description !== 'string'
        ) {
          throw new TypeError(
            'registerTool requires naturalLanguageProperties with name and description',
          );
        }
        const name = tool.naturalLanguageProperties.name;
        for (const entry of self.entries.values()) {
          if (
            entry.source === window &&
            entry.tool.naturalLanguageProperties.name === name
          ) {
            throw new DOMException('duplicate', 'InvalidStateError');
          }
        }
        if (tool.inputSchema !== undefined) {
          if (
            tool.inputSchema === null ||
            typeof tool.inputSchema !== 'object'
          ) {
            throw new TypeError('inputSchema must be an object');
          }
          serializeJsonObject(tool.inputSchema);
        }
        if (tool.outputSchema !== undefined) {
          if (
            tool.outputSchema === null ||
            typeof tool.outputSchema !== 'object'
          ) {
            throw new TypeError('outputSchema must be an object');
          }
          serializeJsonObject(tool.outputSchema);
        }
        self.registeredPayloads.push(tool);
        const id = self.nextId++;
        self.entries.set(id, { id, tool, source: window });
        options?.signal?.addEventListener('abort', () => {
          self.entries.delete(id);
          self.modelContext.dispatchEvent(new Event('toolchange'));
        });
        self.modelContext.dispatchEvent(new Event('toolchange'));
      }
    }

    class FakeSplitModelContextImpl
      extends EventTarget
      implements ModelContextDiscoveryLike
    {
      async getTools(): Promise<Tool[]> {
        const sorted = [...self.entries.values()].sort((a, b) => {
          const an = a.tool.naturalLanguageProperties.name;
          const bn = b.tool.naturalLanguageProperties.name;
          return an < bn ? -1 : an > bn ? 1 : 0;
        });
        return sorted.map(
          ({ id, tool, source }) =>
            new FakeSplitTool(
              self,
              id,
              tool.naturalLanguageProperties,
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
    }

    this.toolManager = new FakeToolManagerImpl();
    this.modelContext = new FakeSplitModelContextImpl();
  }

  /** Simulates a tool registered by another same-origin frame or detached doc. */
  addForeignTool(tool: SplitRegisterArg, source: Window | null): void {
    const id = this.nextId++;
    this.entries.set(id, { id, tool, source });
  }

  async executeHandle(
    id: number,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<string | null> {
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
    const args = JSON.parse(json) as Record<string, unknown>;
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const localController = new AbortController();
    const toolName = entry.tool.naturalLanguageProperties.name;
    let onAbort: (() => void) | undefined;
    const cancelPromise = callerSignal
      ? new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            localController.abort(callerSignal.reason);
            const ev = Object.assign(new Event('toolcancel'), { toolName });
            this.toolManager.dispatchEvent(ev);
            reject(
              callerSignal.reason ?? new DOMException('Aborted', 'AbortError'),
            );
          };
          callerSignal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const runPromise = (async (): Promise<string> => {
      let value: unknown;
      try {
        const p = entry.tool.execute(args, { signal: localController.signal });
        const ev = Object.assign(new Event('toolactivated'), { toolName });
        this.toolManager.dispatchEvent(ev);
        value = await p;
      } catch {
        throw new DOMException('', 'OperationError');
      }
      try {
        const serialized = JSON.stringify(value);
        if (serialized === undefined) {
          throw new TypeError('Unserializable result');
        }
        return serialized;
      } catch {
        throw new DOMException('', 'OperationError');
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
