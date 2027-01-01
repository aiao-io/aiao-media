BEGIN;

-- 配置提交的投影表由客户端写 prepared，其余状态由服务端函数推进。023 把「不是 authenticated 或 anon」都当成服务端，
-- 以后新加的角色会被放过。这里改成只认列出的几个：数据库属主（托管项目是 postgres，自托管是 supabase_admin）和 service_role，
-- 没列出的一律按客户端核对。其余内容与 023 相同。
CREATE OR REPLACE FUNCTION media_private.guard_config_projection_commit()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  change_count bigint;
  first_sequence integer;
  last_sequence integer;
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'prepared' OR NEW."appliedAt" IS NOT NULL OR NEW."releasedAt" IS NOT NULL OR NEW."rejectionCode" IS NOT NULL THEN
      RAISE EXCEPTION 'Config commit projection must start as prepared' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id <> OLD.id OR NEW."workspaceId" <> OLD."workspaceId" OR NEW."branchId" <> OLD."branchId"
    OR NEW."parentIds" <> OLD."parentIds" OR NEW."authorId" <> OLD."authorId" OR NEW.message <> OLD.message
    OR NEW."operationId" <> OLD."operationId" OR NEW."contentFingerprint" <> OLD."contentFingerprint"
    OR NEW."changeCount" <> OLD."changeCount" OR NEW."createdBy" <> OLD."createdBy"
    OR NEW."appliedAt" IS DISTINCT FROM OLD."appliedAt" OR NEW."releasedAt" IS DISTINCT FROM OLD."releasedAt"
    OR NEW."rejectionCode" IS DISTINCT FROM OLD."rejectionCode" THEN
    RAISE EXCEPTION 'Config commit projection is immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF OLD.status <> 'prepared' OR NEW.status <> 'synced' THEN
    RAISE EXCEPTION 'Config commit status is advanced by the server' USING ERRCODE = '42501';
  END IF;
  SELECT count(*), min(sequence), max(sequence) INTO change_count, first_sequence, last_sequence
  FROM public.media_config_projection_changes
  WHERE "commitId" = NEW.id;
  IF change_count <> NEW."changeCount" OR first_sequence <> 1 OR last_sequence <> NEW."changeCount" THEN
    RAISE EXCEPTION 'Config commit changes are incomplete' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION media_private.guard_config_projection_commit() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION media_private.guard_config_projection_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.media_config_projection_commits commit
    WHERE commit.id = NEW."commitId"
      AND commit."workspaceId" = NEW."workspaceId"
      AND commit.status = 'prepared'
      AND NEW.sequence <= commit."changeCount"
  ) THEN
    RAISE EXCEPTION 'Config commit no longer accepts changes' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION media_private.guard_config_projection_change() FROM PUBLIC, anon, authenticated;

-- 账号注销以后，账务记录去掉身份继续保留：这几列清空，外键就不会把整行一起删掉。写入仍由积分函数负责，它们不收空的账号。
ALTER TABLE public.media_credit_ledger ALTER COLUMN user_id DROP NOT NULL, ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE public.media_credit_reservations ALTER COLUMN user_id DROP NOT NULL;

-- 用户列表里并进每个账号的种类：accountKind 是员工（staff）还是普通用户（customer）。
-- 独立部署的账号不分这两种，不多写这一项；联合部署由 media-sso.sql 换成问登录平台的版本。
CREATE OR REPLACE FUNCTION media_private.console_account_kind(p_user uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT '{}'::jsonb;
$$;
REVOKE ALL ON FUNCTION media_private.console_account_kind(uuid) FROM PUBLIC, anon, authenticated, service_role;
-- 用户列表并进上面这一项，其余内容与 035 相同。
CREATE OR REPLACE FUNCTION public.media_console_users(
  p_query text DEFAULT '', p_page integer DEFAULT 1, p_limit integer DEFAULT 25, p_status text DEFAULT NULL,
  p_candidates boolean DEFAULT false
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query));
BEGIN
  PERFORM media_private.console_require_admin();
  IF p_query IS NULL OR length(p_query) > 254 OR p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_status NOT IN ('active', 'disabled')
    OR p_candidates IS NULL THEN
    RAISE EXCEPTION 'Invalid user query' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH matching AS (
      SELECT u.id, u.email, u.created_at AS "createdAt", u.last_sign_in_at AS "lastSignInAt",
        CASE WHEN pg_catalog.to_regclass('media_private.sso_binding') IS NULL THEN u.banned_until END AS "bannedUntil",
        COALESCE(a.disabled, false) AS disabled, COALESCE(a.revision, 0) AS revision,
        COALESCE(a.auth_state, 'unchanged') AS "authState"
      FROM auth.users u LEFT JOIN public.media_accounts a ON a.user_id = u.id
      WHERE u.id IN (SELECT x.id FROM media_private.console_accounts() x(id))
        AND (v_query = '' OR position(v_query IN lower(COALESCE(u.email, ''))) > 0 OR position(v_query IN u.id::text) > 0)
        AND (p_status IS NULL OR COALESCE(a.disabled, false) = (p_status = 'disabled'))
        AND (NOT p_candidates OR media_private.console_admits(u.id))
    ), page AS (
      SELECT * FROM matching ORDER BY lower(email), id LIMIT p_limit OFFSET (p_page - 1)::bigint * p_limit
    ), listed AS (
      SELECT page.*, profile.display_name AS "displayName",
        media_private.console_administrator(page.id) AS admin,
        COALESCE(credit.balance, 0) AS balance, COALESCE(credit.reserved, 0) AS reserved,
        COALESCE(credit.balance - credit.reserved, 0) AS available
      FROM page LEFT JOIN public.media_profiles profile ON profile.user_id = page.id
        LEFT JOIN public.media_credit_accounts credit ON credit.user_id = page.id
    )
    SELECT pg_catalog.jsonb_build_object(
      'users', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.to_jsonb(listed) || media_private.console_account_kind(listed.id) ORDER BY lower(listed.email), listed.id
        ) FROM listed
      ), '[]'::jsonb),
      'page', p_page, 'perPage', p_limit, 'total', (SELECT count(*) FROM matching)
    )
  );
END;
$$;
REVOKE ALL ON FUNCTION public.media_console_users(text, integer, integer, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_users(text, integer, integer, text, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
