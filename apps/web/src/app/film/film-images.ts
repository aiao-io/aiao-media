import { signal } from '@angular/core';
import type { FilmPicture } from './film-canvas';

/** 读取本机图片要用到的存储，`LocalMediaStore` 就是。 */
export interface FilmImagePort {
  previewImage(jobId: string): Promise<{ url: string }>;
  release(url: string): void;
}
/** 一张图片的读取情况。`missing` 是已经不在本机，或者读不出来。 */
export type FilmImage =
  { status: 'loading' } | { status: 'missing' } | { status: 'ready'; url: string; picture: FilmPicture };

async function decodeImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

/** 成片用到的图片：缩略图和画面共用，同一张只读一次，不用了就释放。 */
export class FilmImages {
  readonly states = signal<ReadonlyMap<string, FilmImage>>(new Map());

  constructor(
    private readonly port: FilmImagePort,
    private readonly decode = decodeImage
  ) {}

  /** 改成只用这些图片。新的开始读，不在里面的释放。 */
  use(jobIds: readonly string[]): void {
    const before = this.states();
    const next = new Map<string, FilmImage>();
    for (const jobId of jobIds) next.set(jobId, before.get(jobId) ?? { status: 'loading' });
    this.states.set(next);
    for (const [jobId, image] of before) if (!next.has(jobId) && image.status === 'ready') this.port.release(image.url);
    for (const [jobId, image] of next) if (!before.has(jobId)) void this.load(jobId, image);
  }

  /** `request` 是登记时放进去的那一份，换掉了就说明这次读取已经不算。 */
  private async load(jobId: string, request: FilmImage): Promise<void> {
    const image = await this.read(jobId);
    if (this.states().get(jobId) === request) this.states.update(states => new Map(states).set(jobId, image));
    else if (image.status === 'ready') this.port.release(image.url);
  }

  private async read(jobId: string): Promise<FilmImage> {
    let url = '';
    try {
      ({ url } = await this.port.previewImage(jobId));
      const source = await this.decode(url);
      return {
        status: 'ready',
        url,
        picture: { source, width: source.naturalWidth, height: source.naturalHeight }
      };
    } catch {
      if (url) this.port.release(url);
      return { status: 'missing' };
    }
  }
}
