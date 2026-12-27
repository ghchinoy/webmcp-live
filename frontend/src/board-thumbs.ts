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

import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { customElement, property, query } from 'lit/decorators.js';
import type { Asset } from './board';

/**
 * A horizontal, scrollable strip of board thumbnails.
 * - The edges fade only on the side that has more content.
 * - The selected thumbnail is scrolled into view when it changes (e.g. after
 *   a tool adds an asset), so the newest result is always visible.
 * - Keyboard: roving tabindex on the selected thumbnail and its sibling delete
 *   button; Left/Right/Home/End move and select. Fires `select` with
 *   `detail: {id}`.
 * - Delete/Backspace on a thumbnail, or activating its × button, fires `delete`
 *   with `detail: {id}`; keyboard deletion refocuses the new selection.
 */
@customElement('board-thumbs')
export class BoardThumbs extends LitElement {
  @property({ attribute: false }) assets: Asset[] = [];
  @property({ attribute: false }) selectedId: string | null = null;
  @property({ attribute: false }) urlFor: (a: Asset) => string = () => '';
  @query('.viewport') private viewport!: HTMLElement;
  private fallbackObserver: IntersectionObserver | null = null;

  override firstUpdated(): void {
    this.syncFallbackObserver();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.fallbackObserver?.disconnect();
    this.fallbackObserver = null;
  }

  override updated(changed: PropertyValues<this>): void {
    if (changed.has('selectedId') || changed.has('assets')) {
      this.revealSelected();
    }
    if (changed.has('assets')) {
      this.syncFallbackObserver();
    }
  }

  /**
   * Last-resort IntersectionObserver fallback for browsers lacking CSS
   * scroll-driven animations (`animation-timeline: scroll()`).
   */
  private syncFallbackObserver(): void {
    if (CSS.supports('animation-timeline', 'scroll()')) return;
    this.fallbackObserver?.disconnect();
    this.fallbackObserver = null;
    const v = this.viewport;
    const list = v?.querySelector('ul');
    const first = list?.firstElementChild;
    const last = list?.lastElementChild;
    if (!v || !first || !last) {
      v?.classList.remove('more-start', 'more-end');
      return;
    }
    this.fallbackObserver = new IntersectionObserver(
      (entries) => {
        for (const { target, intersectionRatio } of entries) {
          v.classList.toggle(
            target === first ? 'more-start' : 'more-end',
            intersectionRatio < 1,
          );
        }
      },
      { root: v, threshold: 1, rootMargin: '1px' },
    );
    this.fallbackObserver.observe(first);
    this.fallbackObserver.observe(last);
  }

  /** Scrolls only the strip (never the page) so the selection is visible. */
  private revealSelected(): void {
    const v = this.viewport;
    const el = this.renderRoot.querySelector<HTMLElement>('li[data-selected]');
    if (!v || !el) return;
    const left = el.offsetLeft - 8;
    const right = el.offsetLeft + el.offsetWidth + 8 - v.clientWidth;
    let target = v.scrollLeft;
    if (left < v.scrollLeft) target = left;
    else if (right > v.scrollLeft) target = right;
    if (target === v.scrollLeft) return;
    const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
    v.scrollTo({ left: target, behavior: smooth ? 'smooth' : 'auto' });
  }

  private choose(id: string, focus = false): void {
    this.dispatchEvent(
      new CustomEvent('select', {
        detail: { id },
        bubbles: true,
        composed: true,
      }),
    );
    if (focus) {
      void this.updateComplete.then(() =>
        this.renderRoot
          .querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"] .thumb`)
          ?.focus({ preventScroll: true }),
      );
    }
  }

  private requestDelete(id: string, refocus: boolean): void {
    this.dispatchEvent(
      new CustomEvent('delete', {
        detail: { id },
        bubbles: true,
        composed: true,
      }),
    );
    if (refocus) {
      // The host updates selectedId after the delete; follow it.
      setTimeout(() => {
        void this.updateComplete.then(() =>
          this.renderRoot
            .querySelector<HTMLElement>('li[data-selected] .thumb')
            ?.focus({ preventScroll: true }),
        );
      }, 50);
    }
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.assets.length) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')
        ?.dataset.id;
      if (id) {
        e.preventDefault();
        this.requestDelete(id, true);
      }
      return;
    }
    const i = Math.max(
      0,
      this.assets.findIndex((a) => a.id === this.selectedId),
    );
    const last = this.assets.length - 1;
    const rtl = getComputedStyle(this).direction === 'rtl';
    const next: Record<string, number> = {
      ArrowRight: rtl ? i - 1 : i + 1,
      ArrowLeft: rtl ? i + 1 : i - 1,
      Home: 0,
      End: last,
    };
    if (!(e.key in next)) return;
    e.preventDefault();
    const j = Math.min(last, Math.max(0, next[e.key]));
    this.choose(this.assets[j].id, true);
  }

  override render() {
    const sel = this.assets.some((a) => a.id === this.selectedId)
      ? this.selectedId
      : this.assets.at(-1)?.id;
    return html`<div class="viewport">
      <ul aria-label="Board assets" @keydown=${this.onKey}>
        ${this.assets.map((a) => {
          const selected = a.id === sel;
          const isVideo = a.mimeType.startsWith('video/');
          const isAnim = a.mimeType === 'image/gif' || isVideo;
          const label = isVideo
            ? `${a.name} (MP4 anim)`
            : isAnim
              ? `${a.name} (anim)`
              : a.name;
          return html`<li data-id=${a.id} ?data-selected=${selected}>
            <button
              type="button"
              class="thumb"
              aria-pressed=${selected ? 'true' : 'false'}
              aria-label=${label}
              tabindex=${selected ? 0 : -1}
              title=${`${a.name} · ${a.source} · ${a.width}×${a.height}`}
              aria-keyshortcuts="Delete"
              @click=${() => this.choose(a.id)}
            >
              ${
                isVideo
                  ? html`<span class="vid" aria-hidden="true">MP4</span>`
                  : html`<img src=${this.urlFor(a)} alt="" loading="lazy" />`
              }
              ${isAnim ? html`<span class="tag" aria-hidden="true">anim</span>` : nothing}
            </button>
            <button
              type="button"
              class="del"
              aria-label=${`Delete ${a.name}`}
              title="Delete (undo available)"
              tabindex=${selected ? 0 : -1}
              @click=${(e: MouseEvent) => {
                this.requestDelete(a.id, e.detail === 0);
              }}
            >×</button>
          </li>`;
        })}
      </ul>
    </div>`;
  }

  static override styles = css`
    :host { display: block; min-width: 0; }
    .viewport {
      position: relative;
      overflow-x: auto;
      overflow-y: hidden;
      overscroll-behavior-x: contain;
      scroll-snap-type: x proximity;
      --fade-size: 40px;
      --fade-dir: right;
      --fade-start-pos: 0;
      --fade-end-pos: 100%;
      scroll-padding-inline: var(--fade-size);
      scrollbar-width: thin;
      scrollbar-color: transparent transparent;
      mask:
        linear-gradient(black, black) no-clip subtract,
        linear-gradient(to var(--fade-dir), black, transparent) var(--fade-start-pos) 0 / var(--fade-start) 100% no-repeat no-clip,
        linear-gradient(to var(--fade-dir), transparent, black) var(--fade-end-pos) 0 / var(--fade-end) 100% no-repeat no-clip;
      animation: reveal-fade-start linear both, hide-fade-end linear both;
      animation-timeline: scroll(self inline);
      animation-range: 0 var(--fade-size), calc(100% - var(--fade-size)) 100%;
    }
    .viewport:dir(rtl) {
      --fade-dir: left;
      --fade-start-pos: 100%;
      --fade-end-pos: 0;
    }
    @keyframes reveal-fade-start {
      to {
        --fade-start: var(--fade-size);
      }
    }
    @keyframes hide-fade-end {
      from {
        --fade-end: var(--fade-size);
      }
    }
    @supports not (animation-timeline: scroll()) {
      .viewport {
        animation: none;
        transition: --fade-start 0.2s, --fade-end 0.2s;
      }
      .viewport.more-start {
        --fade-start: var(--fade-size);
      }
      .viewport.more-end {
        --fade-end: var(--fade-size);
      }
    }
    .viewport:hover, .viewport:focus-within { scrollbar-color: var(--outline-variant) transparent; }
    ul { display: flex; gap: 8px; list-style: none; margin: 0; padding: 5px; }
    li {
      position: relative;
      flex: 0 0 auto;
      width: 72px;
      height: 72px;
      border-radius: var(--radius-m);
      scroll-snap-align: start;
      background: var(--surface-container);
      box-shadow: inset 0 0 0 1px var(--outline-variant);
      transition:
        transform var(--duration-fast) var(--easing-standard),
        box-shadow var(--duration-fast) var(--easing-standard);
    }
    li:hover { transform: translateY(-1px); }
    .thumb {
      display: block;
      width: 100%;
      height: 100%;
      padding: 0;
      border: 0;
      border-radius: inherit;
      overflow: hidden;
      background: transparent;
      color: inherit;
      cursor: pointer;
      outline-offset: 2px;
    }
    .thumb:focus-visible { outline: var(--focus); }
    .del {
      position: absolute;
      top: 4px;
      right: 4px;
      min-width: 24px;
      min-height: 24px;
      width: 24px;
      height: 24px;
      padding: 0;
      border: 0;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font: 600 15px/1 var(--font);
      background: rgba(0, 0, 0, 0.65);
      color: #fff;
      cursor: pointer;
      opacity: 0;
      outline-offset: 2px;
      transition: opacity var(--duration-fast) var(--easing-standard), background-color var(--duration-fast) var(--easing-standard);
    }
    li:hover .del, li:focus-within .del { opacity: 1; }
    @media (hover: none) { li[data-selected] .del { opacity: 1; } }
    .del:hover { background: var(--danger); color: var(--on-danger); }
    .del:focus-visible { opacity: 1; outline: var(--focus); }
    li[data-selected] { box-shadow: 0 0 0 3px var(--primary); }
    img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .vid { display: flex; width: 100%; height: 100%; align-items: center; justify-content: center; font: 600 12px var(--font-mono); color: var(--on-surface-variant); }
    .tag { position: absolute; right: 4px; bottom: 4px; padding: 0 5px; border-radius: 6px; font-size: 10px; background: rgba(0, 0, 0, 0.6); color: #fff; }
    @media (forced-colors: active) {
      li[data-selected] { border: 2px solid Highlight; }
      .thumb:focus-visible, .del:focus-visible { outline: 2px solid CanvasText; outline-offset: 2px; }
    }
    @media (prefers-reduced-motion: reduce) { li, .del { transition: none; } }
  `;
}
