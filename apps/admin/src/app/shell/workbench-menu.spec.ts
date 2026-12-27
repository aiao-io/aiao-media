import type { MenuNode } from '@aiao/rx-admin';
import type { Permission } from '@rx-admin-template/collaboration';
import { deliveredSpaceRoutes, setInvitationsEnabled } from '@rx-admin-template/collaboration/auth';
import { describe, expect, it } from 'vitest';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import type { ConsoleRole } from '../ops/console-access';
import './package-setup';
import { buildSpaceMenu, menuGrants, pushableBadgeOf, type MenuAccount } from './workbench-menu';

/** 已知授权：查看权加给出的权限。 */
const grants = (...held: Permission[]) => ({ status: 'known' as const, permissions: ['read' as const, ...held] });
const EVERYTHING = grants('edit', 'comment', 'review', 'merge', 'manage');
const admin: MenuAccount = { role: 'admin', workbench: true, capabilities: false };
const all = (nodes: readonly MenuNode<never>[]): MenuNode<never>[] =>
  nodes.flatMap(node => [node, ...all((node.children ?? []) as MenuNode<never>[])]);
const flat = (menu: ReturnType<typeof buildSpaceMenu>) => all(menu as unknown as MenuNode<never>[]);
const labels = (menu: ReturnType<typeof buildSpaceMenu>, id: string) =>
  menu.find(node => node.id === id)?.children?.map(node => node.label);

describe('后台的菜单', () => {
  it('管理员：内容、能力、运营、协作、设置按这个顺序分组，页面齐全', () => {
    const menu = buildSpaceMenu(EVERYTHING, admin);
    expect(menu.filter(node => node.children).map(node => node.label)).toEqual([
      '内容',
      '能力',
      '运营',
      '协作',
      '设置'
    ]);
    expect(labels(menu, 'space-media')).toEqual(['提示词模板']);
    expect(labels(menu, 'console-capability')).toEqual([
      '图片模型',
      '音视频能力',
      '供应商连接',
      '媒体平台',
      '供应商密钥'
    ]);
    expect(labels(menu, 'console-operations')).toEqual(['用户与积分', '任务与用量', '生成设置', '操作记录']);
    expect(labels(menu, 'space-settings')).toEqual(expect.arrayContaining(['成员与权限', '添加成员', '账户资料']));
    expect(menu.at(-1)?.id).toBe('space-settings');
  });

  it('平台能力改由工作台发布之后，媒体平台从菜单里去掉；还不知道时先留着', () => {
    const capability = (capabilities: boolean | undefined) =>
      labels(buildSpaceMenu(EVERYTHING, { ...admin, capabilities }), 'console-capability');
    expect(capability(true)).toEqual(['图片模型', '音视频能力', '供应商连接', '供应商密钥']);
    expect(capability(undefined)).toContain('媒体平台');
  });

  it('每个实体有自己的图标，和别的入口分得开', () => {
    const icons = buildSpaceMenu(EVERYTHING, admin)
      .flatMap(node => node.children ?? [])
      .filter(node => node.route?.startsWith('/entities/'))
      .map(node => node.icon);
    expect(icons).toHaveLength(4);
    expect(new Set(icons).size).toBe(4);
    expect(icons).not.toContain(undefined);
  });

  it('模板的订单、资产和邀请页面都没有，菜单地址都是站内路由', () => {
    setInvitationsEnabled(false);
    const nodes = flat(buildSpaceMenu(EVERYTHING, admin));
    expect(nodes.map(node => node.label).join()).not.toMatch(/订单|资产|项目管理|商品|邀请/);
    expect(nodes.flatMap(node => node.route ?? []).filter(route => /order|invit|asset/.test(route))).toEqual([]);
    for (const node of nodes) if (node.route) expect(node.route).toMatch(/^\/[a-z]/);
  });

  it.each(['merger', 'editor', 'reviewer', 'viewer', 'custom', null, undefined] as const)(
    '%s 看不到只给管理员的页面',
    (role: ConsoleRole | null | undefined) => {
      const nodes = flat(buildSpaceMenu(grants('edit', 'comment'), { role, workbench: true, capabilities: false }));
      const routes = nodes.flatMap(node => node.route ?? []);
      for (const segment of [
        'users',
        'tasks',
        'generation-settings',
        'operations',
        'dev-ledger',
        'platforms',
        'credentials',
        'add-member',
        'account'
      ])
        expect(routes).not.toContain(`/${segment}`);
      expect(routes).toContain('/entities/media/PromptTemplate');
      expect(routes).toContain('/entities/media/ImageModel');
    }
  );

  it('不是管理员的成员：能力组里只有工作台的三项', () => {
    const menu = buildSpaceMenu(grants('edit'), { role: 'editor', workbench: true, capabilities: false });
    expect(labels(menu, 'console-capability')).toEqual(['图片模型', '音视频能力', '供应商连接']);
  });

  it('工作台没启用时只剩普通页面，添加成员和供应商密钥也不出现', () => {
    const menu = buildSpaceMenu(grants(), { ...admin, workbench: false });
    expect(menu.map(node => node.label)).toEqual(['能力', '运营', '设置']);
    expect(labels(menu, 'console-capability')).toEqual(['媒体平台']);
    expect(labels(menu, 'space-settings')).toEqual(['账户资料']);
  });

  it('还没进过工作台：管理员先看得到成员和主干保护，其他角色等授权', () => {
    const unknown = { status: 'unknown' as const, permissions: [] };
    expect(menuGrants(unknown, admin)).toEqual({ status: 'known', permissions: ['read', 'manage'] });
    expect(menuGrants(unknown, { ...admin, role: 'editor' })).toBe(unknown);
    expect(menuGrants(EVERYTHING, admin)).toBe(EVERYTHING);
    expect(labels(buildSpaceMenu(unknown, admin), 'space-settings')).toContain('成员与权限');
  });

  it('协作包的入口照它的清单，标识不变；审计叫「协作审计」，和操作记录分得开', () => {
    const i18n = createWorkbenchI18n();
    const nodes = flat(buildSpaceMenu(EVERYTHING, admin, i18n.t));
    const ids = nodes.map(node => node.id);
    for (const route of deliveredSpaceRoutes)
      if (route.menu && !/invit/.test(route.menu.key)) expect(ids, route.menu.key).toContain(route.menu.key);
    expect(nodes.find(node => node.route === '/audit')?.label).toBe('协作审计');
    i18n.destroy();
  });

  it('未推送条数挂在「我的修改」和实体上', () => {
    expect(pushableBadgeOf('space-my-changes')).toEqual({});
    expect(pushableBadgeOf('space-entity:media/PromptTemplate')).toEqual({ entity: 'media/PromptTemplate' });
    for (const id of ['space-changes', 'space-media', 'users', 'dashboard'])
      expect(pushableBadgeOf(id)).toBeUndefined();
  });
});
