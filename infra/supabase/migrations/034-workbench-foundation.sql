BEGIN;

-- 工作台的基础：谁能进后台、给命令服务确认调用者、当前是哪个工作台、上过线的内容。
-- 凡是用到 rx_team 的都不在这里，由 infra/supabase/workbench/ 的安装命令负责：新装的库在那之前还没有 rx_team。

-- 能不能进后台只看账号，能做什么看成员角色。联合部署（有 sso_binding 表）与其他应用共用账号库，
-- 在 media-sso.sql 给出按令牌和组织判断的版本之前一律不放行。
CREATE OR REPLACE FUNCTION media_private.console_access()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.to_regclass('media_private.sso_binding') IS NULL AND media_private.account_enabled()
    AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid());
$$;
REVOKE ALL ON FUNCTION media_private.console_access() FROM PUBLIC, anon, authenticated, service_role;

-- 当前账号在后台的角色，没有角色时为空。没装工作台时只有管理员这一种；
-- 工作台安装命令把它换成读成员表的版本，回退时换回这一版。
CREATE OR REPLACE FUNCTION media_private.console_role()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN media_private.console_access() AND public.media_admin_authorized() THEN 'admin' END;
$$;
REVOKE ALL ON FUNCTION media_private.console_role() FROM PUBLIC, anon, authenticated, service_role;

-- 命令服务不持有签名密钥：它把用户令牌转给 PostgREST 调这个函数，验签由 PostgREST 做，资格由这里判断。
-- 编辑者和审核者也要用，所以不要求管理员。令牌无效时 PostgREST 先回 401，走不到这里；没有资格回 403。
CREATE OR REPLACE FUNCTION public.media_console_identity()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT media_private.console_access() THEN
    RAISE EXCEPTION 'Console access required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'userId', u.id, 'email', u.email, 'emailVerified', u.email_confirmed_at IS NOT NULL
    ) FROM auth.users u WHERE u.id = auth.uid()
  );
END;
$$;
REVOKE ALL ON FUNCTION public.media_console_identity() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_identity() TO authenticated;

-- 当前工作台，至多一行，由初始化命令写入。没有这一行时，发布、停写和成员同步都不生效。
-- kinds 是已经改由合并发布的内容种类；environment 决定能不能清空；manifest 是登记时的字段清单原文。
CREATE TABLE IF NOT EXISTS media_private.workbench (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  team_id text NOT NULL CHECK (team_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  app_id text NOT NULL CHECK (app_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  bootstrap_key text NOT NULL CHECK (length(bootstrap_key) BETWEEN 16 AND 200),
  initial_admin_id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('local', 'test', 'production')),
  kinds text[] NOT NULL DEFAULT '{template}' CHECK (kinds <@ ARRAY['template', 'platform-configuration']),
  schema_version integer NOT NULL CHECK (schema_version > 0),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 上过线的内容各存修订号和摘要：下线再上线时修订号接着加，内容没变时不加。
-- public_id 给音视频能力用：工作台的记录标识是 UUIDv7，现有契约只收版本 1 到 5。
CREATE TABLE IF NOT EXISTS media_private.publish_instances (
  kind text NOT NULL CHECK (kind IN ('template', 'image-model', 'media-capability')),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  revision bigint NOT NULL CHECK (revision > 0),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  public_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key)
);
-- 每个工作台第一次启用时的环境，以后不能改。上面那一行回退时会删掉，只靠它的话，生产环境的工作台
-- 回退以后换成测试环境启用就能清空。清空时跟着工作区一起删。
CREATE TABLE IF NOT EXISTS media_private.workbench_environments (
  team_id text NOT NULL,
  app_id text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('local', 'test', 'production')),
  PRIMARY KEY (team_id, app_id)
);
INSERT INTO media_private.workbench_environments SELECT team_id, app_id, environment FROM media_private.workbench
  ON CONFLICT DO NOTHING;
ALTER TABLE media_private.workbench ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_private.publish_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_private.workbench_environments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON media_private.workbench, media_private.publish_instances, media_private.workbench_environments
  FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
