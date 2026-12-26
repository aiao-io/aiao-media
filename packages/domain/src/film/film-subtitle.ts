/** 字幕最多几行。放不下时应拆成两个镜头，不缩小字号。 */
export const FILM_SUBTITLE_MAX_LINES = 2;

/** 断好的字幕。`fits` 为假时 `lines` 仍是全部内容，不截断。 */
export interface SubtitleLayout {
  lines: string[];
  fits: boolean;
}

/** 不能放在行首的标点。 */
const NOT_AT_START = /^[，。、．：；！？）］｝〕〉》」』】〗’”…—～·‧％‰℃°,.:;!?)\]}%]/u;
/** 不能留在行尾的开头标点和货币符号。 */
const NOT_AT_END = /[（［｛〔〈《「『【〖‘“¥￥€£([{$]$/u;
/** 直引号分不出开头和结尾，紧挨着的内容都不拆开。 */
const QUOTE_START = /^["']/u;
const QUOTE_END = /["']$/u;
/** 西文、数字和半角符号，连着写就是一个整体，如 `iPhone-17`、`1,299.50`。 */
const WESTERN_START = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}!-~]/u;
const WESTERN_END = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}!-~]$/u;

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

/** 两段之间能不能换行。 */
function canBreak(before: string, after: string, spaced: boolean): boolean {
  if (NOT_AT_START.test(after) || NOT_AT_END.test(before)) return false;
  if (spaced) return true;
  if (QUOTE_END.test(before) || QUOTE_START.test(after)) return false;
  return !(WESTERN_END.test(before) && WESTERN_START.test(after));
}

/** 拆成不能再断开的小段。除第一段外，前面有空格的，空格留在段首。 */
function units(text: string): string[] {
  const result: string[] = [];
  let space = '';
  for (const { segment } of segmenter.segment(text)) {
    if (segment === ' ') {
      space = segment;
      continue;
    }
    const last = result.length - 1;
    if (last < 0 || canBreak(result[last], segment, space !== '')) result.push(space + segment);
    else result[last] += space + segment;
    space = '';
  }
  return result;
}

/** 停顿的标点，在它后面换行读起来最顺。 */
const PAUSE_END = /[，。、；：！？…,.;:!?]$/u;
/** 在停顿处换行时，两行长短可以多差多少，占一行最大宽度的比例。 */
const PAUSE_BONUS = 0.3;

/** 已经确定要分两行：选一处让两行长短相近，附近有停顿就在停顿处换。 */
function balance(parts: readonly string[], maxWidth: number, measure: (text: string) => number): string[] {
  let best: string[] = [];
  let least = Infinity;
  for (let at = 1; at < parts.length; at++) {
    const lines = [parts.slice(0, at).join(''), parts.slice(at).join('').trimStart()];
    const [first, second] = lines.map(measure);
    if (Math.max(first, second) > maxWidth) continue;
    const cost = Math.abs(first - second) - (PAUSE_END.test(lines[0]) ? maxWidth * PAUSE_BONUS : 0);
    if (cost < least) [best, least] = [lines, cost];
  }
  return best;
}

/**
 * 给一句文案断行，预览和导出共用。
 *
 * 标点不放行首，词语、英文单词和数字不拆开。换行和连续空白当作一个空格。分成两行时尽量长短相近。
 *
 * @param text - 镜头文案
 * @param maxWidth - 一行的最大宽度
 * @param measure - 量一段文字的宽度，单位与 `maxWidth` 相同
 */
export function layoutSubtitle(text: string, maxWidth: number, measure: (text: string) => number): SubtitleLayout {
  const parts = units(text.trim().replace(/\s+/gu, ' '));
  const lines: string[] = [];
  let line = '';
  for (const unit of parts) {
    if (line && measure(line + unit) > maxWidth) {
      lines.push(line);
      line = '';
    }
    line += line ? unit : unit.trimStart();
  }
  if (line) lines.push(line);
  const fits = lines.length <= FILM_SUBTITLE_MAX_LINES && lines.every(item => measure(item) <= maxWidth);
  return { lines: fits && lines.length === 2 ? balance(parts, maxWidth, measure) : lines, fits };
}
