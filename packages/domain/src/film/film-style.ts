import type { FilmFrame, FilmStyle } from './film-project.ts';
import { filmFrameSize } from './film-size.ts';

/** 图片运动：不动、缓慢缩放、横向平移。 */
export type FilmMotion = 'none' | 'zoom' | 'pan';
/** 字幕外观：描边文字，或文字下面垫一块深色底。 */
export interface FilmSubtitleLook {
  background: 'outline' | 'band';
  color: string;
  /** 字号占画面短边的比例。 */
  scale: number;
}
/** 一套内置样式。 */
export interface FilmStyleRule {
  label: string;
  description: string;
  motion: FilmMotion;
  /** 叠化占几帧，以镜头边界为中点。0 是硬切。 */
  fadeFrames: number;
  subtitle: FilmSubtitleLook;
}

/** 三套内置样式，按界面上的顺序。 */
export const FILM_STYLES: Readonly<Record<FilmStyle, FilmStyleRule>> = {
  gentle: {
    label: '舒缓',
    description: '图片缓慢缩放，镜头之间叠化，白色字幕',
    motion: 'zoom',
    fadeFrames: 12,
    subtitle: { background: 'outline', color: '#ffffff', scale: 0.052 }
  },
  plain: {
    label: '简洁',
    description: '图片不动，直接切换，字幕带深色底',
    motion: 'none',
    fadeFrames: 0,
    subtitle: { background: 'band', color: '#ffffff', scale: 0.048 }
  },
  bold: {
    label: '醒目',
    description: '图片横向移动，直接切换，黄色大字幕',
    motion: 'pan',
    fadeFrames: 0,
    subtitle: { background: 'outline', color: '#ffe14d', scale: 0.064 }
  }
};

/** 字幕的位置和大小，单位是输出画面的像素。 */
export interface FilmSubtitleBox {
  fontSize: number;
  lineHeight: number;
  /** 一行文字最宽多少。 */
  maxWidth: number;
  /** 文字四周留多少，描边和底色都不超出这一圈。 */
  padding: number;
  /** 最后一行的下沿。 */
  bottom: number;
}

/** 竖屏的下沿留得更多，避开短视频应用自己的按钮和说明。 */
const BOTTOM_MARGIN: Readonly<Record<FilmFrame, number>> = { '16:9': 0.08, '9:16': 0.16, '1:1': 0.08 };

/** 算出一套样式在某个画幅下的字幕位置，预览和导出共用。 */
export function filmSubtitleBox(style: FilmStyleRule, frame: FilmFrame): FilmSubtitleBox {
  const { width, height } = filmFrameSize(frame);
  const fontSize = Math.round(Math.min(width, height) * style.subtitle.scale);
  return {
    fontSize,
    lineHeight: Math.round(fontSize * 1.4),
    maxWidth: Math.round(width * 0.86),
    padding: Math.round(fontSize * 0.4),
    bottom: Math.round(height * (1 - BOTTOM_MARGIN[frame]))
  };
}
