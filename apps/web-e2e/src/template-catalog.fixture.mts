import type { BrowserContext, Page, Route } from '@playwright/test';
import { catalogBody } from '../../web/src/app/template-catalog.fixture.ts';

export { catalogBody, fixtureTemplates, parametrizedTemplate } from '../../web/src/app/template-catalog.fixture.ts';
export { templateCatalogStorageKey } from '../../web/src/app/template-catalog.ts';

export const templatesPath = '**/api/templates';
/** 用户端不再内置模板：要点灵感卡片的用例都从这里拿线上目录。后注册的路由优先，用例可以再盖一层。 */
export async function routeTemplates(
  target: Page | BrowserContext,
  answer: (route: Route) => Promise<void> = route => route.fulfill({ json: catalogBody() })
) {
  await target.route(templatesPath, answer);
}
