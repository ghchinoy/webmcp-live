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
  type WebmcpAnnotations,
  type WebmcpCaller,
  WebmcpCallEvent,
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
  WebmcpCallEvent as ToolCallEvent,
};

export type WebmcpSurface =
  'window.toolManager' | 'document.modelContext' | 'fallback';

export type WebmcpExecMethod = 'Tool.execute()' | 'executeTool()' | null;

export interface WebmcpNaturalLanguageProperties {
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown> | string | null;
  outputSchema?: Record<string, unknown> | string | null;
  annotations?: WebmcpAnnotations | null;
}

export interface WebmcpRegisteredTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown> | string | null;
  outputSchema?: Record<string, unknown> | string | null;
  /** Dec 2026 W3C WebMCP CG draft (PR #416): metadata nested under naturalLanguageProperties. */
  naturalLanguageProperties?: WebmcpNaturalLanguageProperties | null;
  /** Dec 2026 W3C WebMCP CG draft (PR #420): Tool#execute() replaces ModelContext#executeTool(). */
  execute?: (
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  /** WebMCP `Tool.source` (`WindowProxy?`; `null` if owner document is no longer fully active). */
  source?: Window | null;
  /** Legacy pre-PR #348 `RegisteredTool.window`. */
  window?: Window;
  origin?: string;
  annotations?: WebmcpAnnotations | null;
}

export interface ModelContextLike extends EventTarget {
  registerTool(
    tool: {
      name: string;
      title?: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
      annotations?: WebmcpAnnotations;
      naturalLanguageProperties?: {
        title?: string;
        description: string;
        inputSchema?: Record<string, unknown>;
        outputSchema?: Record<string, unknown>;
        annotations?: WebmcpAnnotations;
      };
      execute: (
        input: Record<string, unknown> | string,
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>;
    },
    options?: { signal?: AbortSignal; exposedTo?: string[] },
  ): Promise<void> | void;
  waitForToolsUntil?(promise: Promise<unknown>): void;
  getTools(options?: {
    fromOrigins?: string[];
  }): Promise<WebmcpRegisteredTool[]>;
  /** Present on Chrome 154–159 `document.modelContext`; removed on `window.toolManager` (PR #420). */
  executeTool?(
    tool: WebmcpRegisteredTool,
    input?: Record<string, unknown> | string,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface WebmcpDiagnostics {
  surface: WebmcpSurface;
  execMethod: WebmcpExecMethod;
  schemaType: string;
  argsForm: 'object' | 'string' | null;
  firstError: string;
  dropped: string[];
  conflicts: string[];
}

export class WebmcpLifecycleEvent extends Event {
  readonly toolName: string;
  readonly caller: WebmcpCaller;

  constructor(
    type: 'toolactivated' | 'toolcancel',
    toolName: string,
    caller: WebmcpCaller,
  ) {
    super(type);
    this.toolName = toolName;
    this.caller = caller;
  }
}

export { WebmcpLifecycleEvent as ToolLifecycleEvent };

export type RegisteredTool = WebmcpRegisteredTool;
export type Tool = WebmcpRegisteredTool;
export type ToolInfo = WebmcpToolInfo;
export type ToolResult = WebmcpToolResult;
export type Caller = WebmcpCaller;

interface DetectedSurface {
  surface: WebmcpSurface;
  host: ModelContextLike | null;
}

/**
 * Detects the active native WebMCP surface:
 * 1. `window.toolManager` (Dec 2026 W3C CG draft, PR #416 & PR #420)
 * 2. `document.modelContext` (Chrome 154–159 Origin Trial)
 * 3. `fallback` when neither surface is present.
 */
export function detectWebmcpSurface(
  doc: Document | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): DetectedSurface {
  if (win) {
    const tm = (win as unknown as { toolManager?: ModelContextLike })
      .toolManager;
    if (
      tm &&
      typeof tm.registerTool === 'function' &&
      typeof tm.getTools === 'function'
    ) {
      return { surface: 'window.toolManager', host: tm };
    }
  }
  if (doc) {
    const mc = (doc as unknown as { modelContext?: ModelContextLike })
      .modelContext;
    if (
      mc &&
      typeof mc.registerTool === 'function' &&
      typeof mc.getTools === 'function'
    ) {
      return { surface: 'document.modelContext', host: mc };
    }
  }
  return { surface: 'fallback', host: null };
}

/**
 * Returns the native WebMCP surface (`window.toolManager` or
 * `document.modelContext`) when the browser supports WebMCP, else `null`.
 */
export function nativeModelContext(
  doc: Document | undefined = typeof document !== 'undefined'
    ? document
    : undefined,
  win: Window | undefined = typeof window !== 'undefined' ? window : undefined,
): ModelContextLike | null {
  return detectWebmcpSurface(doc, win).host;
}

const PARSE_ERROR = /parse input arguments|not of type 'object'/i;

function isFromCurrentWindow(
  tool: WebmcpRegisteredTool,
  currentWindow: Window | undefined,
): boolean {
  if (tool.source !== undefined) return tool.source === currentWindow;
  if (tool.window !== undefined) return tool.window === currentWindow;
  return true;
}

function toolMeta(tool: WebmcpRegisteredTool): {
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown> | string | null;
  outputSchema?: Record<string, unknown> | string | null;
  annotations?: WebmcpAnnotations | null;
} {
  const nlp = tool.naturalLanguageProperties;
  if (nlp !== undefined && nlp !== null) {
    return {
      title: nlp.title ?? tool.title,
      description: nlp.description ?? tool.description ?? '',
      inputSchema: nlp.inputSchema,
      outputSchema: nlp.outputSchema,
      annotations: nlp.annotations,
    };
  }
  return {
    title: tool.title,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
  };
}

function inferSurface(
  mc: ModelContextLike | null,
  explicit?: WebmcpSurface,
): WebmcpSurface {
  if (explicit) return explicit;
  if (!mc) return 'fallback';
  if (typeof window !== 'undefined') {
    const tm = (window as unknown as { toolManager?: unknown }).toolManager;
    if (tm && mc === tm) return 'window.toolManager';
  }
  if (typeof document !== 'undefined') {
    const dm = (document as unknown as { modelContext?: unknown }).modelContext;
    if (dm && mc === dm) return 'document.modelContext';
  }
  // PR #420 removes executeTool() on ToolManager in favor of Tool#execute().
  return typeof mc.executeTool === 'function'
    ? 'document.modelContext'
    : 'window.toolManager';
}

function parseToolResult(raw: unknown): WebmcpToolResult {
  if (raw === null || raw === undefined || raw === '') return {};
  if (typeof raw === 'object') {
    return Array.isArray(raw) ? { result: raw } : (raw as WebmcpToolResult);
  }
  if (typeof raw !== 'string') return { result: raw };
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as WebmcpToolResult)
      : { result: v };
  } catch {
    return { result: raw };
  }
}

/**
 * Dual-surface WebMCP tool host supporting:
 * - December 2026 W3C WebMCP CG draft (`window.toolManager`,
 *   `naturalLanguageProperties`, `Tool#execute()`, parsed JSON or JSON string
 *   results, `toolactivated`/`toolcancel`).
 * - Chrome 154–159 Origin Trial (`document.modelContext`, flat descriptors,
 *   `executeTool()`, string or object schemas/arguments).
 * - In-app fallback registry when neither surface is available.
 */
export class ToolHost extends EventTarget {
  readonly mode: 'webmcp' | 'fallback';
  readonly running = new Set<string>();
  externalCalls = 0;
  readonly diagnostics: WebmcpDiagnostics;

  private readonly mc: ModelContextLike | null;
  private readonly defs = new Map<string, WebmcpToolDefinition<ToolContext>>();
  private readonly registrations = new Map<string, AbortController>();
  private readonly makeContext: (signal: AbortSignal) => ToolContext;
  private readonly pendingOwn = new Map<string, { caller: WebmcpCaller }[]>();
  private readonly activeOwn = new Map<string, { caller: WebmcpCaller }[]>();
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
    mc: ModelContextLike | null = nativeModelContext(),
    surface?: WebmcpSurface,
  ) {
    super();
    this.mc = mc;
    this.mode = mc ? 'webmcp' : 'fallback';
    const detectedSurface = inferSurface(mc, surface);
    const execMethod: WebmcpExecMethod = !mc
      ? null
      : detectedSurface === 'window.toolManager' ||
          typeof mc.executeTool !== 'function'
        ? 'Tool.execute()'
        : 'executeTool()';
    this.diagnostics = {
      surface: detectedSurface,
      execMethod,
      schemaType: '',
      argsForm: null,
      firstError: '',
      dropped: [],
      conflicts: [],
    };
    this.makeContext = makeContext;

    if (mc) {
      mc.addEventListener('toolchange', () =>
        this.dispatchEvent(new Event('change')),
      );
      mc.addEventListener('toolactivated', (ev) => {
        const toolName = (ev as Event & { toolName?: string }).toolName;
        if (!toolName) return;
        const caller = this.callerForLifecycle(toolName);
        this.running.add(toolName);
        this.dispatchEvent(new Event('running'));
        this.dispatchEvent(
          new WebmcpLifecycleEvent('toolactivated', toolName, caller),
        );
      });
      mc.addEventListener('toolcancel', (ev) => {
        const toolName = (ev as Event & { toolName?: string }).toolName;
        if (!toolName) return;
        const caller = this.callerForLifecycle(toolName);
        this.running.delete(toolName);
        this.dispatchEvent(new Event('running'));
        this.dispatchEvent(
          new WebmcpLifecycleEvent('toolcancel', toolName, caller),
        );
      });
    }
  }

  private callerForLifecycle(toolName: string): WebmcpCaller {
    const own = this.activeOwn.get(toolName);
    if (own && own.length > 0) return own[0].caller;
    const pending = this.pendingOwn.get(toolName);
    if (pending && pending.length > 0) return pending[0].caller;
    return 'external';
  }

  /**
   * Signals to browser agents that the page is asynchronously registering or
   * updating tools until `promise` settles (`waitForToolsUntil`).
   * Safe no-op in fallback mode or browsers predating WebMCP PR #373.
   */
  waitForToolsUntil(promise: Promise<unknown>): void {
    try {
      this.mc?.waitForToolsUntil?.(promise);
    } catch (err) {
      console.warn('waitForToolsUntil failed', err);
    }
  }

  async register(
    defs: readonly (ToolDef | WebmcpToolDefinition<ToolContext>)[],
  ): Promise<void> {
    const useToolManager = this.diagnostics.surface === 'window.toolManager';
    for (const rawDef of defs) {
      const def: WebmcpToolDefinition<ToolContext> = rawDef;
      if (this.registrations.has(def.name)) continue;
      const ac = new AbortController();
      this.defs.set(def.name, def);
      this.registrations.set(def.name, ac);
      if (this.mc) {
        try {
          const annotations = annotationsFor(def);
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
          const descriptor = useToolManager
            ? {
                name: def.name,
                naturalLanguageProperties: {
                  ...(def.title !== undefined ? { title: def.title } : {}),
                  description: def.description,
                  ...(def.inputSchema !== undefined
                    ? { inputSchema: def.inputSchema }
                    : {}),
                  ...(def.outputSchema !== undefined
                    ? { outputSchema: def.outputSchema }
                    : {}),
                  ...(annotations !== undefined ? { annotations } : {}),
                },
                execute,
              }
            : {
                name: def.name,
                ...(def.title !== undefined ? { title: def.title } : {}),
                description: def.description,
                inputSchema: def.inputSchema,
                ...(def.outputSchema !== undefined
                  ? { outputSchema: def.outputSchema }
                  : {}),
                annotations,
                execute,
              };
          await this.mc.registerTool(descriptor, {
            signal: ac.signal,
            ...(def.exposedTo?.length ? { exposedTo: def.exposedTo } : {}),
          });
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
    if (!this.mc || this.diagnostics.conflicts.length > 0) {
      this.dispatchEvent(new Event('change'));
    }
  }

  unregister(names: readonly string[]): void {
    for (const name of names) {
      this.registrations.get(name)?.abort();
      this.registrations.delete(name);
      this.defs.delete(name);
    }
    if (!this.mc) this.dispatchEvent(new Event('change'));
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
          tools
            .map((t) => toolMeta(t).inputSchema)
            .find((s) => s !== null && s !== undefined) ??
          toolMeta(tools[0]).inputSchema;
        this.diagnostics.schemaType = sample === null ? 'null' : typeof sample;
      }
      const out: WebmcpToolInfo[] = [];
      this.diagnostics.dropped = [];
      for (const t of tools) {
        const meta = toolMeta(t);
        const info: WebmcpToolInfo = {
          name: t.name,
          description: meta.description,
        };
        if (
          meta.inputSchema !== undefined &&
          meta.inputSchema !== null &&
          meta.inputSchema !== ''
        ) {
          const schema = asObject(meta.inputSchema);
          if (!schema) {
            this.diagnostics.dropped.push(`${t.name}: unparseable inputSchema`);
            continue;
          }
          info.inputSchema = schema;
        }
        if (!this.isOurs(t, info.inputSchema)) {
          this.diagnostics.dropped.push(
            `${t.name}: not registered by this app${this.defs.has(t.name) ? ' (description or schema differs)' : ''}`,
          );
          continue;
        }
        const def = this.defs.get(t.name);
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
          (t) => t.name === name && isFromCurrentWindow(t, currentWindow),
        );
        if (!tool) {
          return {
            result: { error: `Tool ${name} is not available right now.` },
          };
        }
        const meta = toolMeta(tool);
        const schema =
          meta.inputSchema === undefined ||
          meta.inputSchema === null ||
          meta.inputSchema === ''
            ? undefined
            : (asObject(meta.inputSchema) ?? undefined);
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
        const active = this.activeOwn.get(name) ?? [];
        active.push(token);
        this.activeOwn.set(name, active);
        const raw = await this.executeViaNative(tool, args, signal);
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
      const active = this.activeOwn.get(name);
      const j = active?.indexOf(token) ?? -1;
      if (active && j >= 0) active.splice(j, 1);
    }
  }

  private isOurs(
    t: WebmcpRegisteredTool,
    schema: Record<string, unknown> | undefined,
  ): boolean {
    const def = this.defs.get(t.name);
    const meta = toolMeta(t);
    if (
      !def ||
      def.description !== meta.description ||
      canonicalJSON(def.inputSchema ?? null) !== canonicalJSON(schema ?? null)
    ) {
      return false;
    }
    if (
      def.title !== undefined &&
      meta.title !== undefined &&
      meta.title !== '' &&
      meta.title !== def.title
    ) {
      return false;
    }
    if (meta.outputSchema !== undefined) {
      const outSchema =
        meta.outputSchema === null || meta.outputSchema === ''
          ? null
          : asObject(meta.outputSchema);
      if (
        canonicalJSON(def.outputSchema ?? null) !==
        canonicalJSON(outSchema ?? null)
      ) {
        return false;
      }
    }
    return true;
  }

  private async executeViaNative(
    tool: WebmcpRegisteredTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const mc = this.mc!;
    const d = this.diagnostics;
    const meta = toolMeta(tool);
    const first =
      d.argsForm ??
      (typeof meta.inputSchema === 'string' ? 'string' : 'object');
    const useToolExecute = typeof tool.execute === 'function';
    d.execMethod = useToolExecute ? 'Tool.execute()' : 'executeTool()';

    const invoke = (form: 'object' | 'string') => {
      const payload = form === 'string' ? JSON.stringify(args) : args;
      if (useToolExecute) {
        return tool.execute!(payload, { signal });
      }
      if (typeof mc.executeTool === 'function') {
        return mc.executeTool(tool, payload, { signal });
      }
      throw new TypeError(
        'Neither Tool.execute() nor ModelContext.executeTool() is available.',
      );
    };

    try {
      const r = await invoke(first);
      d.argsForm = first;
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
