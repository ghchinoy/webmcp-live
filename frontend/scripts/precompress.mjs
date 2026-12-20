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

// Build-time pre-compressor for Vite hashed assets (/assets/*).
// Generates sibling .br (Brotli) and .gz (Gzip) files so the Go server can
// serve compressed bundles (especially the 32 MB ffmpeg.wasm core) with zero
// runtime CPU cost.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const dir = process.argv[2] ?? 'dist/assets';
const exts = new Set(['.wasm', '.js', '.mjs', '.css', '.svg', '.json']);
const minBytes = 1024;

let files = 0;
let rawTotal = 0;
let brTotal = 0;
let gzTotal = 0;

for (const name of readdirSync(dir)) {
  const ext = extname(name).toLowerCase();
  if (!exts.has(ext)) continue;
  const fullPath = join(dir, name);
  const st = statSync(fullPath);
  if (!st.isFile() || st.size < minBytes) continue;

  const raw = readFileSync(fullPath);
  // Quality 9 gives near-optimal Brotli ratio on 32 MB .wasm (~8 MB) in ~4s
  // during Cloud Build without stalling container builds like quality 11.
  const br = brotliCompressSync(raw, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: 9,
      [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
  const gz = gzipSync(raw, { level: 9 });

  if (br.length < raw.length) {
    writeFileSync(`${fullPath}.br`, br);
  }
  if (gz.length < raw.length) {
    writeFileSync(`${fullPath}.gz`, gz);
  }

  files++;
  rawTotal += raw.length;
  brTotal += br.length;
  gzTotal += gz.length;
  const mb = (n) => (n / (1024 * 1024)).toFixed(2);
  console.log(
    `precompress ${name}: raw=${mb(raw.length)}MB br=${mb(br.length)}MB gz=${mb(gz.length)}MB`,
  );
}

console.log(
  `precompressed ${files} asset(s): raw=${(rawTotal / 1048576).toFixed(2)}MB -> br=${(brTotal / 1048576).toFixed(2)}MB, gz=${(gzTotal / 1048576).toFixed(2)}MB`,
);
