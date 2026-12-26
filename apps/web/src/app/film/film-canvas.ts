import {
  FILM_STYLES,
  FILM_SUBTITLE_MAX_LINES,
  filmFrameSize,
  filmScene,
  filmSubtitleBox,
  layoutSubtitle,
  placeFilmImage,
  type FilmLayer,
  type FilmProject,
  type FilmRect,
  type FilmSize,
  type FilmTimeline,
  type SubtitleLayout
} from '@aiao-media/domain/film';

/** 解码好的图片。 */
export interface FilmPicture extends FilmSize {
  source: CanvasImageSource;
}

const BACKGROUND = '#101014';
/** 只用系统自带的字体，不下载。 */
const FONT = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

/** 取画布的绘图接口。 */
export function filmContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('当前浏览器不能显示成片画面。');
  return context;
}

const setFont = (context: CanvasRenderingContext2D, fontSize: number): void => {
  context.font = `600 ${fontSize}px ${FONT}`;
};

/** 按工程的画幅和样式给一句文案断行，和画出来的一致。 */
export function filmSubtitleLayout(
  context: CanvasRenderingContext2D,
  project: FilmProject,
  text: string
): SubtitleLayout {
  const { fontSize, maxWidth } = filmSubtitleBox(FILM_STYLES[project.style], project.frame);
  setFont(context, fontSize);
  return layoutSubtitle(text, maxWidth, part => context.measureText(part).width);
}

/** 完整显示的图片盖不住整个画面，露出的部分补上底色，叠化时才不会透出前一张。 */
function drawBars(context: CanvasRenderingContext2D, box: FilmRect, size: FilmSize): void {
  if (box.x > 0) {
    context.fillRect(0, 0, box.x, size.height);
    context.fillRect(box.x + box.width, 0, box.x, size.height);
  }
  if (box.y > 0) {
    context.fillRect(0, 0, size.width, box.y);
    context.fillRect(0, box.y + box.height, size.width, box.y);
  }
}

function drawLayer(context: CanvasRenderingContext2D, layer: FilmLayer, picture: FilmPicture, size: FilmSize): void {
  const box = placeFilmImage(layer, picture, size);
  context.globalAlpha = layer.opacity;
  context.fillStyle = BACKGROUND;
  drawBars(context, box, size);
  context.drawImage(picture.source, box.x, box.y, box.width, box.height);
  context.globalAlpha = 1;
}

function drawSubtitle(context: CanvasRenderingContext2D, project: FilmProject, text: string, size: FilmSize): void {
  const lines = filmSubtitleLayout(context, project, text).lines.slice(0, FILM_SUBTITLE_MAX_LINES);
  if (!lines.length) return;
  const style = FILM_STYLES[project.style];
  const { fontSize, lineHeight, padding, bottom } = filmSubtitleBox(style, project.frame);
  const top = bottom - lines.length * lineHeight;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  if (style.subtitle.background === 'band') {
    const width = Math.max(...lines.map(line => context.measureText(line).width)) + padding * 2;
    context.fillStyle = 'rgb(0 0 0 / 62%)';
    context.fillRect((size.width - width) / 2, top - padding / 2, width, bottom - top + padding);
  }
  context.strokeStyle = 'rgb(0 0 0 / 85%)';
  context.lineJoin = 'round';
  context.lineWidth = fontSize * 0.14;
  context.fillStyle = style.subtitle.color;
  lines.forEach((line, index) => {
    const y = top + (index + 0.5) * lineHeight;
    if (style.subtitle.background === 'outline') context.strokeText(line, size.width / 2, y);
    context.fillText(line, size.width / 2, y);
  });
}

/**
 * 在 1080p 的画布上画出一帧，预览和导出都用它。
 *
 * @param picture - 按图片标识取解码好的图片，没有就返回 null，那一块只留底色
 */
export function drawFilmFrame(
  context: CanvasRenderingContext2D,
  project: FilmProject,
  timeline: FilmTimeline,
  frame: number,
  picture: (jobId: string) => FilmPicture | null
): void {
  const size = filmFrameSize(project.frame);
  const scene = filmScene(project, timeline, frame);
  context.fillStyle = BACKGROUND;
  context.fillRect(0, 0, size.width, size.height);
  context.imageSmoothingQuality = 'high';
  for (const layer of scene.layers) {
    const image = picture(layer.imageJobId);
    if (image) drawLayer(context, layer, image, size);
  }
  drawSubtitle(context, project, scene.text, size);
}
