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

import { WebmcpToolError } from '@ghchinoy/livebridge';

export interface ImageGroundingSource {
  title?: string;
  uri: string;
}

export interface ImageGrounding {
  web_queries?: string[];
  image_queries?: string[];
  sources?: ImageGroundingSource[];
}

/** One image (or animation) on the board. Blobs live in IndexedDB. */
export interface Asset {
  id: string;
  name: string;
  mimeType: string;
  blob: Blob;
  width: number;
  height: number;
  createdAt: number;
  /** How it was made, e.g. "generate_image" or "crop_image". */
  source: string;
  /** Asset(s) this one was derived from. */
  parents: string[];
  /** Prompt or instruction, for generated/edited images. */
  prompt?: string;
  /** Image model that made it (generate/edit only). */
  model?: string;
  /** Quality tier it was made with (generate/edit only). */
  quality?: 'fast' | 'high';
  /** Whether Web & Image Search grounding was used (generate/edit only). */
  grounded?: boolean;
  /** Search queries and source links returned by grounded generation/editing. */
  grounding?: ImageGrounding;
}

export type AssetInput = Omit<Asset, 'id' | 'createdAt' | 'name'> & {
  name?: string;
};

/** The JSON view of an asset that tools return (never the pixels). */
export interface AssetSummary {
  asset_id: string;
  name: string;
  kind: 'image' | 'animation';
  mime_type: string;
  width: number;
  height: number;
  source: string;
  parents: string[];
  prompt?: string;
  quality?: 'fast' | 'high';
}

export function summarize(a: Asset): AssetSummary {
  const s: AssetSummary = {
    asset_id: a.id,
    name: a.name,
    kind: isAnimation(a.mimeType) ? 'animation' : 'image',
    mime_type: a.mimeType,
    width: a.width,
    height: a.height,
    source: a.source,
    parents: a.parents,
  };
  if (a.prompt) s.prompt = a.prompt;
  if (a.quality) s.quality = a.quality;
  return s;
}

export function isAnimation(mimeType: string): boolean {
  return mimeType.startsWith('video/') || mimeType === 'image/gif';
}

const DB_NAME = 'webmcp-live';
const STORE = 'assets';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Board holds the assets (persisted in IndexedDB) and the current selection,
 * and fires `change` whenever either changes.
 */
export class Board extends EventTarget {
  private db: IDBDatabase | null = null;
  private assets = new Map<string, Asset>();
  private readonly dbName: string;
  selectedId: string | null = null;

  constructor(dbName = DB_NAME) {
    super();
    this.dbName = dbName;
  }

  async open(): Promise<void> {
    const req = indexedDB.open(this.dbName, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    this.db = await request(req);
    const all = await request(
      this.db.transaction(STORE).objectStore(STORE).getAll() as IDBRequest<
        Asset[]
      >,
    );
    all.sort((a, b) => a.createdAt - b.createdAt);
    for (const a of all) this.assets.set(a.id, a);
    this.selectedId = all.at(-1)?.id ?? null;
    this.changed();
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  /** Oldest first (restored assets go back to their original place). */
  list(): Asset[] {
    return [...this.assets.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Asset | undefined {
    return this.assets.get(id);
  }

  /** Returns the asset or throws an error the agent can act on. */
  require(id: unknown): Asset {
    const a = typeof id === 'string' ? this.assets.get(id) : undefined;
    if (!a) {
      throw new ToolError(
        `Unknown asset_id ${JSON.stringify(id)}. Call list_assets to see the board.`,
      );
    }
    return a;
  }

  /** The asset a tool should act on: the given id, else the selection. */
  target(id: unknown): Asset {
    if (id === undefined || id === null || id === '') {
      if (!this.selectedId) {
        throw new ToolError(
          'No asset_id given and nothing is selected. Generate an image first.',
        );
      }
      return this.require(this.selectedId);
    }
    return this.require(id);
  }

  async add(input: AssetInput): Promise<Asset> {
    const [asset] = await this.addMany([input]);
    return asset;
  }

  async addMany(inputs: AssetInput[]): Promise<Asset[]> {
    if (!inputs.length) return [];
    // Strictly increasing, so order is stable even within one millisecond.
    const baseCreatedAt = Math.max(
      Date.now(),
      ...[...this.assets.values()].map((x) => x.createdAt + 1),
    );
    const baseSize = this.assets.size;
    const usedIds = new Set(this.assets.keys());
    const added: Asset[] = inputs.map((input, index) => {
      let id: string;
      do {
        id = `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      } while (usedIds.has(id));
      usedIds.add(id);
      return {
        ...input,
        id,
        name:
          input.name ||
          `${input.source.replace(/_image$/, '')} ${baseSize + index + 1}`,
        createdAt: baseCreatedAt + index,
      };
    });
    if (this.db) {
      const tx = this.db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const asset of added) store.put(asset);
      await done(tx);
    }
    for (const asset of added) this.assets.set(asset.id, asset);
    this.selectedId = added.at(-1)!.id;
    this.changed();
    return added;
  }

  select(id: string): Asset {
    const a = this.require(id);
    this.selectedId = a.id;
    this.changed();
    return a;
  }

  /**
   * Deletes an asset and selects its neighbour (next, else previous).
   * Fires `removed` (a {@link RemovedEvent}) so the UI can offer undo,
   * whoever deleted it: the user or an agent's tool call.
   */
  async delete(id: string): Promise<Asset> {
    const a = this.require(id);
    const list = this.list();
    const i = list.findIndex((x) => x.id === a.id);
    const wasSelected = this.selectedId === a.id;
    if (this.db) {
      const tx = this.db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(a.id);
      await done(tx);
    }
    this.assets.delete(a.id);
    if (wasSelected) this.selectedId = (list[i + 1] ?? list[i - 1])?.id ?? null;
    this.changed();
    this.dispatchEvent(new RemovedEvent([a], wasSelected ? a.id : null));
    return a;
  }

  /** Deletes every asset; fires `removed` with all of them. */
  async clear(): Promise<Asset[]> {
    const all = this.list();
    const selected = this.selectedId;
    if (this.db) {
      const tx = this.db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      await done(tx);
    }
    this.assets.clear();
    this.selectedId = null;
    this.changed();
    if (all.length) this.dispatchEvent(new RemovedEvent(all, selected));
    return all;
  }

  /** Undo: puts deleted assets back with their ids, order and selection. */
  async restore(
    assets: Asset[],
    selectedId: string | null = null,
  ): Promise<void> {
    if (this.db && assets.length) {
      const tx = this.db.transaction(STORE, 'readwrite');
      for (const a of assets) tx.objectStore(STORE).put(a);
      await done(tx);
    }
    for (const a of assets) this.assets.set(a.id, a);
    if (selectedId && this.assets.has(selectedId)) this.selectedId = selectedId;
    else if (!this.selectedId) this.selectedId = this.list().at(-1)?.id ?? null;
    this.changed();
  }

  private changed(): void {
    this.dispatchEvent(new Event('change'));
  }
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(tx.error ?? new DOMException('Transaction failed', 'AbortError'));
    tx.onabort = () =>
      reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'));
  });
}

/** Fired by Board after assets are deleted; carries what is needed to undo. */
export class RemovedEvent extends Event {
  readonly assets: Asset[];
  readonly selectedId: string | null;
  constructor(assets: Asset[], selectedId: string | null) {
    super('removed');
    this.assets = assets;
    this.selectedId = selectedId;
  }
}

/** An error whose message is meant for the agent (returned as `error`). */
export class ToolError extends WebmcpToolError {}
