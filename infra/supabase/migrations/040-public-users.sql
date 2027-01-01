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

NOTIFY pgrst, 'reload schema';

COMMIT;
