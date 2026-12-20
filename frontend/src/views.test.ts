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

import axe from 'axe-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderMarkdown, slug } from '../markdown-render';
import './about-view';
import type { WebmcpAbout } from './about-view';
import './app';
import { renderProseWithBdi, type WebmcpLab } from './app';
import type { Asset } from './board';
import './board-thumbs';
import type { BoardThumbs } from './board-thumbs';
import { FakeModelContext } from './test-utils';

const fake = (i: number): Asset => ({
  id: `a${i}`,
  name: `asset ${i}`,
  mimeType: 'image/png',
  blob: new Blob(),
  width: 64,
  height: 64,
  createdAt: i,
  source: 'upload',
  parents: [],
});

afterEach(() => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute('data-theme');
});

describe('board-thumbs', () => {
  async function mount(n: number, selected: string) {
    const el = document.createElement('board-thumbs') as BoardThumbs;
    el.style.width = '400px';
    el.assets = Array.from({ length: n }, (_, i) => fake(i));
    el.selectedId = selected;
    const picks: string[] = [];
    el.addEventListener('select', (e) => {
      const id = (e as CustomEvent<{ id: string }>).detail.id;
      picks.push(id);
      el.selectedId = id;
    });
    document.body.append(el);
    await el.updateComplete;
    return { el, picks };
  }

  it('scrolls a long board, keeps the selection in view and fades the edges', async () => {
    const { el } = await mount(40, 'a39');
    const viewport = el.shadowRoot!.querySelector<HTMLElement>('.viewport')!;
    expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
    const sel = el.shadowRoot!.querySelector<HTMLElement>(
      '[aria-selected="true"]',
    )!;
    const inView = () =>
      sel.getBoundingClientRect().right <=
      viewport.getBoundingClientRect().right + 1;
    for (let i = 0; i < 40 && !inView(); i++)
      await new Promise((r) => setTimeout(r, 100)); // smooth scroll
    expect(inView()).toBe(true);
    expect(window.scrollX).toBe(0); // only the strip scrolls, never the page
    await new Promise((r) => requestAnimationFrame(r));
    expect(viewport.getAttribute('style')).toBeNull();
    const cs = getComputedStyle(viewport);
    expect(cs.getPropertyValue('--fade-start').trim()).not.toBe('0px');
    expect(cs.getPropertyValue('--fade-end').trim()).toBe('0px');
  });

  it('has one tab stop and moves with arrow keys, Home and End', async () => {
    const { el, picks } = await mount(5, 'a2');
    const options = [
      ...el.shadowRoot!.querySelectorAll<HTMLElement>('[role="option"]'),
    ];
    expect(options.filter((o) => o.tabIndex === 0)).toHaveLength(1);
    const key = async (k: string) => {
      el.shadowRoot!.querySelector('[role="listbox"]')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true }),
      );
      await el.updateComplete;
    };
    await key('ArrowRight');
    await key('End');
    await key('ArrowRight');
    await key('Home');
    await key('ArrowLeft');
    expect(picks).toEqual(['a3', 'a4', 'a4', 'a0', 'a0']);
    await new Promise((r) => setTimeout(r, 0));
    expect(el.shadowRoot!.activeElement?.getAttribute('data-id')).toBe('a0');
  });
});

describe('board-thumbs delete', () => {
  it('Delete on a focused thumbnail fires delete; the × does too without selecting', async () => {
    const el = document.createElement('board-thumbs') as BoardThumbs;
    el.assets = [0, 1, 2].map(fake);
    el.selectedId = 'a1';
    const deleted: string[] = [];
    const selected: string[] = [];
    el.addEventListener('delete', (e) =>
      deleted.push((e as CustomEvent<{ id: string }>).detail.id),
    );
    el.addEventListener('select', (e) =>
      selected.push((e as CustomEvent<{ id: string }>).detail.id),
    );
    document.body.append(el);
    await el.updateComplete;
    const opt = el.shadowRoot!.querySelector<HTMLElement>('[data-id="a1"]')!;
    expect(opt.getAttribute('aria-keyshortcuts')).toBe('Delete');
    opt.focus();
    opt.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Delete',
        bubbles: true,
        composed: true,
      }),
    );
    el.shadowRoot!.querySelector<HTMLElement>('[data-id="a2"] .del')!.click();
    expect(deleted).toEqual(['a1', 'a2']);
    expect(selected).toEqual([]);
  });
});

describe('about view', () => {
  it('renders the explainer with a table of contents and copy buttons', async () => {
    const el = document.createElement('webmcp-about') as WebmcpAbout;
    document.body.append(el);
    await el.updateComplete;
    const root = el.shadowRoot!;
    expect(root.querySelector('h1')?.textContent).toBe('WebMCP in 12 minutes');
    const toc = [...root.querySelectorAll('nav a')].map((a) =>
      a.getAttribute('href'),
    );
    expect(toc).toContain('#4-this-app-the-webmcp-path-vs-the-in-app-registry');
    for (const href of toc)
      expect(
        root.querySelector(`#${CSS.escape(href!.slice(1))}`),
      ).not.toBeNull();
    expect(root.querySelectorAll('.code .copy').length).toBeGreaterThanOrEqual(
      3,
    );
    expect(root.querySelectorAll('.table table').length).toBeGreaterThan(3);
    const diagrams = root.querySelectorAll<HTMLImageElement>(
      'article img[data-light-src][data-dark-src]',
    );
    expect(diagrams.length).toBe(2);
    document.documentElement.dataset.theme = 'dark';
    await new Promise((r) => setTimeout(r, 0));
    expect(diagrams[0]!.getAttribute('src')).toBe(diagrams[0]!.dataset.darkSrc);
    document.documentElement.dataset.theme = 'light';
    await new Promise((r) => setTimeout(r, 0));
    expect(diagrams[0]!.getAttribute('src')).toBe(
      diagrams[0]!.dataset.lightSrc,
    );
  });
});

describe('markdown plugin', () => {
  it('adds heading ids, a toc and safe external links', () => {
    const { html, toc } = renderMarkdown(
      '# T\n\n## 1. Why `it` exists\n\n### Sub\n\n[spec](https://x.test) [in](#t)',
    );
    expect(slug('4. This app: the WebMCP path vs. the in-app registry')).toBe(
      '4-this-app-the-webmcp-path-vs-the-in-app-registry',
    );
    expect(toc).toEqual([
      { id: '1-why-it-exists', text: '1. Why it exists', depth: 2 },
      { id: 'sub', text: 'Sub', depth: 3 },
    ]);
    expect(html).toContain(
      '<h2 id="1-why-it-exists">1. Why <code>it</code> exists</h2>',
    );
    expect(html).toContain('target="_blank" rel="noopener"');
    expect(html).toContain('<a href="#t">in</a>');
  });
});

describe('Luminous 0.15–0.19 patterns in webmcp-lab', () => {
  it('isolates technical LTR tokens with <bdi dir="ltr"> in mixed prose', () => {
    const plain = renderProseWithBdi('Hello world');
    expect(plain).toBe('Hello world');
    const host = document.createElement('div');
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el, host);
    el.live.transcript.push({
      role: 'model',
      text: 'הפעלתי את generate_image דרך document.modelContext ליצירת img_1',
      finished: true,
    });
    el.requestUpdate();
    return el.updateComplete.then(() => {
      const bubble = el.shadowRoot!.querySelector('.transcript p.model')!;
      expect(bubble.getAttribute('dir')).toBe('auto');
      const bdis = [...bubble.querySelectorAll('bdi')].map(
        (b) => b.textContent,
      );
      expect(bdis).toEqual([
        'generate_image',
        'document.modelContext',
        'img_1',
      ]);
    });
  });

  it('renders ambient stage backdrop, segmented disclosures, and passes axe WCAG 2 A/AA in light and dark', async () => {
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el);
    await el.updateComplete;
    await el.board.add({
      mimeType: 'image/png',
      blob: new Blob(['png'], { type: 'image/png' }),
      width: 512,
      height: 512,
      source: 'generate_image',
      parents: [],
      name: 'lighthouse.png',
      prompt: 'lighthouse at dusk with generate_image',
      model: 'gemini-3.1-flash-lite-image',
      quality: 'fast',
    });
    el.live.addLog({
      kind: 'call',
      name: 'generate_image',
      caller: 'external',
      text: '{"prompt":"lighthouse"}',
    });
    await el.updateComplete;

    const root = el.shadowRoot!;
    expect(root.querySelector('.stage-ambient')).not.toBeNull();
    expect(root.querySelector('.stage-glow')).not.toBeNull();
    expect(
      root.querySelectorAll('.segmented-list > details > summary .chevron')
        .length,
    ).toBe(4);

    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.dataset.theme = theme;
      await new Promise((r) => requestAnimationFrame(r));
      const res = await axe.run(document.body, {
        runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
      });
      expect(res.violations, `${theme} studio violations`).toEqual([]);
    }
  });

  it('shows and dismisses the upload-prompt modal when upload_image completes or is duplicated', async () => {
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el);
    await new Promise((r) => setTimeout(r, 30));
    await el.updateComplete;
    const root = el.shadowRoot!;

    // Simulate two concurrent upload_image calls (as Gemini Live sometimes sends).
    const call1 = el.host.call(
      'upload_image',
      { prompt: 'Please select an image to upload from your device.' },
      new AbortController().signal,
      'live',
    );
    const call2 = el.host.call(
      'upload_image',
      { prompt: 'Please select an image to upload from your device.' },
      new AbortController().signal,
      'live',
    );
    await el.updateComplete;
    const dlg = root.querySelector<HTMLDialogElement>('dialog.upload-prompt');
    expect(dlg).not.toBeNull();
    expect(dlg!.open).toBe(true);
    expect(dlg!.matches(':modal')).toBe(true);

    // Create a valid 16x16 PNG file and drop it onto the stage.
    const c = new OffscreenCanvas(16, 16);
    c.getContext('2d')!.fillRect(0, 0, 16, 16);
    const blob = await c.convertToBlob({ type: 'image/png' });
    const file = new File([blob], 'photo.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    root
      .querySelector('.stage')!
      .dispatchEvent(
        new DragEvent('drop', { dataTransfer: dt, bubbles: true }),
      );

    const [r1, r2] = await Promise.all([call1, call2]);
    await el.updateComplete;
    expect(r1.error).toBeUndefined();
    expect(r2.error).toBeUndefined();
    expect(r1.asset_id).toBe(r2.asset_id);
    expect(el.board.list()).toHaveLength(1);
    expect(root.querySelector('.upload-prompt')).toBeNull();
  });

  it('unregisters tools when webmcp-lab is disconnected from the DOM', async () => {
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el);
    await vi.waitFor(async () => {
      expect((await el.host.list()).length).toBeGreaterThan(0);
    });

    el.remove();
    expect(await el.host.list()).toEqual([]);
  });

  it('defaults voice to Callirrhoe and lets Experiment settings change the voice', async () => {
    localStorage.removeItem('webmcp-live.settings');
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el);
    await el.updateComplete;

    const select = el.shadowRoot!.querySelector<HTMLSelectElement>(
      'select[aria-label="Voice"]',
    );
    expect(select).not.toBeNull();
    expect(select!.options[0].textContent).toContain('Callirrhoe');
    expect(el.live.options.voice).toBe('');

    select!.value = 'Sulafat';
    select!.dispatchEvent(new Event('change'));
    await el.updateComplete;
    expect(el.live.options.voice).toBe('Sulafat');
    expect(
      JSON.parse(localStorage.getItem('webmcp-live.settings')!),
    ).toMatchObject({
      voice: 'Sulafat',
      voiceExplicit: true,
    });
    el.remove();
    localStorage.removeItem('webmcp-live.settings');
  });

  it('displays window.toolManager surface, Tool.execute() mode, and live external toolactivated/toolcancel events', async () => {
    const tm = new FakeModelContext('toolManager');
    const win = window as unknown as { toolManager?: unknown };
    const prev = win.toolManager;
    win.toolManager = tm;
    try {
      const el = document.createElement('webmcp-lab') as WebmcpLab;
      document.body.append(el);
      await vi.waitFor(async () => {
        expect((await el.host.list()).length).toBeGreaterThan(0);
      });
      await el.updateComplete;

      const root = el.shadowRoot!;
      const badge = root.querySelector('.badge');
      expect(badge?.textContent?.trim()).toBe('WebMCP: window.toolManager');

      const diagText = [...root.querySelectorAll('.diag dd')].map((dd) =>
        dd.textContent?.trim(),
      );
      expect(diagText).toContain('window.toolManager (using webmcp)');
      expect(diagText).toContain('Tool.execute()');

      // Simulate an external agent activating and cancelling a tool.
      tm.dispatchEvent(
        Object.assign(new Event('toolactivated'), { toolName: 'filter_image' }),
      );
      await el.updateComplete;
      expect(root.querySelector('.busy')?.textContent).toContain(
        'filter_image',
      );
      const logAfterActivate = [...root.querySelectorAll('.log li')].map((li) =>
        li.textContent?.trim(),
      );
      expect(
        logAfterActivate.some(
          (t) =>
            t?.includes('filter_image') &&
            t?.includes('other agent') &&
            t?.includes('activated'),
        ),
      ).toBe(true);

      tm.dispatchEvent(
        Object.assign(new Event('toolcancel'), { toolName: 'filter_image' }),
      );
      await el.updateComplete;
      expect(root.querySelector('.busy')).toBeNull();
      const logAfterCancel = [...root.querySelectorAll('.log li')].map((li) =>
        li.textContent?.trim(),
      );
      expect(
        logAfterCancel.some(
          (t) =>
            t?.includes('filter_image') &&
            t?.includes('other agent') &&
            t?.includes('cancelled'),
        ),
      ).toBe(true);

      el.remove();
    } finally {
      if (prev === undefined) delete win.toolManager;
      else win.toolManager = prev;
    }
  });
});
