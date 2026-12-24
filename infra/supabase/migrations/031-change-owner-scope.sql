BEGIN;

-- 变更历史与变更通知按工作区所有者开放，与业务表、变更日志的 RLS 同一口径。
-- 两个函数覆盖平台参考 SQL（docker/sql 的 02、04）里的默认实现：重放 02 或 04 之后，要接着重放本文件。

-- 历史按每条记录当时的行判定，行可能已经删除，不能靠业务表的 RLS。没有列在这里的实体一律读不到历史，
-- 新增同步实体时要在这里写明规则。
CREATE OR REPLACE FUNCTION public.rx_caller_can_edit(p_namespace text, p_entity text, p_row jsonb)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE
    WHEN p_namespace <> 'public' THEN false
    WHEN p_entity = 'MediaSyncRecord'
      THEN media_private.owns_workspace(media_private.change_workspace(p_row, NULL))
    WHEN p_entity IN ('MediaPromptTemplate', 'MediaProviderPolicy', 'MediaPlatformModel')
      THEN public.media_admin_authorized()
        AND media_private.owns_workspace(media_private.change_workspace(p_row, NULL))
    ELSE false
  END;
$$;
REVOKE ALL ON FUNCTION public.rx_caller_can_edit(text, text, jsonb) FROM PUBLIC, anon, authenticated;

-- 通知只列出哪些行变了，不带正文。未分区的记录发到写入者自己的频道：RLS 只让账号写自己的工作区，
-- 写入者就是所有者，同一账号的其他设备也订阅这个频道。没有登录身份的写入（服务端、数据库命令）不发通知，
-- 设备下次拉取时会取到。分区记录照旧发到它所在的分区。
-- 客户端固定会加入 rx:changes，所以不收回它的加入权限，只是不再往里发送。
CREATE OR REPLACE FUNCTION public.rx_change_broadcast()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_batch jsonb;
  v_topic text;
BEGIN
  IF pg_catalog.to_regprocedure('realtime.send(jsonb, text, text, boolean)') IS NULL THEN
    RETURN NULL;
  END IF;

  FOR v_batch, v_topic IN
    SELECT
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'namespace', numbered.namespace,
          'entity', numbered.entity,
          'entityId', numbered."entityId",
          'type', numbered.type,
          'branchId', numbered."branchId",
          'clientId', numbered."clientId",
          'createdAt', numbered."createdAt",
          'bucket', numbered.bucket
        )
        ORDER BY numbered.id
      ),
      'rx:changes:bucket:' || numbered.scope
    FROM (
      SELECT scoped.*,
        (pg_catalog.row_number() OVER (PARTITION BY scoped.scope ORDER BY scoped.id) - 1) / 200 AS batch
      FROM (
        SELECT inserted.*, COALESCE(inserted.bucket, 'user:' || auth.uid()::text) AS scope FROM inserted
      ) AS scoped
      WHERE scoped.scope IS NOT NULL
    ) AS numbered
    GROUP BY numbered.scope, numbered.batch
    ORDER BY numbered.scope, numbered.batch
  LOOP
    PERFORM realtime.send(pg_catalog.jsonb_build_object('changes', v_batch), 'changes', v_topic, true);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.rx_change_broadcast() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
