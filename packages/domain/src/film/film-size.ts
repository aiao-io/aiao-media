import type { FilmFrame } from './film-project.ts';

/** 宽和高，单位是像素。 */
export interface FilmSize {
  width: number;
  height: number;
}

const SIZES: Readonly<Record<FilmFrame, FilmSize>> = {
  '16:9': { width: 1920, height: 1080 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 }
};

/** 画幅对应的输出尺寸，统一是 1080p。 */
export function filmFrameSize(frame: FilmFrame): FilmSize {
  return SIZES[frame];
}
