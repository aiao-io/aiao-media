/**
 * 联合部署里归平台的部分的替身：media-sso.sql 用到的几张表、两个权限函数，和登录时写进令牌的两个声明。
 *
 * 声明的名字是这里定的。产品的 SQL 不读它们，只调平台的函数，所以这个替身不会掩盖产品自己的错误，
 * 也证明不了平台的行为：真的令牌、角色和组织由 deploy/self-sso-hosted/verify-database.mjs 验收。
 *
 * 下面的 `db` 是 PGlite 或 pg 的连接，都有 `query(语句, 参数)`。
 */
import { readFile } from 'node:fs/promises';

/** 部署时登记的应用和组织。 */
export const platform = {
  app: 'media-fixture',
  tenant: '7d3c1f52-0b0e-4a57-9d5e-2f6a1c8b4e01',
  client: '7d3c1f52-0b0e-4a57-9d5e-2f6a1c8b4e02'
};
const other = {
  app: 'other-fixture',
  tenant: '7d3c1f52-0b0e-4a57-9d5e-2f6a1c8b4e03',
  client: '7d3c1f52-0b0e-4a57-9d5e-2f6a1c8b4e04'
};

/** 平台自己的迁移做的事。 */
export const platformSchema = `
  CREATE SCHEMA platform_registry;
  CREATE TABLE public.tenants (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'active');
  CREATE TABLE platform_registry.apps (app_id text PRIMARY KEY, auth_mode text, oauth_client_id uuid, status text);
  CREATE TABLE platform_registry.tenant_memberships (tenant_id uuid, user_id uuid, PRIMARY KEY (tenant_id, user_id));
  CREATE TABLE platform_registry.grants (tenant_id uuid, user_id uuid, code text, PRIMARY KEY (tenant_id, user_id, code));
  CREATE FUNCTION platform_registry.user_has_tenant_permission(p_user uuid, p_tenant uuid, p_code text)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM platform_registry.grants g JOIN platform_registry.tenant_memberships m USING (tenant_id, user_id)
      WHERE g.user_id = p_user AND g.tenant_id = p_tenant AND g.code = p_code)
  $$;
  CREATE FUNCTION public.platform_has_shared_app_permission(p_app text, p_tenant uuid, p_code text)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT platform_registry.user_has_tenant_permission(auth.uid(), p_tenant, p_code) AND EXISTS (
      SELECT 1 FROM platform_registry.apps a, (SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb) AS token(claims)
      WHERE a.app_id = p_app AND token.claims->>'client_id' = a.oauth_client_id::text
        AND token.claims->>'tenant_id' = p_tenant::text)
  $$;
  INSERT INTO public.tenants (id) VALUES ('${platform.tenant}'), ('${other.tenant}');
  INSERT INTO platform_registry.apps VALUES ('${platform.app}', 'shared', '${platform.client}', 'active'),
    ('${other.app}', 'shared', '${other.client}', 'active');
`;

/** 令牌的内容，相当于平台的令牌钩子写进去的。默认是从媒体登录本组织。 */
export const mediaClaims = ({ user, client = platform.client, tenant = platform.tenant } = {}) => ({
  sub: user,
  role: 'authenticated',
  client_id: client,
  tenant_id: tenant
});
/** 同一个账号的另外几种令牌，都不能用来管理媒体。中央登录的令牌还没有选应用和组织。 */
export const foreignTokens = {
  中央登录: { client: null, tenant: null },
  别的应用: { client: other.client },
  别的组织: { tenant: other.tenant }
};
/** 临时库用：这个连接以后的调用都带着这些声明。不写 `sub`，账号仍由各个用例的帮手切换。 */
export const useClaims = (db, token) =>
  db.query("SELECT set_config('request.jwt.claims', $1, false)", [JSON.stringify(mediaClaims(token))]);

/** 替 psql 填上 `-v app_id` 和 `-v tenant_id`。 */
export const bindVariables = (sql, { app, tenant } = platform) =>
  sql.replaceAll(":'app_id'", `'${app}'`).replaceAll(":'tenant_id'", `'${tenant}'`);
/** 联合部署的产品 SQL，变量已经填好。 */
export const mediaSso = async () =>
  bindVariables(await readFile(new URL('../../deploy/self-sso-hosted/media-sso.sql', import.meta.url), 'utf8'));

const code = action => `${platform.app}:workspace:${action}`;
/** 加入本组织。 */
export const joinTenant = (db, user) =>
  db.query('INSERT INTO platform_registry.tenant_memberships VALUES ($1, $2)', [platform.tenant, user]);
/** 授予媒体的平台权限：`use` 能用，`admin` 能管理。 */
export const grant = (db, user, action) =>
  db.query('INSERT INTO platform_registry.grants VALUES ($1, $2, $3)', [platform.tenant, user, code(action)]);
export const revoke = (db, user, action) =>
  db.query('DELETE FROM platform_registry.grants WHERE tenant_id = $1 AND user_id = $2 AND code = $3', [
    platform.tenant,
    user,
    code(action)
  ]);
