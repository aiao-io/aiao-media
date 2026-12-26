import type { FilmImageFit, FilmProject } from './film-project.ts';
import type { FilmSize } from './film-size.ts';
import { FILM_STYLES, type FilmMotion } from './film-style.ts';
import { FILM_FPS, type FilmTimeline } from './film-timeline.ts';

/** 画面里的一张图片。叠化时有两层，后面的盖在前面的上面。 */
export interface FilmLayer {
  shotId: string;
  imageJobId: string;
  fit: FilmImageFit;
  opacity: number;
  /** 图片运动走到哪了，从 0 到 1。叠化的那几帧也算在内，所以不会跳。 */
  progress: number;
  motion: FilmMotion;
  /** 相邻镜头的运动方向相反。 */
  reverse: boolean;
}
/** 某一帧要画的全部内容。 */
export interface FilmScene {
  layers: FilmLayer[];
  text: string;
}
/** 图片在画面里的位置，可以超出画面。 */
export interface FilmRect extends FilmSize {
  x: number;
  y: number;
}

/** 缩放的幅度。 */
const ZOOM = 0.08;
/** 平移的距离，占画面宽度的比例。图片先放大这么多，移动就在多出来的部分里进行。 */
const PAN = 0.12;

/** 毫秒换成帧，超出片长时停在头尾。 */
export function filmFrameAt(timeline: FilmTimeline, ms: number): number {
  return Math.max(0, Math.min(timeline.frameCount - 1, Math.floor((ms * FILM_FPS) / 1000)));
}

/** 算出某一帧画什么。预览和导出都从这里取，所以两边一致。 */
export function filmScene(project: FilmProject, timeline: FilmTimeline, frame: number): FilmScene {
  const { motion, fadeFrames } = FILM_STYLES[project.style];
  const half = fadeFrames / 2;
  const layer = (index: number, opacity: number): FilmLayer => {
    const { id, imageJobId, fit } = project.shots[index];
    const { startFrame, frameCount } = timeline.shots[index];
    const progress = (frame - startFrame + half) / (frameCount + fadeFrames);
    return { shotId: id, imageJobId, fit, opacity, progress, motion, reverse: index % 2 === 1 };
  };
  const current = timeline.shots.findIndex(shot => frame < shot.startFrame + shot.frameCount);
  const { text } = project.shots[current];
  // 离得最近的边界：本镜头刚开始看前一个，快结束看后一个
  const next = frame < timeline.shots[current].startFrame + half ? current : current + 1;
  if (next === 0 || next === project.shots.length) return { layers: [layer(current, 1)], text };
  const mix = (frame - timeline.shots[next].startFrame + half) / fadeFrames;
  if (!fadeFrames || mix < 0) return { layers: [layer(current, 1)], text };
  return { layers: [layer(next - 1, 1), layer(next, mix)], text };
}

/** 算出图片画在哪。铺满时始终盖住整个画面；完整显示时居中不动，保证整张图都看得到。 */
export function placeFilmImage(layer: FilmLayer, image: FilmSize, frame: FilmSize): FilmRect {
  const ratios = [frame.width / image.width, frame.height / image.height];
  const moved = layer.reverse ? 1 - layer.progress : layer.progress;
  let scale = Math.min(...ratios);
  let shift = 0;
  if (layer.fit === 'cover') {
    scale = Math.max(...ratios);
    if (layer.motion === 'zoom') scale *= 1 + ZOOM * moved;
    if (layer.motion === 'pan') {
      scale *= 1 + PAN;
      shift = (0.5 - moved) * PAN * frame.width;
    }
  }
  const width = image.width * scale;
  const height = image.height * scale;
  return { x: (frame.width - width) / 2 + shift, y: (frame.height - height) / 2, width, height };
}
