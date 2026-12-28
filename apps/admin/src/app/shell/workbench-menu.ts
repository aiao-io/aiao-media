import type { MenuNode } from '@aiao/rx-admin';
import type { AdminIcon } from '@aiao/rx-admin-angular';
import type { I18n } from '@aiao/rx-i18n';
import {
  LucideBell as Bell,
  LucideBoxes as Boxes,
  LucideClapperboard as Clapperboard,
  LucideClipboardList as ClipboardList,
  LucideDatabase as Database,
  LucideDownload as Download,
  LucideFileDiff as FileDiff,
  LucideFileText as FileText,
  LucideFlaskConical as FlaskConical,
  LucideGitBranch as GitBranch,
  LucideGitPullRequest as GitPullRequest,
  LucideHistory as History,
  LucideImage as Image,
  LucideKeyRound as KeyRound,
  LucideLayoutDashboard as LayoutDashboard,
  LucideMail as Mail,
  LucidePlug as Plug,
  LucideScrollText as ScrollText,
  LucideSearch as Search,
  LucideShield as Shield,
  LucideSlidersHorizontal as SlidersHorizontal,
  LucideUserPlus as UserPlus,
  LucideUserRound as UserRound,
  LucideUsers as Users,
  LucideVideo as Video
} from '@lucide/angular';
import {
  deliveredSpaceRoutes,
  filterSpaceMenu,
  spaceEntityMenuPrefix,
  spaceMenuGroupLabels,
  spaceRoutes,
  workbenchPath,
  type SpaceGrants,
  type SpaceMenuGroup
} from '@rx-admin-template/collaboration/auth';
import type { ConsoleAccount } from '../console/console-account';
import { CONSOLE_PAGES, type ConsoleMenuGroup } from '../console/console-pages';
import { visibleEntityEntries } from '../entities/entity-registry';
import { ENTITIES, SPACE_ACCESS } from '../entities/workbench-entities';
import { domainZhMessages } from '../i18n/domain-messages';
import { SPACE_PAGES } from '../space-pages';

/** 实体图标（按实体名映射，未知实体用通用盒子图标）。 */
const ENTITY_ICONS: Record<string, AdminIcon> = {
  PromptTemplate: FileText,
  ProviderConnection: Plug,
  ImageModel: Image,
  MediaCapability: Video
};

/** 工作台实体组菜单项 id 的前缀（ADMIN-US-238）：协作包的同一个常量（所需权限声明按它找到实体）。 */
export const SPACE_ENTITY_MENU_PREFIX = spaceEntityMenuPrefix;

/** 设置分组的菜单项 id：设置按钮打开的就是它的子项。 */
export const SETTINGS_MENU_ID = 'space-settings';

/** 「我的修改」入口的菜单项 id：路由清单里的菜单键。 */
const MY_CHANGES_MENU_ID = spaceRoutes.find(route => route.section === 'my-changes')?.menu?.key;

/** 设置组「用量与配额」入口的菜单项 id（ADMIN-US-248）：路由清单里的菜单键。 */
const USAGE_MENU_ID = spaceRoutes.find(route => route.section === 'usage')?.menu?.key;

/**
 * 工作台菜单项上挂哪个徽标：「我的修改」入口挂 ↑N，实体组的实体挂该实体的未推送数（ADMIN-US-231），「用量与配额」入口挂接近上限的
 * 文字标记（ADMIN-US-248 AC#4），其余不挂。
 * @param id - 菜单项 id。
 * @returns 徽标的目标（实体为 `命名空间/实体名`，「我的修改」入口不带实体，「用量与配额」入口为 `usage`）；不挂时为 `undefined`。
 */
export function pushableBadgeOf(id: string): { readonly entity?: string; readonly usage?: true } | undefined {
  if (id === MY_CHANGES_MENU_ID) return {};
  if (id === USAGE_MENU_ID) return { usage: true };
  return id.startsWith(SPACE_ENTITY_MENU_PREFIX) ? { entity: id.slice(SPACE_ENTITY_MENU_PREFIX.length) } : undefined;
}

/** 工作台菜单项的图标：按路由清单里的图标名映射。 */
const SPACE_ICONS: Record<string, AdminIcon> = {
  'layout-dashboard': LayoutDashboard,
  search: Search,
  'file-diff': FileDiff,
  'git-pull-request': GitPullRequest,
  'git-branch': GitBranch,
  history: History,
  'scroll-text': ScrollText,
  bell: Bell,
  users: Users,
  'user-plus': UserPlus,
  mail: Mail,
  shield: Shield,
  database: Database,
  download: Download
};

/** 普通页面的图标，按地址段。 */
const CONSOLE_ICONS: Record<string, AdminIcon> = {
  platforms: Clapperboard,
  credentials: KeyRound,
  users: Users,
  tasks: ClipboardList,
  'generation-settings': SlidersHorizontal,
  operations: History,
  'dev-ledger': FlaskConical,
  'add-member': UserPlus,
  account: UserRound
};

/** 归在「能力」组的实体，按这个顺序排在供应商密钥前面；其余实体都在「内容」组。 */
const CAPABILITY_ENTITIES = ['ImageModel', 'MediaCapability', 'ProviderConnection'];

/** 菜单要用到的账号信息。 */
export interface MenuAccount {
  readonly role: ReturnType<ConsoleAccount['role']>;
  readonly workbench: ReturnType<ConsoleAccount['workbench']>;
  readonly capabilities?: ReturnType<ConsoleAccount['capabilities']>;
}

/**
 * 工作台菜单按哪份授权显示。进入工作台之后用它自己的授权快照；停在普通页面上时还没有快照，
 * 这时只按后台角色补一件事：管理员看得到成员、主干保护这些要管理权限的入口。
 */
export function menuGrants(location: SpaceGrants, { role }: MenuAccount): SpaceGrants {
  if (location.status === 'known' || role !== 'admin') return location;
  return { status: 'known', permissions: ['read', 'manage'] };
}

/**
 * 侧栏：顶层是工作台的概览与「我的修改」，其后依次是内容、能力、运营、协作、设置、开发。
 *
 * 工作台的项按协作包的路由清单生成，标识与顺序和清单相同，交给外壳之前经协作包的同一个过滤函数按功能权限表去掉无权的项
 * （ADMIN-US-242）。普通页面（`console-pages.ts`）按账号函数返回的角色显示，不看工作台的授权。空分组不出现。
 * @param grants - 我在工作台的授权（位置信号里的授权快照，`locationGrants()`）。
 * @param account - 后台角色，以及工作台启用没有；没启用时工作台的项都不出现。
 * @param translate - 当前应用的翻译函数（协作词条以 `collaboration.` 为前缀）。
 * @returns 菜单树。
 */
export function buildSpaceMenu(
  grants: SpaceGrants,
  account: MenuAccount,
  translate?: I18n['t']
): MenuNode<AdminIcon>[] {
  const label = (text: string): string => translate?.(`collaboration.${text}`) ?? text;
  const domain = (key: keyof typeof domainZhMessages): string => translate?.(key) ?? domainZhMessages[key];
  const items = (group: SpaceMenuGroup): MenuNode<AdminIcon>[] => [
    ...deliveredSpaceRoutes.flatMap(route =>
      route.menu?.group === group ?
        [
          {
            id: route.menu.key,
            label: label(route.menu.label),
            icon: SPACE_ICONS[route.menu.icon],
            route: workbenchPath(route.path),
            // 详情在另一个段下（变更请求的 /pull/:id，D-33）：外壳据别名仍把它当作这一项
            ...(route.menu.aliases && { aliases: route.menu.aliases.map(alias => workbenchPath(alias)) }),
            testId: route.menu.key
          }
        ]
      : []
    ),
    // 登记进工作台的自定义页面（ADMIN-US-242 AC#6）接在分组末尾；菜单标识就是所需权限声明的键
    ...SPACE_PAGES.filter(page => page.menu.group === group).map(page => ({
      id: page.menu.key,
      label: translate?.(page.menu.label) ?? page.menu.label,
      icon: LayoutDashboard,
      route: workbenchPath(page.segment),
      testId: page.menu.key
    }))
  ];
  const pages = (group: ConsoleMenuGroup): MenuNode<AdminIcon>[] =>
    CONSOLE_PAGES.filter(
      page =>
        page.menu.group === group &&
        page.role === account.role &&
        (!page.workbench || account.workbench === true) &&
        !(page.replacedBy && account.capabilities)
    ).map(page => ({
      id: page.menu.key,
      label: page.menu.label,
      icon: CONSOLE_ICONS[page.segment] ?? LayoutDashboard,
      route: `/${page.segment}`,
      testId: `console-${page.menu.key}`
    }));
  const group = (id: string, text: string, children: MenuNode<AdminIcon>[]): MenuNode<AdminIcon>[] =>
    children.length ? [{ id, label: text, expanded: true, children }] : [];
  /** 只有工作台的项要过协作包的功能权限表；工作台没启用时整个不出现。 */
  const workbench = (menu: MenuNode<AdminIcon>[]): MenuNode<AdminIcon>[] =>
    account.workbench === false ? [] : filterSpaceMenu(menu, menuGrants(grants, account), SPACE_ACCESS);
  // 实体（ADMIN-US-238）：各一个工作台的实体页地址；徽标是该实体在当前分支上的未推送条数（ADMIN-US-231）
  const entities = visibleEntityEntries(ENTITIES);
  const entityItems = (entries: typeof entities): MenuNode<AdminIcon>[] =>
    workbench(
      entries.map(entry => ({
        id: `${SPACE_ENTITY_MENU_PREFIX}${entry.namespace}/${entry.name}`,
        label: entry.displayName,
        icon: ENTITY_ICONS[entry.name] ?? Boxes,
        route: workbenchPath(`entities/${entry.namespace}/${entry.name}`),
        testId: 'space-entity-nav-link'
      }))
    );
  return [
    ...workbench(items('top')),
    ...group(
      'space-media',
      domain('nav.media'),
      entityItems(entities.filter(entry => !CAPABILITY_ENTITIES.includes(entry.name)))
    ),
    ...group('console-capability', '能力', [
      ...entityItems(CAPABILITY_ENTITIES.flatMap(name => entities.filter(entry => entry.name === name))),
      ...pages('能力')
    ]),
    ...group('console-operations', '运营', pages('运营')),
    ...group('space-collaboration', label(spaceMenuGroupLabels.collaboration), workbench(items('collaboration'))),
    ...group(SETTINGS_MENU_ID, label(spaceMenuGroupLabels.settings), [
      ...workbench(items('settings')),
      ...pages('设置')
    ]),
    ...group('console-development', '开发', pages('开发'))
  ];
}
