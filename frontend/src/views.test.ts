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
    const sel = el.shadowRoot!.querySelector<HTMLElement>('li[data-selected]')!;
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

  it('uses roving tabindex and moves with arrow keys, Home and End', async () => {
    const { el, picks } = await mount(5, 'a2');
    const list = el.shadowRoot!.querySelector<HTMLUListElement>(
      'ul[aria-label="Board assets"]',
    )!;
    expect(list.hasAttribute('role')).toBe(false);
    const thumbs = [
      ...el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.thumb'),
    ];
    expect(thumbs.filter((t) => t.tabIndex === 0)).toHaveLength(1);
    expect(el.shadowRoot!.querySelectorAll('li[data-selected]')).toHaveLength(
      1,
    );
    const key = async (k: string) => {
      list.dispatchEvent(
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
    const active = el.shadowRoot!.activeElement as HTMLElement | null;
    expect(active?.classList.contains('thumb')).toBe(true);
    expect(active?.closest<HTMLElement>('[data-id]')?.dataset.id).toBe('a0');
  });
});

describe('board-thumbs delete', () => {
  it('Delete on a focused thumbnail fires delete; the × button is accessible, >=24px, and fires delete without selecting', async () => {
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
    const thumb = el.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-id="a1"] .thumb',
    )!;
    expect(thumb.tagName).toBe('BUTTON');
    expect(thumb.type).toBe('button');
    expect(thumb.getAttribute('aria-pressed')).toBe('true');
    expect(thumb.getAttribute('aria-keyshortcuts')).toBe('Delete');
    thumb.focus();
    thumb.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Delete',
        bubbles: true,
        composed: true,
      }),
    );

    const selectedDel = el.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-id="a1"] .del',
    )!;
    expect(selectedDel.tabIndex).toBe(0);

    const del = el.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-id="a2"] .del',
    )!;
    expect(del.tagName).toBe('BUTTON');
    expect(del.type).toBe('button');
    expect(del.hasAttribute('aria-hidden')).toBe(false);
    expect(del.getAttribute('aria-label')).toBe('Delete asset 2');
    expect(del.tabIndex).toBe(-1);
    const rect = del.getBoundingClientRect();
    expect(rect.width).toBeGreaterThanOrEqual(24);
    expect(rect.height).toBeGreaterThanOrEqual(24);

    del.click();
    expect(deleted).toEqual(['a1', 'a2']);
    expect(selected).toEqual([]);
  });

  it('refocuses the next thumbnail on keyboard delete and handles deleting the last asset', async () => {
    const el = document.createElement('board-thumbs') as BoardThumbs;
    el.assets = [0, 1].map(fake);
    el.selectedId = 'a0';
    el.addEventListener('delete', (e) => {
      const id = (e as CustomEvent<{ id: string }>).detail.id;
      el.assets = el.assets.filter((a) => a.id !== id);
      el.selectedId = el.assets[0]?.id ?? null;
    });
    document.body.append(el);
    await el.updateComplete;

    // Keyboard activation of .del (detail === 0) refocuses the next .thumb.
    const del0 = el.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-id="a0"] .del',
    )!;
    del0.focus();
    del0.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await new Promise((r) => setTimeout(r, 80));
    await el.updateComplete;
    const active = el.shadowRoot!.activeElement as HTMLElement | null;
    expect(active?.classList.contains('thumb')).toBe(true);
    expect(active?.closest<HTMLElement>('[data-id]')?.dataset.id).toBe('a1');

    // Deleting the last remaining asset skips missing focus target without throwing.
    const del1 = el.shadowRoot!.querySelector<HTMLButtonElement>(
      '[data-id="a1"] .del',
    )!;
    del1.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    await new Promise((r) => setTimeout(r, 80));
    await el.updateComplete;
    expect(el.shadowRoot!.querySelectorAll('li')).toHaveLength(0);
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
    // All external repo/findings links must resolve cleanly in the SPA (no broken ../ links).
    expect(root.querySelectorAll('article a[href^="../"]').length).toBe(0);
    const findingsLink = root.querySelector<HTMLAnchorElement>(
      'article a[href="https://github.com/ghchinoy/webmcp-live/blob/main/FINDINGS.md"]',
    );
    expect(findingsLink).not.toBeNull();
    expect(findingsLink?.getAttribute('target')).toBe('_blank');
    expect(findingsLink?.querySelector('code')?.textContent).toBe(
      'FINDINGS.md',
    );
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
      '# T\n\n## 1. Why `it` exists\n\n### Sub\n\n[`FINDINGS.md`](https://x.test) [in](#t)',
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
    expect(html).toContain(
      '<a href="https://x.test" target="_blank" rel="noopener"><code>FINDINGS.md</code></a>',
    );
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
    await vi.waitFor(() =>
      expect(el.host.isRegistered('upload_image')).toBe(true),
    );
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
    await vi.waitFor(() =>
      expect(root.querySelector('dialog.upload-prompt')).not.toBeNull(),
    );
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

  it('includes visible MP4/anim text in thumbnail accessible names (WCAG 2.5.3)', async () => {
    const el = document.createElement('board-thumbs') as BoardThumbs;
    el.assets = [
      { ...fake(0), name: 'clip', mimeType: 'video/mp4' },
      { ...fake(1), name: 'loop', mimeType: 'image/gif' },
      fake(2),
    ];
    el.selectedId = 'a0';
    document.body.append(el);
    await el.updateComplete;
    const labels = [
      ...el.shadowRoot!.querySelectorAll<HTMLButtonElement>('.thumb'),
    ].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual(['clip (MP4 anim)', 'loop (anim)', 'asset 2']);
  });

  it('enforces landmarks, keyboard-scrollable panes, aria-describedby notes, and revokes deleted Blob URLs', async () => {
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el);
    await el.updateComplete;
    const root = el.shadowRoot!;

    // Skip link, single main landmark, keyboard-focusable output regions, aria-describedby on settings.
    expect(
      root.querySelector('a.skip-link[href="#main-content"]'),
    ).not.toBeNull();
    expect(root.querySelector('main#main-content')).not.toBeNull();
    expect(root.querySelector('.transcript')?.getAttribute('tabindex')).toBe(
      '0',
    );
    expect(root.querySelector('.log')?.getAttribute('tabindex')).toBe('0');
    expect(
      root
        .querySelector('input[aria-describedby="google-search-note"]')
        ?.getAttribute('aria-describedby'),
    ).toBe('google-search-note');
    expect(
      root
        .querySelector('input[aria-describedby="image-search-note"]')
        ?.getAttribute('aria-describedby'),
    ).toBe('image-search-note');

    // Add and delete an asset, then dismiss undo: Blob object URL must be revoked.
    await el.board.open();
    const asset = await el.board.add({
      mimeType: 'image/png',
      blob: new Blob(['x'], { type: 'image/png' }),
      width: 16,
      height: 16,
      source: 'upload',
      parents: [],
    });
    await el.updateComplete;
    await el.board.delete(asset.id);
    await el.updateComplete;
    root.querySelector<HTMLButtonElement>('.toast-close')?.click();
    await el.updateComplete;
    expect(revokeSpy).toHaveBeenCalled();

    // Navigating to /about keeps <webmcp-about> inside <main>, sets document.title, and keeps 1 <h1>.
    root
      .querySelector<HTMLAnchorElement>('header nav a[href="/about"]')
      ?.click();
    await el.updateComplete;
    expect(document.title).toContain('What is WebMCP?');
    expect(root.querySelector('main webmcp-about')).not.toBeNull();
    expect(root.querySelectorAll('h1')).toHaveLength(0);

    const about = root.querySelector<WebmcpAbout>('webmcp-about')!;
    await about.updateComplete;
    const regions = [
      ...about.shadowRoot!.querySelectorAll<HTMLElement>(
        '.table[role="region"]',
      ),
    ].map((r) => r.getAttribute('aria-label'));
    expect(new Set(regions).size).toBe(regions.length);
    const emptyHeaders = [...about.shadowRoot!.querySelectorAll('th')].filter(
      (th) => !th.textContent?.trim(),
    );
    expect(emptyHeaders).toHaveLength(0);

    // Run axe-core on /about shadow content as well.
    const aboutRes = await axe.run(about.shadowRoot as unknown as Element);
    expect(aboutRes.violations).toEqual([]);

    revokeSpy.mockRestore();
    el.remove();
  });

  it('supports zero-key sample image, floating stage toolbar via WebMCP, grounding pills, sample tool args, and schema inspector', async () => {
    const el = document.createElement('webmcp-lab') as WebmcpLab;
    document.body.append(el);
    await vi.waitFor(() =>
      expect(el.host.isRegistered('crop_image')).toBe(true),
    );
    await el.board.clear();
    await el.updateComplete;
    const root = el.shadowRoot!;

    // 1. Sample image CTA works locally with zero API key and reveals the floating stage toolbar.
    const sampleBtn = root.querySelector<HTMLButtonElement>(
      'button.empty-sample',
    );
    expect(sampleBtn).not.toBeNull();
    sampleBtn!.click();
    await vi.waitFor(() => expect(el.board.list()).toHaveLength(1));
    await el.updateComplete;
    expect(el.board.list()[0].name).toBe('harbor-dusk.png');
    expect(el.board.list()[0].width).toBe(960);
    expect(el.board.list()[0].height).toBe(720);

    // 2. Floating toolbar buttons execute WebMCP tools on OffscreenCanvas.
    const toolbar = root.querySelector<HTMLElement>(
      '.stage-toolbar[role="toolbar"]',
    );
    expect(toolbar).not.toBeNull();
    const cropBtn = [...toolbar!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Crop 1:1'),
    )!;
    cropBtn.click();
    await vi.waitFor(() => expect(el.board.list()).toHaveLength(2));
    expect(el.board.list()[1]).toMatchObject({
      source: 'crop_image',
      width: 720,
      height: 720,
    });
    expect(el.ffmpeg.firstLoadMs).toBeNull();

    // 3. Inline Add text bar works through add_text.
    const textToggle = [...toolbar!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Add text'),
    )!;
    textToggle.click();
    await el.updateComplete;
    const textInput = root.querySelector<HTMLInputElement>(
      '.quick-text-bar input',
    )!;
    textInput.value = 'Harbor Nights';
    textInput.dispatchEvent(new Event('input'));
    await el.updateComplete;
    root
      .querySelector<HTMLFormElement>('.quick-text-bar')!
      .dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(el.board.list()).toHaveLength(3));
    expect(el.board.list()[2].source).toBe('add_text');

    // 4. Grounding badge + sanitized HTTP(S) source pills render in stage caption.
    await el.board.add({
      mimeType: 'image/png',
      blob: el.board.list()[0].blob,
      width: 960,
      height: 720,
      source: 'generate_image',
      parents: [],
      prompt: 'Sagrada Familia at sunset',
      model: 'gemini-nano-banana-2.1',
      quality: 'fast',
      grounded: true,
      grounding: {
        web_queries: ['Sagrada Familia Barcelona'],
        sources: [
          { title: 'Official Basilica', uri: 'https://sagradafamilia.org' },
          { title: 'Blocked XSS', uri: 'javascript:alert(1)' },
        ],
      },
    });
    await el.updateComplete;
    expect(root.querySelector('.badge-ground')?.textContent).toContain(
      'Search-grounded',
    );
    const pills = [...root.querySelectorAll<HTMLAnchorElement>('.source-pill')];
    expect(pills).toHaveLength(1);
    expect(pills[0].href).toBe('https://sagradafamilia.org/');
    expect(pills[0].textContent).toBe('Official Basilica');

    // 5. Run a tool by hand updates sample JSON args on tool change, and schema inspector lists all 17 tools.
    const manualSelect = root.querySelector<HTMLSelectElement>(
      'select[aria-label="Tool"]',
    )!;
    const manualArea = root.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Arguments (JSON)"]',
    )!;
    manualSelect.value = 'rotate_flip_image';
    manualSelect.dispatchEvent(new Event('change'));
    await el.updateComplete;
    expect(manualArea.value).toContain('"rotate"');
    expect(
      root.querySelectorAll('.schema-inspector .schema-item'),
    ).toHaveLength(17);

    // 6. Live voice transcript grounding renders clickable sanitized HTTP(S) pills.
    el.live.transcript.push({
      role: 'model',
      text: 'The Sagrada Familia towers reach 172.5 meters.',
      finished: true,
      grounding: {
        web_queries: ['Sagrada Familia height'],
        sources: [
          { title: 'Basilica Info', uri: 'https://sagradafamilia.org/en/' },
          { title: 'Bad Link', uri: 'javascript:alert(1)' },
        ],
      },
    });
    el.requestUpdate();
    await el.updateComplete;
    const voicePills = [
      ...root.querySelectorAll<HTMLAnchorElement>(
        '.transcript-sources .source-pill',
      ),
    ];
    expect(voicePills).toHaveLength(1);
    expect(voicePills[0].href).toBe('https://sagradafamilia.org/en/');

    // 7. Axe WCAG 2.1 A/AA check with floating toolbar + grounded source pills in light & dark themes.
    for (const theme of ['light', 'dark'] as const) {
      document.documentElement.dataset.theme = theme;
      await new Promise((r) => requestAnimationFrame(r));
      const res = await axe.run(document.body, {
        runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
      });
      expect(res.violations, `${theme} toolbar + grounding violations`).toEqual(
        [],
      );
    }

    await el.board.clear();
    el.remove();
  });
});
