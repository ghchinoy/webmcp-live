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

export type AuthMode = 'vertex' | 'gemini-api' | 'byok';

export interface ServerConfig {
  version?: string;
  commit?: string;
  authMode: AuthMode;
  liveBackend: string;
  liveModel: string;
  liveVoice?: string;
  imageModel: string;
  imageModelHigh: string;
  requiresClientKey: boolean;
  allowClientKey: boolean;
  telemetry?: boolean;
}

const KEY_DB_NAME = 'webmcp-live-keys';
const KEY_STORE = 'secrets';
const GEMINI_KEY_ID = 'gemini_api_key';

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Masks an API key for display (e.g. `AIza••••9xyz`), avoiding full-key leaks
 * in screenshots or casual shoulder-surfing.
 */
export function maskApiKey(key: string): string {
  const k = key.trim();
  if (!k) return '';
  if (k.length <= 8) return '••••••••';
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

/**
 * Dedicated IndexedDB store for a browser-local Gemini Developer API key in
 * BYOK mode. Kept in its own database separate from board image assets.
 */
export class ApiKeyStore {
  private readonly dbName: string;

  constructor(dbName = KEY_DB_NAME) {
    this.dbName = dbName;
  }

  private async open(): Promise<IDBDatabase> {
    const req = indexedDB.open(this.dbName, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(KEY_STORE)) {
        req.result.createObjectStore(KEY_STORE, { keyPath: 'id' });
      }
    };
    return idbRequest(req);
  }

  async load(): Promise<string> {
    const db = await this.open();
    try {
      const tx = db.transaction(KEY_STORE, 'readonly');
      const rec = (await idbRequest(
        tx.objectStore(KEY_STORE).get(GEMINI_KEY_ID) as IDBRequest<
          { id: string; value?: string } | undefined
        >,
      )) as { id: string; value?: string } | undefined;
      return typeof rec?.value === 'string' ? rec.value.trim() : '';
    } finally {
      db.close();
    }
  }

  async save(apiKey: string): Promise<void> {
    const cleaned = apiKey.trim();
    if (!cleaned) {
      await this.clear();
      return;
    }
    const db = await this.open();
    try {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      tx.objectStore(KEY_STORE).put({
        id: GEMINI_KEY_ID,
        value: cleaned,
        updatedAt: Date.now(),
      });
      await idbTransactionDone(tx);
    } finally {
      db.close();
    }
  }

  async clear(): Promise<void> {
    const db = await this.open();
    try {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      tx.objectStore(KEY_STORE).delete(GEMINI_KEY_ID);
      await idbTransactionDone(tx);
    } finally {
      db.close();
    }
  }
}

/**
 * Generates an ephemeral 8-hex-character per-tab session ID stored strictly in
 * memory (never persisted to cookies, localStorage, or IndexedDB; resets on
 * page reload) so Cloud Logging can group calls from one open tab without
 * cross-visit tracking or PII.
 */
export function createTabSessionId(): string {
  const bytes = new Uint8Array(4);
  if (
    typeof crypto !== 'undefined' &&
    typeof crypto.getRandomValues === 'function'
  ) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const TAB_SESSION_ID = createTabSessionId();

/**
 * Wraps `fetch` so same-origin `/api/images/*` calls carry the ephemeral
 * `X-Session-Id` header and (when set) the BYOK key in `X-Gemini-Api-Key`
 * (never in URL query parameters).
 */
export function withApiKeyHeader(
  baseFetch: typeof fetch,
  getApiKey: () => string,
  sessionId: string = TAB_SESSION_ID,
): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.pathname
          : input.url;
    if (urlStr.startsWith('/api/images/')) {
      const headers = new Headers(init?.headers);
      if (sessionId) {
        headers.set('X-Session-Id', sessionId);
      }
      const key = getApiKey().trim();
      if (key) {
        headers.set('X-Gemini-Api-Key', key);
      }
      return baseFetch(input, { ...init, headers });
    }
    return baseFetch(input, init);
  };
}
