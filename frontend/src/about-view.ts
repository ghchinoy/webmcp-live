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
import { customElement, property, state } from 'lit/decorators.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import webmcpDoc from '../../docs/webmcp.md';
import type { TocEntry } from '../markdown-render.js';

export interface MarkdownDocData {
  html: string;
  toc: TocEntry[];
}

/**
 * Reusable Lit 3 Markdown & technical document reader WebComponent
 * (`<markdown-doc>`, mirrored in `@ghchinoy/demo-widgets/markdown-doc`).
 * Accepts a build-time `{ html, toc }` payload via `.doc`; renders a sticky
 * scroll-spy table of contents on wide screens, wraps `<pre>` blocks with a
 * keyboard-focusable region and copy button, and wraps `<table>` elements in
 * focusable scroll containers.
 */
@customElement('markdown-doc')
export class MarkdownDoc extends LitElement {
  @property({ attribute: false }) doc: MarkdownDocData = { html: '', toc: [] };
  @property({ attribute: 'toc-title' }) tocTitle = 'On this page';
  @state() private active = '';
  @state() private liveStatus = '';
  private observer: IntersectionObserver | null = null;
  private themeObserver: MutationObserver | null = null;

  override connectedCallback(): void {
    super.connectedCallback();
    this.themeObserver = new MutationObserver(() => this.syncThemeImages());
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }

  protected override updated(changed: PropertyValues<this>): void {
    if (changed.has('doc')) {
      this.enhanceArticle();
    }
  }

  private syncThemeImages(): void {
    const isDark = document.documentElement.dataset.theme === 'dark';
    for (const img of this.renderRoot.querySelectorAll<HTMLImageElement>(
      'article img[data-light-src][data-dark-src]',
    )) {
      const target = isDark ? img.dataset.darkSrc : img.dataset.lightSrc;
      if (target && img.getAttribute('src') !== target) {
        img.setAttribute('src', target);
      }
    }
  }

  private enhanceArticle(): void {
    for (const pre of this.renderRoot.querySelectorAll<HTMLPreElement>(
      'article pre',
    )) {
      if (pre.parentElement?.classList.contains('code')) continue;
      const btn = document.createElement('button');
      btn.className = 'copy';
      btn.type = 'button';
      btn.textContent = 'Copy';
      btn.setAttribute('aria-label', 'Copy code');
      btn.addEventListener('click', () => {
        void navigator.clipboard
          ?.writeText(pre.querySelector('code')?.textContent ?? '')
          .then(() => {
            btn.textContent = 'Copied';
            this.liveStatus = '';
            queueMicrotask(() => {
              this.liveStatus = 'Code copied to clipboard.';
            });
            setTimeout(() => (btn.textContent = 'Copy'), 1500);
          });
      });
      const wrap = document.createElement('div');
      wrap.className = 'code';
      pre.replaceWith(wrap);
      wrap.append(btn, pre);
      // Scrollable regions must be reachable by keyboard.
      pre.tabIndex = 0;
      pre.setAttribute('aria-label', 'Code example');
    }
    let tableIndex = 0;
    for (const table of this.renderRoot.querySelectorAll('article table')) {
      if (table.parentElement?.classList.contains('table')) continue;
      tableIndex++;
      let heading = '';
      let prev: Element | null = table.previousElementSibling;
      while (prev) {
        if (/^H[1-6]$/.test(prev.tagName)) {
          heading = prev.textContent?.trim() ?? '';
          break;
        }
        prev = prev.previousElementSibling;
      }
      const wrap = document.createElement('div');
      wrap.className = 'table';
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'region');
      wrap.setAttribute(
        'aria-label',
        heading ? `${heading} table (${tableIndex})` : `Table ${tableIndex}`,
      );
      table.replaceWith(wrap);
      wrap.append(table);
    }
    this.syncThemeImages();
    this.observer?.disconnect();
    this.observer = new IntersectionObserver(
      (entries) => {
        const hit = entries
          .filter((e) => e.isIntersecting)
          .sort(
            (a, b) => a.boundingClientRect.top - b.boundingClientRect.top,
          )[0];
        if (hit) this.active = hit.target.id;
      },
      { rootMargin: '0px 0px -70% 0px' },
    );
    this.renderRoot
      .querySelectorAll('article h2, article h3')
      .forEach((h) => this.observer!.observe(h));
    if (location.hash)
      this.scrollToId(decodeURIComponent(location.hash.slice(1)), false);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.observer?.disconnect();
    this.themeObserver?.disconnect();
  }

  /** Ids live in the shadow root, so in-page links are resolved here. */
  private scrollToId(id: string, smooth = true): void {
    const el = this.renderRoot.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    if (!el) return;
    el.scrollIntoView({
      behavior:
        smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'smooth'
          : 'auto',
    });
    el.setAttribute('tabindex', '-1');
    el.focus({ preventScroll: true });
    history.replaceState(history.state, '', `#${id}`);
  }

  private onClick(e: MouseEvent): void {
    const a = (e.composedPath()[0] as HTMLElement).closest?.('a');
    const href = a?.getAttribute('href');
    if (href?.startsWith('#')) {
      e.preventDefault();
      this.scrollToId(href.slice(1));
    }
  }

  override render() {
    const toc = this.doc?.toc ?? [];
    const bodyHtml = this.doc?.html ?? '';
    return html`<div class="layout" @click=${this.onClick}>
      ${
        toc.length
          ? html`<nav aria-label=${this.tocTitle}>
            <p class="nav-title">${this.tocTitle}</p>
            <ol>
              ${toc.map(
                (t) => html`<li class="d${t.depth}">
                  <a
                    href="#${t.id}"
                    aria-current=${this.active === t.id ? 'location' : 'false'}
                    >${t.text}</a
                  >
                </li>`,
              )}
            </ol>
          </nav>`
          : nothing
      }
      <article>${unsafeHTML(bodyHtml)}</article>
      <span class="sr" role="status" aria-live="polite">${this.liveStatus}</span>
    </div>`;
  }

  static override styles = css`
    :host { display: block; height: 100%; overflow-y: auto; background: var(--surface); color: var(--on-surface); scroll-padding-top: 16px; }
    .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .layout { display: grid; grid-template-columns: 240px minmax(0, 72ch); gap: 48px; justify-content: center; padding: 32px 24px 96px; }
    nav { position: sticky; top: 24px; align-self: start; max-height: calc(100vh - 120px); overflow-y: auto; font-size: 13px; line-height: 18px; }
    .nav-title { margin: 0 0 8px; font-weight: 600; color: var(--on-surface-variant); text-transform: uppercase; letter-spacing: 0.06em; font-size: 11px; }
    nav ol { list-style: none; margin: 0; padding: 0; }
    nav li { margin: 0; }
    nav li.d3 { padding-left: 12px; }
    nav a {
      display: block;
      padding: 4px 10px;
      border-radius: var(--radius-s);
      color: var(--on-surface-variant);
      text-decoration: none;
    }
    nav a:hover { background: var(--surface-container); color: var(--on-surface); }
    nav a[aria-current='location'] { background: var(--primary-container); color: var(--on-primary-container); font-weight: 500; }
    article { font-size: 16px; line-height: 26px; min-width: 0; }
    article :is(h1, h2, h3) { font-family: var(--font-display); scroll-margin-top: 16px; outline: none; }
    h1 { font-size: 36px; line-height: 44px; font-weight: 400; letter-spacing: -0.01em; margin: 0 0 24px; }
    h2 { font-size: 24px; line-height: 30px; font-weight: 500; margin: 48px 0 12px; }
    h3 { font-size: 18px; line-height: 24px; font-weight: 600; margin: 32px 0 8px; }
    p, ul, ol { margin: 0 0 16px; }
    li { margin: 4px 0; }
    a { color: var(--primary); text-underline-offset: 2px; overflow-wrap: anywhere; }
    a:focus-visible, button:focus-visible, pre:focus-visible, .table:focus-visible { outline: var(--focus); outline-offset: 2px; border-radius: 4px; }
    .copy:focus-visible { outline: 3px solid var(--code-fg); outline-offset: 2px; }
    strong { font-weight: 600; }
    blockquote {
      margin: 0 0 24px;
      padding: 20px 24px;
      border-radius: var(--radius-xl);
      background: var(--surface-container);
      box-shadow: var(--shadow-1);
    }
    blockquote p:first-child { font-size: 20px; line-height: 28px; margin-bottom: 12px; }
    blockquote ul { margin: 0; padding-left: 20px; }
    blockquote > :last-child { margin-bottom: 0; }
    :not(pre) > code { font: 0.9em var(--font-mono); padding: 1px 6px; border-radius: 6px; background: var(--surface-container-high); overflow-wrap: anywhere; }
    .code { position: relative; margin: 0 0 20px; }
    pre {
      margin: 0;
      padding: 14px 16px;
      overflow-x: auto;
      background: var(--code-bg);
      color: var(--code-fg);
      border: 1px solid var(--code-border);
      border-radius: var(--radius-s);
      font: 13px/20px var(--font-mono);
      tab-size: 2;
    }
    pre code { font: inherit; background: none; padding: 0; }
    .copy {
      position: absolute;
      top: 8px;
      right: 8px;
      height: 24px;
      padding: 0 10px;
      border-radius: 999px;
      border: 1px solid var(--code-border);
      background: rgba(255, 255, 255, 0.08);
      color: var(--code-fg);
      font: 12px var(--font);
      cursor: pointer;
      transition: background-color var(--duration-fast) var(--easing-standard);
    }
    .copy:hover { background: rgba(255, 255, 255, 0.16); }
    .table { overflow-x: auto; margin: 0 0 24px; border-radius: var(--radius-m); box-shadow: var(--shadow-1); background: var(--surface-bright); }
    article img { display: block; max-width: 100%; height: auto; margin: 24px auto; border-radius: var(--radius-m); border: 1px solid var(--outline-variant); box-shadow: var(--shadow-1); }
    table { border-collapse: collapse; width: 100%; font-size: 14px; line-height: 20px; }
    th, td { padding: 10px 12px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--outline-variant); }
    th { background: var(--surface-container); font-weight: 600; }
    tr:last-child td { border-bottom: 0; }
    @media (max-width: 960px) {
      .layout { grid-template-columns: minmax(0, 1fr); gap: 16px; padding: 20px 16px 64px; }
      nav { position: static; max-height: none; padding: 12px; border-radius: var(--radius-l); background: var(--surface-container); }
    }
    /* Luminous 0.17 phone typography scale step-down (<=768px) */
    @media (max-width: 768px) {
      h1 { font-size: 28px; line-height: 36px; }
      h2 { font-size: 20px; line-height: 26px; margin-top: 36px; }
      h3 { font-size: 16px; line-height: 22px; margin-top: 24px; }
      blockquote p:first-child { font-size: 17px; line-height: 24px; }
    }
  `;
}

/**
 * "WebMCP in 12 minutes": `<markdown-doc>` pre-bound to `docs/webmcp.md`.
 */
@customElement('webmcp-about')
export class WebmcpAbout extends MarkdownDoc {
  override doc: MarkdownDocData = webmcpDoc;
}
