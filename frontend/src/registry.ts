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
  detectWebmcpSurface,
  type ModelContextLike,
  nativeModelContext,
  type ToolManagerLike,
  type WebmcpCaller,
  WebmcpCallEvent,
  type WebmcpDiagnostics,
  type WebmcpExecMethod,
  WebmcpLifecycleEvent,
  type WebmcpRegisteredTool,
  type WebmcpSurface,
  type WebmcpSurfaceInit,
  type WebmcpToolInfo,
  WebmcpToolHost,
  type WebmcpToolResult,
} from '@ghchinoy/livebridge';
import type { ToolContext, ToolDef } from './tools';

export {
  annotationsFor,
  asObject,
  canonicalJSON,
  detectWebmcpSurface,
  type ModelContextLike,
  nativeModelContext,
  type ToolManagerLike,
  WebmcpCallEvent as ToolCallEvent,
  WebmcpLifecycleEvent as ToolLifecycleEvent,
  type WebmcpDiagnostics,
  type WebmcpExecMethod,
  type WebmcpSurface,
  type WebmcpSurfaceInit,
};

export type RegisteredTool = WebmcpRegisteredTool;
export type Tool = WebmcpRegisteredTool;
export type ToolInfo = WebmcpToolInfo;
export type ToolResult = WebmcpToolResult;
export type Caller = WebmcpCaller;

/**
 * ToolHost registers the app's tools and lets an in-page agent discover and
 * call them through shared `WebmcpToolHost` (supporting Dec 2026 W3C WebMCP
 * `window.toolManager` + `Tool.execute()`, Chrome 154–159
 * `document.modelContext`, and an in-app fallback registry).
 */
export class ToolHost extends WebmcpToolHost<ToolContext> {
  // Ref-counted actual tool executions. Works around @ghchinoy/livebridge
  // <= 0.11.0 adding toolName to `this.running` inside the browser
  // `toolactivated` listener (livebridge-5uy): Chrome 159 dispatches
  // `toolactivated` asynchronously after fast microtask tools like
  // `list_assets` have already completed, which otherwise leaves `toolName`
  // stuck in `this.running` forever.
  private readonly activeCounts = new Map<string, number>();

  override register(defs: readonly ToolDef[]): Promise<void> {
    const wrapped: ToolDef[] = defs.map((def) => ({
      ...def,
      execute: async (args, ctx) => {
        const prev = this.activeCounts.get(def.name) ?? 0;
        this.activeCounts.set(def.name, prev + 1);
        if (prev === 0) {
          this.running.add(def.name);
          super.dispatchEvent(new Event('running'));
        }
        try {
          return await def.execute(args, ctx);
        } finally {
          const next = (this.activeCounts.get(def.name) ?? 1) - 1;
          if (next <= 0) {
            this.activeCounts.delete(def.name);
            this.running.delete(def.name);
          } else {
            this.activeCounts.set(def.name, next);
          }
          super.dispatchEvent(new Event('running'));
        }
      },
    }));
    return super.register(wrapped);
  }

  override dispatchEvent(event: Event): boolean {
    if (event.type === 'running') {
      // Sync `this.running` to ref-counted actual executions:
      // - Scrub stale entries re-added by async `toolactivated` after completion.
      // - Preserve entries still in flight when an overlapping call finishes.
      for (const name of [...this.running]) {
        if (!this.activeCounts.get(name)) {
          this.running.delete(name);
        }
      }
      for (const [name, count] of this.activeCounts) {
        if (count > 0) this.running.add(name);
      }
    }
    return super.dispatchEvent(event);
  }
}
