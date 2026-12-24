import type { ConsolePage } from '../console/console-pages';

/**
 * 旧的「媒体平台」页：图片模型和音视频能力改由工作台发布之前，在这里维护。这个目录里的代码只给它用。
 *
 * @remarks 所有部署都切换之后一次删掉：
 * 1. 这个目录，以及 `product-client.ts` 里标着「媒体平台」的一段；
 * 2. `console/console-pages.ts` 里的这一项，连同 `replacedBy` 和 `REPLACED_SEGMENTS`；
 * 3. `app.routes.ts` 照 `templates` 的写法，把 `/platforms` 转到 {@link PLATFORMS_REPLACEMENT}。
 */
export const PLATFORMS_REPLACEMENT = '/entities/media/ImageModel';

export const PLATFORMS_PAGE: ConsolePage = {
  segment: 'platforms',
  menu: { key: 'platforms', label: '媒体平台', group: '能力' },
  role: 'admin',
  replacedBy: PLATFORMS_REPLACEMENT,
  load: () => import('./platforms-page')
};
