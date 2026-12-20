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

import { describe, expect, it } from 'vitest';
import { ApiKeyStore, maskApiKey, withApiKeyHeader } from './key-store';

describe('ApiKeyStore (IndexedDB)', () => {
  it('persists, reloads, and clears a Gemini API key in IndexedDB', async () => {
    const dbName = `webmcp-key-test-${crypto.randomUUID()}`;
    const store1 = new ApiKeyStore(dbName);
    expect(await store1.load()).toBe('');

    await store1.save('  AIzaTestKey1234567890  ');

    // Fresh store instance verifies durable IndexedDB persistence.
    const store2 = new ApiKeyStore(dbName);
    expect(await store2.load()).toBe('AIzaTestKey1234567890');

    await store2.clear();
    expect(await store1.load()).toBe('');

    indexedDB.deleteDatabase(dbName);
  });

  it('masks keys cleanly for UI display', () => {
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('short')).toBe('••••••••');
    expect(maskApiKey('AIzaSyTestExampleKey9876')).toBe('AIza••••9876');
  });

  it('injects X-Gemini-Api-Key only on same-origin /api/images/ calls', async () => {
    const calls: { url: string; header: string | null }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        header: headers.get('X-Gemini-Api-Key'),
      });
      return new Response('{}', { status: 200 });
    };

    const wrapped = withApiKeyHeader(fakeFetch, () => 'AIza-header-key');
    await wrapped('/api/images/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    await wrapped('https://other.example/api/images/generate', {
      method: 'POST',
    });

    expect(calls).toEqual([
      { url: '/api/images/generate', header: 'AIza-header-key' },
      { url: 'https://other.example/api/images/generate', header: null },
    ]);
  });
});
