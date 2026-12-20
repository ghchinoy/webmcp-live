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
  annotationsFor,
  asObject,
  canonicalJSON,
  type ModelContextLike,
  nativeModelContext,
  type WebmcpAnnotations,
  type WebmcpCaller,
  WebmcpCallEvent,
  type WebmcpDiagnostics,
  type WebmcpRegisteredTool,
  type WebmcpToolDefinition,
  WebmcpToolError,
  type WebmcpToolExecutionOutput,
  type WebmcpToolInfo,
  type WebmcpToolResult,
} from '@ghchinoy/livebridge';
import type { ToolContext, ToolDef } from './tools';

export {
  annotationsFor,
  asObject,
  canonicalJSON,
  type ModelContextLike,
  nativeModelContext,
  WebmcpCallEvent as ToolCallEvent,
  type WebmcpDiagnostics,
};

/** Natural-language metadata block required by W3C WebMCP PR #416 `window.toolManager.registerTool()`. */
export interface NaturalLanguageProperties {
  name: string;
  title?: string;
  description: string;
}

/**
 * Live WebMCP `Tool` handle returned by `document.modelContext.getTools()`.
 * Supports both legacy `RegisteredTool`/`Tool` handles (executed via
 * `document.modelContext.executeTool`) and PR #416/#420 `Tool` handles
 * (which may expose `naturalLanguageProperties` and `Tool#execute()`).
 */
export interface WebmcpToolHandle extends WebmcpRegisteredTool {
  naturalLanguageProperties?: NaturalLanguageProperties;
  execute?: (
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
}

/** W3C WebMCP PR #416 `window.toolManager` registration & lifecycle surface. */
export interface ToolManagerLike extends EventTarget {
  registerTool(
    tool: {
      naturalLanguageProperties: NaturalLanguageProperties;
      inputSchema?: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
      annotations?: WebmcpAnnotations;
      execute: (
        input: Record<string, unknown> | string,
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>;
    },
    options?: { signal?: AbortSignal; exposedTo?: string[] },
  ): Promise<void> | void;
  waitForToolsUntil?(promise: Promise<unknown>): void;
}

/**
 * Discovery surface on `document.modelContext` (PR #416/#420 split surface
 * where `registerTool` and `executeTool` may be absent, or legacy Chrome
 * 154–159 surface where all three coexist).
 */
export interface ModelContextDiscoveryLike extends EventTarget {
  getTools(options?: { fromOrigins?: string[] }): Promise<WebmcpToolHandle[]>;
  registerTool?: ModelContextLike['registerTool'];
  waitForToolsUntil?: ModelContextLike['waitForToolsUntil'];
  executeTool?: (
    tool: WebmcpToolHandle,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ) => Promise<string | null>;
}

export type WebmcpSurface = 'toolManager' | 'modelContext' | 'fallback';
export type WebmcpInvocationPath =
  'Tool#execute()' | 'document.modelContext.executeTool()' | null;

export interface WebmcpSurfaces {
  surface: WebmcpSurface;
  toolManager: ToolManagerLike | null;
  modelContext: ModelContextDiscoveryLike | null;
}

export interface ToolHostDiagnostics extends WebmcpDiagnostics {
  surface: WebmcpSurface;
  invocationPath: WebmcpInvocationPath;
  activatedCount: number;
  cancelCount: number;
  lastLifecycleEvent: string;
}

export class ToolLifecycleEvent extends Event {
  readonly toolName: string;

  constructor(type: 'toolactivated' | 'toolcancel', toolName: string) {
    super(type);
    this.toolName = toolName;
  }
}

export type RegisteredTool = WebmcpToolHandle;
export type Tool = WebmcpToolHandle;
export type ToolInfo = WebmcpToolInfo;
export type ToolResult = WebmcpToolResult;
export type Caller = WebmcpCaller;

export type ToolHostTarget =
  | ModelContextLike
  | {
      toolManager?: ToolManagerLike | null;
      modelContext?: ModelContextDiscoveryLike | null;
    }
  | null;

/** Returns `window.toolManager` when the browser exposes the PR #416 ToolManager surface, else `null`. */
export function nativeToolManager(
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): ToolManagerLike | null {
  if (!win) return null;
  const tm = (win as unknown as { toolManager?: ToolManagerLike }).toolManager;
  return tm && typeof tm.registerTool === 'function' ? tm : null;
}

/**
 * Probes for WebMCP native surfaces:
 * 1. Split surface (W3C PR #416/#420): `window.toolManager.registerTool` +
 *    `document.modelContext.getTools`.
 * 2. Legacy surface (Chrome 154–159 OT): `document.modelContext` with
 *    `registerTool`, `getTools`, and `executeTool`.
 * 3. Fallback: in-app registry when neither native surface is present.
 */
export function detectWebmcpSurfaces(
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
  doc: Document | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
): WebmcpSurfaces {
  const tm = nativeToolManager(win);
  const rawMc = doc
    ? (doc as unknown as { modelContext?: ModelContextDiscoveryLike })
        .modelContext
    : undefined;
  if (tm && rawMc && typeof rawMc.getTools === 'function') {
    return {
      surface: 'toolManager',
      toolManager: tm,
      modelContext: rawMc,
    };
  }
  const legacyMc = nativeModelContext(doc);
  if (legacyMc) {
    return {
      surface: 'modelContext',
      toolManager: null,
      modelContext: legacyMc,
    };
  }
  return {
    surface: 'fallback',
    toolManager: null,
    modelContext: null,
  };
}

const PARSE_ERROR = /parse input arguments|not of type 'object'/i;

function isFromCurrentWindow(
  tool: WebmcpToolHandle,
  currentWindow: Window | undefined,
): boolean {
  if (tool.source !== undefined) return tool.source === currentWindow;
  if (tool.window !== undefined) return tool.window === currentWindow;
  return true;
}

function toolNameOf(tool: WebmcpToolHandle): string {
  return tool.naturalLanguageProperties?.name ?? tool.name;
}

function toolDescriptionOf(tool: WebmcpToolHandle): string {
  return tool.naturalLanguageProperties?.description ?? tool.description;
}

function extractLifecycleToolName(ev: Event): string {
  const candidate = (ev as Event & { toolName?: unknown }).toolName;
  return typeof candidate === 'string' ? candidate : '';
}

function parseToolResult(json: unknown): WebmcpToolResult {
  if (json === null || json === undefined || json === '') return {};
  if (typeof json === 'object') {
    return Array.isArray(json) ? { result: json } : (json as WebmcpToolResult);
  }
  if (typeof json !== 'string') return { result: json };
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as WebmcpToolResult)
      : { result: v };
  } catch {
    return { result: json };
  }
}

function isSurfaceOptions(target: Exclude<ToolHostTarget, null>): target is {
  toolManager?: ToolManagerLike | null;
  modelContext?: ModelContextDiscoveryLike | null;
} {
  return 'toolManager' in target || 'modelContext' in target;
}

function resolveTarget(target?: ToolHostTarget): WebmcpSurfaces {
  if (target === undefined) return detectWebmcpSurfaces();
  if (target === null) {
    return { surface: 'fallback', toolManager: null, modelContext: null };
  }
  if (isSurfaceOptions(target)) {
    const tm = target.toolManager ?? null;
    const mc = target.modelContext ?? null;
    if (tm && mc && typeof mc.getTools === 'function') {
      return { surface: 'toolManager', toolManager: tm, modelContext: mc };
    }
    if (
      mc &&
      typeof mc.registerTool === 'function' &&
      typeof mc.getTools === 'function' &&
      typeof mc.executeTool === 'function'
    ) {
      return { surface: 'modelContext', toolManager: null, modelContext: mc };
    }
    return { surface: 'fallback', toolManager: null, modelContext: null };
  }
  return {
    surface: 'modelContext',
    toolManager: null,
    modelContext: target,
  };
}

/**
 * ToolHost registers the app's tools and lets an in-page agent discover and
 * call them across:
 * - Split-surface WebMCP (W3C PR #416 `window.toolManager` + `document.modelContext`
 *   + PR #420 `Tool#execute()`),
 * - Legacy WebMCP (Chrome 154–159 `document.modelContext` with `registerTool`,
 *   `getTools`, and `executeTool`), and
 * - An in-app fallback registry when neither native surface is available.
 *
 * Compatible with `@ghchinoy/livebridge`'s `WebmcpToolHost` contract and ready
 * to be upstreamed into `@ghchinoy/livebridge`.
 */
export class ToolHost extends EventTarget {
  readonly mode: 'webmcp' | 'fallback';
  readonly surface: WebmcpSurface;
  readonly running = new Set<string>();
  externalCalls = 0;
  readonly diagnostics: ToolHostDiagnostics;

  private readonly tm: ToolManagerLike | null;
  private readonly mc: ModelContextDiscoveryLike | null;
  private readonly defs = new Map<string, WebmcpToolDefinition<ToolContext>>();
  private readonly registrations = new Map<string, AbortController>();
  private readonly makeContext: (signal: AbortSignal) => ToolContext;
  private readonly pendingOwn = new Map<string, { caller: WebmcpCaller }[]>();
  private readonly inFlight = new Map<
    string,
    Promise<WebmcpToolExecutionOutput>
  >();
  private readonly lastOutputMetaByTool = new Map<
    string,
    Omit<WebmcpToolExecutionOutput, 'result'>
  >();

  constructor(
    makeContext: (signal: AbortSignal) => ToolContext,
    target?: ToolHostTarget,
  ) {
    super();
    const resolved = resolveTarget(target);
    this.surface = resolved.surface;
    this.tm = resolved.toolManager;
    this.mc = resolved.modelContext;
    this.mode = resolved.surface === 'fallback' ? 'fallback' : 'webmcp';
    this.makeContext = makeContext;
    this.diagnostics = {
      surface: resolved.surface,
      invocationPath: null,
      schemaType: '',
      argsForm: null,
      firstError: '',
      dropped: [],
      conflicts: [],
      activatedCount: 0,
      cancelCount: 0,
      lastLifecycleEvent: '',
    };

    this.mc?.addEventListener('toolchange', () =>
      this.dispatchEvent(new Event('change')),
    );

    const lifecycleTarget = this.tm ?? this.mc;
    lifecycleTarget?.addEventListener('toolactivated', (ev) => {
      const toolName = extractLifecycleToolName(ev);
      this.diagnostics.activatedCount++;
      this.diagnostics.lastLifecycleEvent = toolName
        ? `toolactivated (${toolName})`
        : 'toolactivated';
      this.dispatchEvent(new ToolLifecycleEvent('toolactivated', toolName));
    });
    lifecycleTarget?.addEventListener('toolcancel', (ev) => {
      const toolName = extractLifecycleToolName(ev);
      this.diagnostics.cancelCount++;
      this.diagnostics.lastLifecycleEvent = toolName
        ? `toolcancel (${toolName})`
        : 'toolcancel';
      this.dispatchEvent(new ToolLifecycleEvent('toolcancel', toolName));
    });
  }

  /**
   * Signals to browser agents that the page is asynchronously registering or
   * updating tools until `promise` settles (`window.toolManager.waitForToolsUntil`
   * on split-surface browsers, falling back to `document.modelContext.waitForToolsUntil`).
   */
  waitForToolsUntil(promise: Promise<unknown>): void {
    try {
      if (this.tm?.waitForToolsUntil) {
        this.tm.waitForToolsUntil(promise);
      } else if (this.mc?.waitForToolsUntil) {
        this.mc.waitForToolsUntil(promise);
      }
    } catch (err) {
      console.warn('waitForToolsUntil failed', err);
    }
  }

  async register(defs: readonly ToolDef[]): Promise<void> {
    for (const def of defs) {
      if (this.registrations.has(def.name)) continue;
      const ac = new AbortController();
      this.defs.set(def.name, def);
      this.registrations.set(def.name, ac);
      if (this.tm || this.mc?.registerTool) {
        const execute = async (
          input: Record<string, unknown> | string,
          options?: { signal?: AbortSignal },
        ) => {
          const out = await this.run(
            def,
            input === undefined || input === null
              ? {}
              : (asObject(input) ?? (input as Record<string, unknown>)),
            options?.signal ?? new AbortController().signal,
            this.pendingOwn.get(def.name)?.shift()?.caller ?? 'external',
          );
          if (
            out.imageDataUrl !== undefined ||
            out.scheduling !== undefined ||
            out.willContinue !== undefined
          ) {
            this.lastOutputMetaByTool.set(def.name, {
              ...(out.imageDataUrl !== undefined
                ? { imageDataUrl: out.imageDataUrl }
                : {}),
              ...(out.scheduling !== undefined
                ? { scheduling: out.scheduling }
                : {}),
              ...(out.willContinue !== undefined
                ? { willContinue: out.willContinue }
                : {}),
            });
          }
          return out.result;
        };
        const regOptions = {
          signal: ac.signal,
        };
        try {
          if (this.tm) {
            await this.tm.registerTool(
              {
                naturalLanguageProperties: {
                  name: def.name,
                  ...(def.title !== undefined ? { title: def.title } : {}),
                  description: def.description,
                },
                inputSchema: def.inputSchema,
                ...(def.outputSchema !== undefined
                  ? { outputSchema: def.outputSchema }
                  : {}),
                annotations: annotationsFor(def),
                execute,
              },
              regOptions,
            );
          } else if (this.mc?.registerTool) {
            await this.mc.registerTool(
              {
                name: def.name,
                ...(def.title !== undefined ? { title: def.title } : {}),
                description: def.description,
                inputSchema: def.inputSchema,
                ...(def.outputSchema !== undefined
                  ? { outputSchema: def.outputSchema }
                  : {}),
                annotations: annotationsFor(def),
                execute,
              },
              regOptions,
            );
          }
          this.diagnostics.conflicts = this.diagnostics.conflicts.filter(
            (c) => !c.startsWith(`${def.name}:`),
          );
        } catch (err) {
          this.registrations.delete(def.name);
          this.defs.delete(def.name);
          const why =
            err instanceof Error ? err.message || err.name : String(err);
          this.diagnostics.conflicts.push(`${def.name}: ${why}`);
          console.error(`registerTool(${def.name}) failed`, err);
        }
      }
    }
    if (this.mode === 'fallback' || this.diagnostics.conflicts.length > 0) {
      this.dispatchEvent(new Event('change'));
    }
  }

  unregister(names: readonly string[]): void {
    for (const name of names) {
      this.registrations.get(name)?.abort();
      this.registrations.delete(name);
      this.defs.delete(name);
    }
    if (this.mode === 'fallback') this.dispatchEvent(new Event('change'));
  }

  unregisterAll(): void {
    this.unregister([...this.registrations.keys()]);
  }

  isRegistered(name: string): boolean {
    return this.registrations.has(name);
  }

  async list(): Promise<WebmcpToolInfo[]> {
    if (this.mc) {
      const currentWindow = typeof window !== 'undefined' ? window : undefined;
      const tools = (await this.mc.getTools()).filter((t) =>
        isFromCurrentWindow(t, currentWindow),
      );
      if (tools.length) {
        const sample =
          tools.find(
            (t) => t.inputSchema !== null && t.inputSchema !== undefined,
          )?.inputSchema ?? tools[0].inputSchema;
        this.diagnostics.schemaType = sample === null ? 'null' : typeof sample;
      }
      const out: WebmcpToolInfo[] = [];
      this.diagnostics.dropped = [];
      for (const t of tools) {
        const name = toolNameOf(t);
        const description = toolDescriptionOf(t);
        const info: WebmcpToolInfo = { name, description };
        if (
          t.inputSchema !== undefined &&
          t.inputSchema !== null &&
          t.inputSchema !== ''
        ) {
          const schema = asObject(t.inputSchema);
          if (!schema) {
            this.diagnostics.dropped.push(`${name}: unparseable inputSchema`);
            continue;
          }
          info.inputSchema = schema;
        }
        if (!this.isOurs(t, info.inputSchema)) {
          this.diagnostics.dropped.push(
            `${name}: not registered by this app${this.defs.has(name) ? ' (description or schema differs)' : ''}`,
          );
          continue;
        }
        const def = this.defs.get(name);
        if (def?.behavior !== undefined) {
          info.behavior = def.behavior;
        }
        out.push(info);
      }
      return out;
    }
    return [...this.defs.values()]
      .map((d) => ({
        name: d.name,
        description: d.description,
        inputSchema: d.inputSchema,
        ...(d.behavior !== undefined ? { behavior: d.behavior } : {}),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    caller: Exclude<WebmcpCaller, 'external'> = 'app',
  ): Promise<WebmcpToolResult> {
    const out = await this.callWithOutput(name, args, signal, caller);
    return out.result;
  }

  async callWithOutput(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    caller: Exclude<WebmcpCaller, 'external'> = 'app',
  ): Promise<WebmcpToolExecutionOutput> {
    const token = { caller };
    try {
      if (this.mc) {
        const currentWindow =
          typeof window !== 'undefined' ? window : undefined;
        const tool = (await this.mc.getTools()).find(
          (t) =>
            toolNameOf(t) === name && isFromCurrentWindow(t, currentWindow),
        );
        if (!tool) {
          return {
            result: { error: `Tool ${name} is not available right now.` },
          };
        }
        const schema =
          tool.inputSchema === undefined ||
          tool.inputSchema === null ||
          tool.inputSchema === ''
            ? undefined
            : (asObject(tool.inputSchema) ?? undefined);
        if (!this.isOurs(tool, schema)) {
          return {
            result: {
              error: `Tool ${name} on this page was not registered by this app; refusing to run it.`,
            },
          };
        }
        this.lastOutputMetaByTool.delete(name);
        const queue = this.pendingOwn.get(name) ?? [];
        queue.push(token);
        this.pendingOwn.set(name, queue);
        const raw = await this.executeNativeTool(tool, args, signal);
        const capturedMeta = this.lastOutputMetaByTool.get(name);
        this.lastOutputMetaByTool.delete(name);
        return { result: parseToolResult(raw), ...capturedMeta };
      }
      const def = this.defs.get(name);
      if (!def) {
        return {
          result: { error: `Tool ${name} is not available right now.` },
        };
      }
      return await this.run(def, args, signal, caller);
    } catch (err) {
      if (signal.aborted) return { result: { error: 'cancelled' } };
      return {
        result: {
          error: `Tool failed: ${(err as Error).message || String(err)}`,
        },
      };
    } finally {
      const queue = this.pendingOwn.get(name);
      const i = queue?.indexOf(token) ?? -1;
      if (queue && i >= 0) queue.splice(i, 1);
    }
  }

  private isOurs(
    t: WebmcpToolHandle,
    schema: Record<string, unknown> | undefined,
  ): boolean {
    const name = toolNameOf(t);
    const description = toolDescriptionOf(t);
    const def = this.defs.get(name);
    if (
      !def ||
      def.description !== description ||
      canonicalJSON(def.inputSchema ?? null) !== canonicalJSON(schema ?? null)
    ) {
      return false;
    }
    if (t.outputSchema !== undefined) {
      const outSchema =
        t.outputSchema === null || t.outputSchema === ''
          ? null
          : asObject(t.outputSchema);
      if (
        canonicalJSON(def.outputSchema ?? null) !==
        canonicalJSON(outSchema ?? null)
      ) {
        return false;
      }
    }
    return true;
  }

  private async executeNativeTool(
    tool: WebmcpToolHandle,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const d = this.diagnostics;
    const first =
      d.argsForm ??
      (typeof tool.inputSchema === 'string' ? 'string' : 'object');
    const useToolExecute = typeof tool.execute === 'function';
    const mc = this.mc;
    if (!useToolExecute && (!mc || typeof mc.executeTool !== 'function')) {
      throw new WebmcpToolError(
        'No native WebMCP execution method available on Tool or document.modelContext.',
      );
    }
    d.invocationPath = useToolExecute
      ? 'Tool#execute()'
      : 'document.modelContext.executeTool()';
    const invoke = (form: 'object' | 'string') => {
      const payload = form === 'string' ? JSON.stringify(args) : args;
      if (useToolExecute) {
        return tool.execute!(payload, { signal });
      }
      return mc!.executeTool!(tool, payload, { signal });
    };
    try {
      const r = await invoke(first);
      d.argsForm = first;
      this.dispatchEvent(new Event('diagnostics'));
      return r;
    } catch (err) {
      const msg = (err as Error)?.message || String(err);
      if (d.argsForm !== null || signal.aborted || !PARSE_ERROR.test(msg)) {
        throw err;
      }
      d.firstError = `${first}: ${msg}`;
      const other = first === 'string' ? 'object' : 'string';
      const r = await invoke(other);
      d.argsForm = other;
      this.dispatchEvent(new Event('diagnostics'));
      return r;
    }
  }

  private async run(
    def: WebmcpToolDefinition<ToolContext>,
    args: Record<string, unknown>,
    signal: AbortSignal,
    caller: WebmcpCaller,
  ): Promise<WebmcpToolExecutionOutput> {
    const isObj =
      typeof args === 'object' && args !== null && !Array.isArray(args);
    const coalesceKey =
      isObj && def.coalesceInFlight
        ? `${def.name}:${canonicalJSON(args)}`
        : null;
    if (coalesceKey) {
      const existing = this.inFlight.get(coalesceKey);
      if (existing) {
        return existing;
      }
    }

    const execPromise = this.runSingle(def, args, signal, caller);
    if (coalesceKey) {
      this.inFlight.set(coalesceKey, execPromise);
      execPromise.finally(() => {
        if (this.inFlight.get(coalesceKey) === execPromise) {
          this.inFlight.delete(coalesceKey);
        }
      });
    }
    return execPromise;
  }

  private async runSingle(
    def: WebmcpToolDefinition<ToolContext>,
    args: Record<string, unknown>,
    signal: AbortSignal,
    caller: WebmcpCaller,
  ): Promise<WebmcpToolExecutionOutput> {
    this.running.add(def.name);
    this.dispatchEvent(new Event('running'));
    if (caller === 'external') this.externalCalls++;
    const started = performance.now();
    let result: WebmcpToolResult;
    let imageDataUrl: string | undefined;
    let scheduling: WebmcpToolExecutionOutput['scheduling'];
    let willContinue: boolean | undefined;
    try {
      if (typeof args !== 'object' || args === null || Array.isArray(args)) {
        throw new WebmcpToolError('Arguments must be a JSON object.');
      }
      const out = await def.execute(args, this.makeContext(signal));
      if (signal.aborted) {
        result = { error: 'cancelled' };
      } else {
        result = out.result;
        imageDataUrl = out.imageDataUrl;
        scheduling = out.scheduling;
        willContinue = out.willContinue;
      }
    } catch (err) {
      if (signal.aborted) result = { error: 'cancelled' };
      else if (err instanceof WebmcpToolError) result = { error: err.message };
      else {
        console.error(`tool ${def.name}`, err);
        result = {
          error: `Internal error in ${def.name}: ${(err as Error).message}`,
        };
      }
    } finally {
      this.running.delete(def.name);
      this.dispatchEvent(new Event('running'));
    }
    this.dispatchEvent(
      new WebmcpCallEvent(
        caller,
        def.name,
        args,
        result,
        Math.round(performance.now() - started),
        imageDataUrl,
      ),
    );
    return {
      result,
      imageDataUrl,
      ...(scheduling !== undefined ? { scheduling } : {}),
      ...(willContinue !== undefined ? { willContinue } : {}),
    };
  }
}
