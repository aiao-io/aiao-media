BEGIN;

-- 平台 SQL 随 @aiao/* 升到 0.1.0：变更日志改由服务端照真正落库的行写，已部署的库要照业务表把旧日志重做一次。
-- 新装的库没有旧日志，本文件只核对，不改数据。已部署的库按这个次序在一个事务里执行，换了次序结果就不对：
--   rx-sync-access-upgrade、02、04 → 产品的覆盖 003、031、033 → 本文件 → rx-change-log-rebuild（重做日志）→ rx-change-grants → 003。
-- 003 放两遍：里面的函数和策略要在重做之前，对日志表收紧的授权要在生产权限脚本之后。
-- 补齐表和列的脚本（@aiao/supabase-sql 的 entityTablesSql()）这里用不上：同步的几张表，实体声明的列都有，也都登记过。

-- 1. 日志里有读不出引用了哪张图的历史时，那件作品的图不能从云端删（image_delete_review 的 unknownHistory）。
-- 重做以后日志只剩每条记录现在的样子，这个依据就没有了：先把这些作品现有的图都记成仍被旧版本引用。
INSERT INTO media_private.image_references (workspace_id, source_id, sha256, kind, reference_id, file_id)
SELECT DISTINCT ON (f."workspaceId", f."sourceId", f.sha256, r.id)
  f."workspaceId", f."sourceId", f.sha256, 'retained', r.id::text, f.id
FROM public.media_file_records f
JOIN public.media_sync_records r ON r."workspaceId" = f."workspaceId" AND r.kind = 'work' AND r."sourceId" = f."sourceId"
WHERE EXISTS (
  SELECT 1 FROM public.rx_change c
  WHERE c.namespace = 'public' AND c.entity = 'MediaSyncRecord' AND c."branchId" = 'main' AND c."entityId" = r.id::text
    AND (NOT c."snapshotComplete"
      OR (NULLIF(c."beforeData", 'null'::jsonb) IS NULL AND NULLIF(c."afterData", 'null'::jsonb) IS NULL)
      OR (NULLIF(c."beforeData", 'null'::jsonb) IS NOT NULL AND media_private.image_payload_hash(c."beforeData"->>'payload') IS NULL)
      OR (NULLIF(c."afterData", 'null'::jsonb) IS NOT NULL AND media_private.image_payload_hash(c."afterData"->>'payload') IS NULL))
)
ORDER BY f."workspaceId", f."sourceId", f.sha256, r.id, f.deleted, f."createdAt" DESC, f.id
ON CONFLICT DO NOTHING;

-- 2. 没有分区的表，日志默认所有登录用户都读得到，重做会把每一行写进去，所以平台的脚本见到限制了谁能读的表就停下来等人确认。
-- 媒体的四张表都是这样，日志上各有一条同样范围的限制（003 和 023 的两条 RESTRICTIVE 策略）。限制都在、也没有别的表登记同步，才替人确认；
-- 只在这个事务里有效。登记了别的表的，由执行的人看过以后自己确认：执行前先 SET rx.change_log_confirmed = 'on'。
DO $confirm$
DECLARE
  c_synced constant text[] := ARRAY['public.media_sync_records', 'public.media_prompt_templates', 'public.media_provider_policies',
    'public.media_platform_models'];
  c_restrictions constant text[] := ARRAY['media_sync_record_scope', 'media_config_changes_scope'];
  v_missing text;
  v_tables text;
BEGIN
  SELECT pg_catalog.string_agg(r.name, '、' ORDER BY r.name) INTO v_missing
    FROM pg_catalog.unnest(c_restrictions) AS r(name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = 'public.rx_change'::regclass
      AND p.polname = r.name AND p.polcmd = 'r' AND NOT p.polpermissive);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '变更日志上缺少限制读取范围的策略：%。先补上再升级，否则别的账号会读到日志里的内容', v_missing
      USING ERRCODE = '55000';
  END IF;
  IF COALESCE(pg_catalog.current_setting('rx.change_log_confirmed', true), '') = 'on' THEN
    RETURN;
  END IF;
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I', n.nspname, c.relname), '、' ORDER BY n.nspname, c.relname) INTO v_tables
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE t.tgfoid = 'public.rx_log_change_trigger()'::regprocedure AND t.tgparentid = 0
      AND pg_catalog.format('%I.%I', n.nspname, c.relname) <> ALL (c_synced);
  IF v_tables IS NOT NULL THEN
    RAISE EXCEPTION '这些表不是媒体的，也登记了同步：%。重做日志会把它们的每一行写进登录用户读得到的日志，先确认谁能读再升级', v_tables
      USING ERRCODE = '55000', HINT = '看过、日志上有同样限制的，执行前先 SET rx.change_log_confirmed = ''on''';
  END IF;
  PERFORM pg_catalog.set_config('rx.change_log_confirmed', 'on', true);
END
$confirm$;

NOTIFY pgrst, 'reload schema';

COMMIT;
