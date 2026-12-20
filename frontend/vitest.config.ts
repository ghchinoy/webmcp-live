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

import { realpathSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
import { markdown } from './markdown-plugin.js';
import { playwright } from '@vitest/browser-playwright';

const executablePath = process.env.CHROMIUM_PATH || undefined;

export default defineConfig({
  plugins: [markdown()],
  server: { fs: { allow: ['.', '../docs', realpathSync('node_modules')] } },
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'],
    include: [
      'axe-core',
      'lit',
      'lit/decorators.js',
      'lit/directives/unsafe-html.js',
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
    testTimeout: 60000,
    fileParallelism: !process.env.CI,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: {
          executablePath,
          args: ['--disable-dev-shm-usage'],
        },
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
});
