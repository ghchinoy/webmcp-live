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

import { PcmMic, PcmPlayer } from '@ghchinoy/livebridge';

/** 16 kHz mono PCM microphone capture; calls back with base64 chunks (~128 ms). */
export class Mic {
  private mic: PcmMic | null = null;

  async start(onChunk: (base64: string) => void): Promise<void> {
    this.stop();
    let startErr: unknown;
    const mic = new PcmMic({
      onError: (err) => {
        startErr = err;
      },
    });
    this.mic = mic;
    await mic.start(onChunk);
    if (startErr !== undefined) {
      throw startErr;
    }
  }

  stop(): void {
    this.mic?.stop();
    this.mic = null;
  }
}

/** Gapless playback of 16-bit PCM chunks, with flush on interruption. */
export class Player {
  private readonly player = new PcmPlayer();
  private rate = 24000;

  setRate(mimeType: string): void {
    const m = /rate=(\d+)/.exec(mimeType);
    const rate = m ? Number(m[1]) : 24000;
    if (rate !== this.rate) {
      this.player.destroy();
      this.rate = rate;
    }
    this.player.init(this.rate);
  }

  feed(data: ArrayBuffer): void {
    if (!data.byteLength) return;
    if (!this.player.context) {
      this.player.init(this.rate);
    }
    this.player.feed(data);
  }

  flush(): void {
    this.player.flushAndInterrupt();
  }

  close(): void {
    this.player.destroy();
  }
}
