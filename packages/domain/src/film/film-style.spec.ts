import { describe, expect, it } from 'vitest';
import { filmFrameSize } from './film-size.ts';
import { FILM_STYLES, filmSubtitleBox } from './film-style.ts';
import { FILM_SUBTITLE_MAX_LINES } from './film-subtitle.ts';

describe('内置样式', () => {
  it('有三套，字幕外观各不相同', () => {
    expect(Object.keys(FILM_STYLES)).toEqual(['gentle', 'plain', 'bold']);
    expect(new Set(Object.values(FILM_STYLES).map(style => JSON.stringify(style.subtitle))).size).toBe(3);
  });

  it.each(['16:9', '9:16', '1:1'] as const)('%s 下两行字幕都在画面里，字号不小于画面短边的 4.5%%', frame => {
    const size = filmFrameSize(frame);
    for (const style of Object.values(FILM_STYLES)) {
      const box = filmSubtitleBox(style, frame);
      expect(box.maxWidth + box.padding * 2).toBeLessThanOrEqual(size.width * 0.94);
      expect(box.fontSize).toBeGreaterThanOrEqual(Math.min(size.width, size.height) * 0.045);
      const top = box.bottom - FILM_SUBTITLE_MAX_LINES * box.lineHeight - box.padding;
      expect(top).toBeGreaterThan(size.height / 2);
      expect(box.bottom + box.padding).toBeLessThan(size.height * 0.96);
    }
  });
});
