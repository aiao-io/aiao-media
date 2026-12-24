import type { ConsolePage } from '../console/console-pages';

/** 「媒体平台」页：图片模型和音视频能力改由工作台发布之前，在这里维护。这个目录里的代码只给它用，到时一起删掉。 */
export const PLATFORMS_PAGE: ConsolePage = {
  segment: 'platforms',
  menu: { key: 'platforms', label: '媒体平台', group: '能力' },
  role: 'admin',
  load: () => import('./platforms-page')
};
