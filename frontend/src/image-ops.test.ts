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
import { ToolError } from './board';
import {
  animationJob,
  combineJob,
  cropJob,
  filterJob,
  resizeJob,
  rotateFlipJob,
} from './image-ops';

const size = { width: 1000, height: 500 };

describe('image-ops', () => {
  it('crops by fractions and by centred aspect ratio', () => {
    expect(
      cropJob('image/png', size, { left: 0.1, right: 0.6, top: 0, bottom: 0.5 })
        .args,
    ).toContain('crop=500:250:100:0');
    expect(cropJob('image/jpeg', size, { aspect_ratio: '1:1' }).args).toContain(
      'crop=500:500:250:0',
    );
    expect(cropJob('image/jpeg', size, { aspect_ratio: '1:1' }).mimeType).toBe(
      'image/jpeg',
    );
    expect(() => cropJob('image/png', size, { left: 0.5, right: 0.5 })).toThrow(
      ToolError,
    );
    expect(() => cropJob('image/png', size, { left: 2 })).toThrow(
      /between 0 and 1/,
    );
  });

  it('resizes keeping the aspect ratio with even dimensions', () => {
    expect(resizeJob('image/png', size, { width: 301 }).args).toContain(
      'scale=302:150:flags=lanczos',
    );
    expect(resizeJob('image/png', size, { scale: 0.5 }).args).toContain(
      'scale=500:250:flags=lanczos',
    );
    expect(() => resizeJob('image/png', size, {})).toThrow(ToolError);
    expect(() => resizeJob('image/png', size, { scale: 10 })).toThrow(
      ToolError,
    );
  });

  it('maps rotations and flips to transpose filters', () => {
    expect(rotateFlipJob('image/png', { rotate: 90 }).args).toContain(
      'transpose=1',
    );
    expect(rotateFlipJob('image/png', { rotate: -90 }).args).toContain(
      'transpose=2',
    );
    expect(
      rotateFlipJob('image/png', { rotate: 180, flip: 'horizontal' }).args,
    ).toContain('hflip,vflip,hflip');
    expect(() => rotateFlipJob('image/png', { rotate: 45 })).toThrow(ToolError);
    expect(() => rotateFlipJob('image/png', {})).toThrow(/Nothing to do/);
  });

  it('only accepts enum filters, never raw filter strings', () => {
    expect(filterJob('image/png', { filter: 'Grayscale' }).args).toContain(
      'hue=s=0',
    );
    expect(() =>
      filterJob('image/png', { filter: 'hue=s=0;movie=/etc/passwd' }),
    ).toThrow(ToolError);
  });

  it('builds multi-input combine and animation graphs', () => {
    const c = combineJob(['image/png', 'image/jpeg', 'image/png'], {
      layout: 'grid',
    });
    expect(c.inputs).toEqual(['in0.png', 'in1.jpg', 'in2.png']);
    expect(c.args.join(' ')).toContain('xstack=inputs=3');
    expect(() => combineJob(['image/png'], {})).toThrow(ToolError);
    const a = animationJob(['image/png', 'image/png'], {
      format: 'mp4',
      seconds_per_frame: 0.5,
    });
    expect(a.output).toBe('out.mp4');
    expect(a.args).toContain('libx264');
    expect(a.size).toEqual({ width: 512, height: 512 });

    const square = animationJob(['image/png', 'image/png'], { width: 255 });
    expect(square.mimeType).toBe('image/gif');
    expect(square.size).toEqual({ width: 256, height: 256 });
    expect(square.args.join(' ')).toContain('scale=256:256');
    expect(square.args.join(' ')).toContain('pad=256:256');

    const rect = animationJob(['image/png', 'image/png'], {
      format: 'mp4',
      width: 321,
      height: 241,
    });
    expect(rect.size).toEqual({ width: 322, height: 242 });
    expect(rect.args.join(' ')).toContain('scale=322:242');
    expect(rect.args.join(' ')).toContain('pad=322:242');
  });
});
