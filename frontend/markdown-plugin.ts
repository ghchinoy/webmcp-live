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

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { renderMarkdown } from './markdown-render.js';

/**
 * `import doc from '.../file.md'` gives `{ html, toc }` rendered at build
 * time, so the app ships no markdown parser. Relative `<img>` sources are
 * rewritten into Vite asset imports (and paired with `*-dark.webp` when a
 * `*-light.webp` diagram has a dark counterpart).
 */
export function markdown(): Plugin {
  return {
    name: 'webmcp-markdown',
    load(id) {
      if (!id.endsWith('.md')) return null;
      this.addWatchFile(id);
      const dir = dirname(id);
      const doc = renderMarkdown(readFileSync(id, 'utf8'));
      const imports: string[] = [];
      const replacements: { token: string; expr: string }[] = [];
      let idx = 0;

      const htmlWithTokens = doc.html.replace(
        /<img\s+([^>]*?)src="([^"]+)"([^>]*)>/g,
        (full, before: string, src: string, after: string) => {
          if (/^(?:https?:|data:|\/)/.test(src)) return full;
          const absLight = resolve(dir, src);
          if (!existsSync(absLight)) return full;
          this.addWatchFile(absLight);
          const lightVar = `__md_img_${idx++}`;
          imports.push(`import ${lightVar} from ${JSON.stringify(absLight)};`);

          if (src.endsWith('-light.webp')) {
            const absDark = resolve(
              dir,
              src.replace(/-light\.webp$/, '-dark.webp'),
            );
            if (existsSync(absDark)) {
              this.addWatchFile(absDark);
              const darkVar = `__md_img_${idx++}`;
              imports.push(
                `import ${darkVar} from ${JSON.stringify(absDark)};`,
              );
              const lTok = `__MD_ASSET_${idx++}__`;
              const dTok = `__MD_ASSET_${idx++}__`;
              replacements.push(
                { token: lTok, expr: lightVar },
                { token: dTok, expr: darkVar },
              );
              return `<img ${before}src="${lTok}" data-light-src="${lTok}" data-dark-src="${dTok}"${after}>`;
            }
          }

          const tok = `__MD_ASSET_${idx++}__`;
          replacements.push({ token: tok, expr: lightVar });
          return `<img ${before}src="${tok}"${after}>`;
        },
      );

      let htmlExpr = JSON.stringify(htmlWithTokens);
      for (const { token, expr } of replacements) {
        htmlExpr = htmlExpr.split(token).join(`" + ${expr} + "`);
      }

      return [
        ...imports,
        `export default { html: ${htmlExpr}, toc: ${JSON.stringify(doc.toc)} };`,
      ].join('\n');
    },
  };
}
