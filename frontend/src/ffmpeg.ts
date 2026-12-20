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

import { FFmpeg } from '@ffmpeg/ffmpeg';
// The single-thread core is bundled and served by this app (no CDN, and no
// COOP/COEP headers needed, unlike the multi-thread core).
import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';
import { ToolError } from './board';
import type { FfmpegJob } from './image-ops';

const JOB_TIMEOUT_MS = 90_000;

/**
 * Runs ffmpeg jobs one at a time in a lazily loaded ffmpeg.wasm worker.
 * `cancel()` terminates the worker (the only way to stop a running exec).
 * After any failure other than a clean non-zero exit the worker is also
 * dropped: a wasm trap ("memory access out of bounds", "Aborted()") leaves
 * the module's memory corrupt, and every later command would fail with
 * garbled arguments. The next job loads a fresh worker.
 */
export class FfmpegRunner {
  private ffmpeg: FFmpeg | null = null;
  private loading: Promise<FFmpeg> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private log: string[] = [];
  /** Milliseconds the last load took (0 when already warm). */
  lastLoadMs = 0;
  /** Milliseconds the first load in this page took (null until loaded). */
  firstLoadMs: number | null = null;
  /** How many times a crashed worker was replaced. */
  restarts = 0;

  get loaded(): boolean {
    return this.ffmpeg !== null;
  }

  async load(): Promise<FFmpeg> {
    if (this.ffmpeg) return this.ffmpeg;
    if (!this.loading) {
      this.loading = (async () => {
        const started = performance.now();
        const ff = new FFmpeg();
        ff.on('log', ({ message }) => {
          this.log.push(message);
          if (this.log.length > 40) this.log.shift();
        });
        await ff.load({ coreURL, wasmURL });
        this.lastLoadMs = Math.round(performance.now() - started);
        this.firstLoadMs ??= this.lastLoadMs;
        this.ffmpeg = ff;
        return ff;
      })().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  /** Runs a job on the given input blobs (same order as `job.inputs`). */
  run(job: FfmpegJob, blobs: Blob[]): Promise<Blob> {
    const next = this.queue.then(() => this.exec(job, blobs));
    this.queue = next.catch(() => {});
    return next;
  }

  cancel(): void {
    this.ffmpeg?.terminate();
    this.ffmpeg = null;
  }

  private reset(ff: FFmpeg): void {
    if (this.ffmpeg !== ff) return;
    this.ffmpeg = null;
    this.restarts++;
    try {
      ff.terminate();
    } catch {
      // already gone
    }
  }

  private async exec(job: FfmpegJob, blobs: Blob[]): Promise<Blob> {
    this.lastLoadMs = 0;
    const ff = await this.load();
    this.log = [];
    try {
      for (let i = 0; i < job.inputs.length; i++) {
        await ff.writeFile(
          job.inputs[i],
          new Uint8Array(await blobs[i].arrayBuffer()),
        );
      }
      const code = await ff.exec(job.args, JOB_TIMEOUT_MS);
      if (code !== 0) {
        const tail = this.log.slice(-4).join(' | ');
        if (/Aborted\(\)/.test(this.log.join('\n'))) this.reset(ff);
        throw new ToolError(
          `ffmpeg failed (exit ${code}): ${tail}`.slice(0, 600),
        );
      }
      const data = (await ff.readFile(job.output)) as Uint8Array;
      return new Blob([data.slice()], { type: job.mimeType });
    } catch (err) {
      if (err instanceof ToolError) throw err;
      // The ffmpeg.wasm worker rejects with a plain string (e.toString()),
      // and terminate() with an Error; keep whichever we get.
      const why = err instanceof Error ? err.message : String(err);
      const tail = this.log.slice(-3).join(' | ');
      const crashed = this.ffmpeg === ff;
      this.reset(ff);
      if (crashed) {
        throw new ToolError(
          `ffmpeg crashed: ${why}. A fresh ffmpeg is used on the next call, so retrying once is reasonable.`.slice(
            0,
            600,
          ),
        );
      }
      throw new ToolError(
        `ffmpeg stopped: ${why}${tail ? ` (log: ${tail})` : ''}`.slice(0, 600),
      );
    } finally {
      if (this.ffmpeg === ff) {
        for (const f of [...job.inputs, job.output]) {
          await ff.deleteFile(f).catch(() => {});
        }
      }
    }
  }
}
