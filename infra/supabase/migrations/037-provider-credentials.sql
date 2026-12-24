BEGIN;

-- 能力目录改由合并发布以后要用的两张私有表。凡是用到 rx_team 的都在 infra/supabase/workbench/，由安装命令负责。

-- 供应商的地址和密钥，按连接的记录标识存。按 key 存的话，删掉连接再建一个同 key 的会继承旧密钥。
-- 地址和密钥的格式不写成约束：约束报错会把整行带进错误和日志，所以由写入的函数先校验再写。
CREATE TABLE IF NOT EXISTS media_private.provider_credentials (
  connection_id text PRIMARY KEY,
  base_url text NOT NULL,
  api_key text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);

-- 启用能力发布时，原来的平台配置整份存在这里，停用时写回去。至多一行；有这一行就表示正由合并发布。
CREATE TABLE IF NOT EXISTS media_private.platform_configuration_backup (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision bigint NOT NULL,
  models jsonb NOT NULL,
  capabilities jsonb NOT NULL,
  updated_at timestamptz,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE media_private.provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_private.platform_configuration_backup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON media_private.provider_credentials, media_private.platform_configuration_backup
  FROM PUBLIC, anon, authenticated, service_role;

-- capabilities 表示模型和能力已经改由合并发布：页面据此决定显示旧的媒体平台页，还是说明合并后会上线。
CREATE OR REPLACE FUNCTION public.media_console_account()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT media_private.console_access() THEN
    RAISE EXCEPTION 'Console access required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'userId', u.id, 'email', u.email, 'createdAt', u.created_at, 'lastSignInAt', u.last_sign_in_at,
      'role', media_private.console_role(), 'workbench', EXISTS (SELECT 1 FROM media_private.workbench),
      'capabilities', EXISTS (SELECT 1 FROM media_private.workbench w WHERE 'platform-configuration' = ANY (w.kinds))
    ) FROM auth.users u WHERE u.id = auth.uid()
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
