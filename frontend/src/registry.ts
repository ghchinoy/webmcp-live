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
  type WebmcpCaller,
  WebmcpCallEvent,
  type WebmcpDiagnostics,
  type WebmcpRegisteredTool,
  type WebmcpToolInfo,
  WebmcpToolHost,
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

export type RegisteredTool = WebmcpRegisteredTool;
export type Tool = WebmcpRegisteredTool;
export type ToolInfo = WebmcpToolInfo;
export type ToolResult = WebmcpToolResult;
export type Caller = WebmcpCaller;

/**
 * ToolHost registers the app's tools and lets an in-page agent discover and
 * call them through shared `WebmcpToolHost` (supporting both native
 * `document.modelContext` and an in-app fallback registry).
 */
export class ToolHost extends WebmcpToolHost<ToolContext> {
  override register(defs: readonly ToolDef[]): Promise<void> {
    return super.register(defs);
  }
}
