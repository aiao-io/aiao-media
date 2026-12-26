import { describe, expect, it } from 'vitest';
import { layoutSubtitle } from './film-subtitle.ts';

/** 中文算两格，其他算一格。 */
const measure = (text: string) =>
  Array.from(text).reduce((width, character) => width + (character.codePointAt(0)! >= 0x2000 ? 2 : 1), 0);
const layout = (text: string, width: number) => layoutSubtitle(text, width, measure);

describe('字幕断行', () => {
  it('放得下时只有一行，没有文案时没有字幕', () => {
    expect(layout('春天来了', 8)).toEqual({ lines: ['春天来了'], fits: true });
    expect(layout(' \n ', 8)).toEqual({ lines: [], fits: true });
  });

  it('换行和连续空格都当作一个空格', () => {
    expect(layout('  Hello \n  world ', 20)).toEqual({ lines: ['Hello world'], fits: true });
  });

  it('标点不放在行首，开头的引号和括号不留在行尾', () => {
    expect(layout('我们看见大海，出发', 12).lines).toEqual(['我们看见', '大海，出发']);
    for (const width of [10, 12, 14, 16]) {
      const { lines } = layout('他说：“出发吧！”（现在）', width);
      expect(lines.slice(1).every(line => !/^[：！”）]/u.test(line))).toBe(true);
      expect(lines.every(line => !/[“（]$/u.test(line))).toBe(true);
    }
  });

  it('英文单词、数字和型号不拆开', () => {
    expect(layout('价格是 1,299.50 元', 12).lines).toEqual(['价格是', '1,299.50 元']);
    expect(layout('用 iPhone-17 拍摄', 10).lines).toEqual(['用', 'iPhone-17', '拍摄']);
    expect(layout("Don't stop now", 9).lines).toEqual(["Don't", 'stop now']);
  });

  it('直引号紧挨着引用的内容，不单独落在行首或行尾', () => {
    for (let width = 4; width <= 16; width++)
      expect(layout('他说"走吧"了', width).lines.some(line => /^"|"$/u.test(line))).toBe(false);
  });

  it('分成两行时长短相近，不把最后一两个字单独落下', () => {
    expect(layout('旅行带上它就足够了', 16).lines).toEqual(['旅行带上', '它就足够了']);
    expect(layout('Fresh coffee every morning', 24).lines).toEqual(['Fresh coffee', 'every morning']);
  });

  it('附近有逗号、句号时优先在那里换行，相差太多就不迁就', () => {
    expect(layout('拍照又快又稳，旅行带上它就足够了', 30).lines).toEqual(['拍照又快又稳，', '旅行带上它就足够了']);
    expect(layout('看，春天的风吹过了山谷和田野', 26).lines[0]).not.toBe('看，');
  });

  it('两行放不下，或一个单词比一行还宽时，说明放不下，不缩小也不截断', () => {
    const long = layout('这一句文案实在是太长了两行根本放不下', 12);
    expect(long.fits).toBe(false);
    expect(long.lines.join('')).toBe('这一句文案实在是太长了两行根本放不下');
    expect(layout('Supercalifragilistic', 12)).toEqual({ lines: ['Supercalifragilistic'], fits: false });
  });

  const texts = [
    '清晨六点，城市还没有醒来，第一班地铁已经出发了。',
    '我们用 AiaoRX 做了一个 local-first 的应用，速度快了 3.5 倍！',
    '“真的吗？”她问，“现在就走……”——没有人回答。',
    'The quick brown fox jumps over the lazy dog, again and again.',
    '2026年12月26日，气温 -5℃～3℃，降雪概率 80%。',
    '周末去哪里👨‍👩‍👧‍👦？海边🏖️、山上⛰️，还是在家(躺平)？',
    '他说:"出发!"然后就走了,没有回头.'
  ];
  const forbidden = /^[，。！？；：、”’）》」』】…—～·%℃,.!?;:)\]}]/u;
  const words = (text: string) => text.match(/[A-Za-z0-9]+(?:[-.,'][A-Za-z0-9]+)*/g) ?? [];

  it.each(texts)('任何宽度下都不违反规则：%s', text => {
    for (let width = 4; width <= 60; width++) {
      const { lines, fits } = layout(text, width);
      expect(lines.join('').replaceAll(' ', '')).toBe(text.replaceAll(' ', ''));
      expect(lines.some(line => forbidden.test(line))).toBe(false);
      expect(lines.flatMap(words)).toEqual(words(text));
      expect(fits).toBe(lines.length <= 2 && lines.every(line => measure(line) <= width));
      expect(lines.every(line => line === line.trim() && line !== '')).toBe(true);
    }
  });
});
