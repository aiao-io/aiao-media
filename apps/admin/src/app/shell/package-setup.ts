import { setBasePath, setInvitationsEnabled } from '@rx-admin-template/collaboration/auth';

/**
 * 告诉协作包这个部署的两件事，要在挂载它的任何界面之前。外壳在模块顶层就建好了，所以这里也写在模块顶层，
 * `main.ts` 第一个导入它。
 */
// 路由器自己从 `<base href>` 读子路径，协作包读不到
setBasePath('/admin/');
// 没有邮箱验证码登录，也不自动建号：成员由管理员直接添加
setInvitationsEnabled(false);
