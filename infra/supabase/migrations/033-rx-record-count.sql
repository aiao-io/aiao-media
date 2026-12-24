BEGIN;

-- 平台 0.0.31 的服务端声明 pullRecordCount：待拉数把同一次事务里的多行变更算成一条，
-- 变更通知要带上事务编号，客户端实时累加的数才和重新统计的一致。
-- 只在 031 的同名函数上加这一个字段，频道规则不变。重放平台 SQL 02 或 04 之后，要接着重放 003、031 与本文件。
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
          'bucket', numbered.bucket,
          'transactionId', numbered."transactionId"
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
