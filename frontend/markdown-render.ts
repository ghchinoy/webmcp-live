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

import { Marked, type Tokens } from 'marked';

export interface TocEntry {
  id: string;
  text: string;
  depth: number;
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/** Renders our own markdown to HTML with heading ids, plus a table of contents. */
export function renderMarkdown(source: string): {
  html: string;
  toc: TocEntry[];
} {
  const toc: TocEntry[] = [];
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading(
        this: { parser: { parseInline(t: Tokens.Generic[]): string } },
        { tokens, depth, text }: Tokens.Heading,
      ) {
        const id = slug(text);
        if (depth === 2 || depth === 3)
          toc.push({ id, text: text.replace(/[`*]/g, ''), depth });
        return `<h${depth} id="${id}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      link(
        this: { parser: { parseInline(t: Tokens.Generic[]): string } },
        { href, tokens }: Tokens.Link,
      ) {
        const ext = /^https?:/.test(href);
        const label = this.parser.parseInline(tokens);
        return `<a href="${href}"${ext ? ' target="_blank" rel="noopener"' : ''}>${label}</a>`;
      },
    },
  });
  const html = marked.parse(source, { async: false });
  return { html, toc };
}
