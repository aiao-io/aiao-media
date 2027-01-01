/**
 * 联合部署里归平台的部分的替身：media-sso.sql 用到的几张表、角色和函数，和登录时写进令牌的几个声明。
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

  -- 普通用户：不属于任何组织，令牌用单独的数据库角色。还没同意协议的人用另一个角色，只能去同意协议。
  CREATE ROLE platform_customer NOLOGIN NOINHERIT;
  CREATE ROLE platform_consent_pending NOLOGIN NOINHERIT;
  GRANT USAGE ON SCHEMA public TO platform_customer, platform_consent_pending;
  CREATE TABLE platform_registry.customers (user_id uuid PRIMARY KEY);
  -- 对外开放的应用给普通用户的默认权限，空着就是内部应用
  ALTER TABLE platform_registry.apps ADD COLUMN customer_codes text[] NOT NULL DEFAULT '{}';
  CREATE FUNCTION platform_registry.customer_has_permission(user_id uuid, app_id text, permission text)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM platform_registry.customers c WHERE c.user_id = $1)
      AND EXISTS (SELECT 1 FROM platform_registry.apps a WHERE a.app_id = $2 AND a.status = 'active' AND $3 = ANY (a.customer_codes))
  $$;
  REVOKE ALL ON FUNCTION platform_registry.customer_has_permission(uuid, text, text) FROM PUBLIC;
  CREATE FUNCTION public.platform_has_customer_permission(app_id text, permission text)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT COALESCE(platform_registry.customer_has_permission(auth.uid(), $1, $2) AND EXISTS (
      SELECT 1 FROM platform_registry.apps a, (SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb) AS token(claims)
      WHERE a.app_id = $1 AND token.claims->>'client_id' = a.oauth_client_id::text), false)
  $$;
  REVOKE ALL ON FUNCTION public.platform_has_customer_permission(text, text) FROM PUBLIC, anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION public.platform_has_customer_permission(text, text) TO platform_customer;

  -- 账号进不进得了这个应用：员工看组织，普通用户看应用有没有对外开放。平台不认的会话直接报错，不回答
  CREATE FUNCTION public.platform_can_enter_app(app_id text)
  RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid()) THEN RAISE insufficient_privilege; END IF;
    RETURN EXISTS (SELECT 1 FROM platform_registry.tenant_memberships m WHERE m.user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM platform_registry.customers c, platform_registry.apps a
        WHERE c.user_id = auth.uid() AND a.app_id = $1 AND a.status = 'active' AND a.customer_codes <> '{}');
  END;
  $$;
  REVOKE ALL ON FUNCTION public.platform_can_enter_app(text) FROM PUBLIC, anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION public.platform_can_enter_app(text) TO authenticated, platform_customer;

  -- 应用登记的注销清理函数：注销账号时平台以属主身份逐个执行，再删账号。都清完之前，还有没登记的表引用账号就不删。
  CREATE TABLE platform_registry.cleanups (app_id text PRIMARY KEY, cleanup text NOT NULL, relations text[] NOT NULL);
  CREATE FUNCTION platform_registry.register_app_erasure(app_id text, cleanup regprocedure, relations regclass[])
  RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = $2 AND p.prorettype = 'void'::regtype
      AND pg_catalog.oidvectortypes(p.proargtypes) = 'uuid') THEN
      RAISE invalid_parameter_value USING MESSAGE = 'cleanup must take one uuid and return void';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role', 'platform_customer', 'platform_consent_pending']) r
      WHERE pg_catalog.has_function_privilege(r, $2, 'EXECUTE')) THEN
      RAISE insufficient_privilege USING MESSAGE = 'cleanup must not be callable through the API';
    END IF;
    INSERT INTO platform_registry.cleanups VALUES ($1, $2::text, $3::text[])
      ON CONFLICT ON CONSTRAINT cleanups_pkey DO UPDATE SET cleanup = excluded.cleanup, relations = excluded.relations;
  END;
  $$;
  CREATE FUNCTION platform_registry.unregistered_references()
  RETURNS TABLE (relation regclass, reference name) LANGUAGE sql STABLE SET search_path = '' AS $$
    WITH RECURSIVE registered AS (
      SELECT pg_catalog.unnest(c.relations)::regclass::oid AS id FROM platform_registry.cleanups c
    ), found AS (
      SELECT k.conrelid, k.conname, k.confdeltype FROM pg_catalog.pg_constraint k
        WHERE k.contype = 'f' AND k.confrelid = 'auth.users'::regclass
      UNION
      SELECT k.conrelid, k.conname, k.confdeltype FROM found JOIN pg_catalog.pg_constraint k
        ON k.contype = 'f' AND k.confrelid = found.conrelid
        WHERE found.confdeltype = 'c' AND found.conrelid NOT IN (SELECT r.id FROM registered r)
    )
    SELECT f.conrelid::regclass, f.conname FROM found f WHERE f.conrelid NOT IN (SELECT r.id FROM registered r)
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
/** 普通用户的令牌：角色不同，没有组织。 */
export const customerClaims = ({ user, client = platform.client } = {}) => ({
  sub: user,
  role: 'platform_customer',
  client_id: client
});
/** 普通用户另外两种不能用媒体的令牌。 */
export const foreignCustomerTokens = { 中央登录: { client: null }, 别的应用: { client: other.client } };
/** 同一个账号的另外几种令牌，都不能用来管理媒体。中央登录的令牌还没有选应用和组织。 */
export const foreignTokens = {
  中央登录: { client: null, tenant: null },
  别的应用: { client: other.client },
  别的组织: { tenant: other.tenant }
};
/** 临时库用：这个连接以后的调用都带着这些声明。不写 `sub`，账号仍由各个用例的帮手切换。 */
export const useClaims = (db, token) =>
  db.query("SELECT set_config('request.jwt.claims', $1, false)", [JSON.stringify(mediaClaims(token))]);

/** 平台把这个账号登记成普通用户。 */
export const registerCustomer = (db, user) => db.query('INSERT INTO platform_registry.customers VALUES ($1)', [user]);
/** 把媒体设成对外开放，普通用户默认能用；不给 `actions` 就是改回内部应用。 */
export const openToCustomers = (db, actions = []) =>
  db.query('UPDATE platform_registry.apps SET customer_codes = $2 WHERE app_id = $1', [
    platform.app,
    actions.map(code)
  ]);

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
