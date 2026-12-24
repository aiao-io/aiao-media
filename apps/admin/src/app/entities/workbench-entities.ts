import { ENTITIES as REGISTERED, WORKBENCH_SCHEMA_VERSION } from '@aiao-media/domain/workbench/entities';
import { validateWorkbenchDeclarations, validateWorkbenchPages } from '@rx-admin-template/collaboration/auth';
import { appConfig } from '../app-config';
import { SPACE_PAGES } from '../space-pages';
import { visibleEntityEntries } from './entity-registry';

/** 工作台的数据模式编号：实体和编号都声明在 `@aiao-media/domain`，命令服务读的是同一份。 */
export { WORKBENCH_SCHEMA_VERSION };

validateWorkbenchPages(SPACE_PAGES);

/** 所需权限声明可以指向的东西：工作台实体（`<命名空间>/<实体名>`）与登记进工作台的自定义页面的菜单标识。 */
export const WORKBENCH_ACCESS_TARGETS = {
  entities: visibleEntityEntries(REGISTERED).map(entry => `${entry.namespace}/${entry.name}`),
  pages: SPACE_PAGES.map(page => page.menu.key)
};

/**
 * 工作台声明的启动期校验（ADMIN-US-242 AC#6、ADMIN-US-246 AC#2）：在注册清单的导出处、任何库建库之前执行——注册的实体含
 * 提交通道放不下的字段（JSON、数组、键值、大整数、二进制）、加密字段或指向未注册实体的单值关联时，以及 `app.config.json` 的
 * `spaceAccess` 指向不存在的实体或登记的页面、权限名不在六项之内时，应用启动即报错并指出是哪一项，不带着错误配置继续运行。
 */
export const SPACE_ACCESS = validateWorkbenchDeclarations(REGISTERED, appConfig.spaceAccess, WORKBENCH_ACCESS_TARGETS);

/** 注册清单：工作台实体的唯一声明，注册即进工作台。工作台副本、侧栏的实体菜单与概览的统计卡都从这份清单派生。 */
export const ENTITIES = REGISTERED;
