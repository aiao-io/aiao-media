import { adminMessages } from '@aiao/rx-admin';
import { I18n, type MessageCatalog } from '@aiao/rx-i18n';
import { modelMessages } from '@aiao/rx-model/headless';
import { collaborationZhMessages } from '@rx-admin-template/collaboration/messages';
import { appConfig, type AppConfig } from '../app-config';
import { domainZhMessages } from './domain-messages';
import { pageZhMessages } from './page-messages';

const LOCALE = 'zh-Hans';

/**
 * 偏好抽屉的中文词条（`rx-admin` 命名空间）：「拓展」页签的全文搜索每页条数与顶栏、侧栏各按钮的显隐开关，
 * 以及「顶栏部件」列表里模板自己登记的三个部件（检查更新、在线成员、通知）的名称。
 */
const extensionZhMessages = {
  'workbench.search.label': '全文搜索每页条数',
  'workbench.search.hint': '搜索页每次加载的结果数，修改后立即生效',
  'workbench.search.section': '全文搜索',
  'workbench.header.section': '顶栏',
  'workbench.widget.sync': '同步（检查更新）',
  'workbench.widget.presence': '在线成员',
  'workbench.widget.bell': '通知',
  'workbench.account.label': '显示账号菜单',
  'workbench.account.hint':
    '侧栏底部的账号头像与菜单（没有侧栏时在顶栏），含邮箱与「退出账号」；关闭后这些入口不再显示',
  'workbench.settings.label': '显示设置按钮',
  'workbench.settings.hint':
    '侧栏底部的设置按钮（没有侧栏时在顶栏），打开成员与权限、用量等设置项；关闭后设置入口不再显示',
  'workbench.menuToggle.label': '显示切换导航按钮',
  'workbench.menuToggle.hint': '顶栏折叠或展开侧栏的按钮；移动端与「顶栏 + 侧栏」布局不受影响，关闭后可在偏好里重新打开'
} satisfies Record<string, string>;

/**
 * 创建共享的静态运行时。后台只有中文，不跟随设备语言，也不登记别的语言目录。
 *
 * @remarks 模型词条从 `@aiao/rx-model/headless` 取：从包的根入口取会把表格库带进首屏。
 */
export function createWorkbenchI18n(config: AppConfig = appConfig): I18n {
  const catalogs: MessageCatalog[] = [
    ...adminMessages,
    { locale: LOCALE, namespace: 'rx-admin', messages: extensionZhMessages },
    ...modelMessages,
    {
      locale: LOCALE,
      namespace: 'workbench',
      messages: {
        ...collaborationZhMessages,
        // 和运营页的「操作记录」分开叫，免得两份记录混在一起
        'collaboration.审计': '协作审计',
        ...pageZhMessages,
        ...domainZhMessages,
        'app.loading': '加载中',
        'app.title': config.title,
        'app.description': config.description,
        'app.brandTitle': config.brandTitle
      }
    }
  ];
  return new I18n({
    namespace: 'workbench',
    defaultLocale: LOCALE,
    deviceLocale: LOCALE,
    locale: LOCALE,
    catalogs: catalogs.filter(catalog => catalog.locale === LOCALE)
  });
}

/** 让 HTML 说明随共享运行时更新；标题和 lang 由外壳统一管理。 */
export function bindWorkbenchDescription(runtime: I18n, document: Document): () => void {
  const description = document.querySelector('meta[name="description"]');
  const originalContent = description?.getAttribute('content');
  const subscription = runtime.changes$.subscribe(() => {
    description?.setAttribute('content', runtime.t('app.description'));
  });
  return () => {
    subscription.unsubscribe();
    if (originalContent == null) description?.removeAttribute('content');
    else description?.setAttribute('content', originalContent);
  };
}
