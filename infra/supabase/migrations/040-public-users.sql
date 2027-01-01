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

-- 变更日志由推送函数和业务表的同步触发器写。分支和实体名是媒体自己的规则，在这里核对。触发器挂在日志表上，重放平台参考 SQL（docker/sql 的 02、04）以后仍然有效。
-- 服务端只认列出的几个：没有切换角色的数据库连接、数据库属主和 service_role，没列出的一律按客户端核对。
CREATE OR REPLACE FUNCTION media_private.client_request()
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT COALESCE(pg_catalog.current_setting('role', true), 'none') NOT IN ('none', 'postgres', 'supabase_admin', 'service_role');
$$;
-- 客户端只用 main。在去重之前执行，重复的日志也拒绝，不会留下分支登记。
CREATE OR REPLACE FUNCTION media_private.guard_change_branch()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF media_private.client_request() THEN
    RAISE EXCEPTION 'Only the main branch is synchronized' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER media_change_branch BEFORE INSERT ON public.rx_change
  FOR EACH ROW WHEN (NEW."branchId" IS DISTINCT FROM 'main') EXECUTE FUNCTION media_private.guard_change_branch();
-- 日志说的那一行要归调用者。按实体自己的表读它现在的工作区，已经删掉的按日志里的快照；能不能改和变更历史同一个函数，
-- 没登记的实体一律拒绝。新增同步实体时两处一起写。同步触发器写的日志来自实际的写入，不用再核对。
CREATE OR REPLACE FUNCTION media_private.guard_change_entity()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF media_private.client_request() AND EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT i.namespace, i.entity, COALESCE(
        CASE i.entity
          WHEN 'MediaSyncRecord' THEN (SELECT t."workspaceId" FROM public.media_sync_records t WHERE t.id = i."entityId"::uuid)
          WHEN 'MediaPromptTemplate' THEN (SELECT t."workspaceId" FROM public.media_prompt_templates t WHERE t.id = i."entityId"::uuid)
          WHEN 'MediaProviderPolicy' THEN (SELECT t."workspaceId" FROM public.media_provider_policies t WHERE t.id = i."entityId"::uuid)
          WHEN 'MediaPlatformModel' THEN (SELECT t."workspaceId" FROM public.media_platform_models t WHERE t.id = i."entityId"::uuid)
        END,
        media_private.change_workspace(i."afterData", i."beforeData")
      ) AS workspace FROM inserted i
    ) AS changed
    WHERE NOT COALESCE(public.rx_caller_can_edit(
      changed.namespace, changed.entity, pg_catalog.jsonb_build_object('workspaceId', changed.workspace)), false)
  ) THEN
    RAISE EXCEPTION 'The change does not belong to the caller' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER media_change_entity AFTER INSERT ON public.rx_change
  REFERENCING NEW TABLE AS inserted
  FOR EACH STATEMENT WHEN (pg_catalog.pg_trigger_depth() = 0) EXECUTE FUNCTION media_private.guard_change_entity();
REVOKE ALL ON FUNCTION media_private.client_request(), media_private.guard_change_branch(), media_private.guard_change_entity()
  FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
