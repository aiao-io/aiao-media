BEGIN;

-- 图片并发上限（MEDIA-US-212）。图片生成好以后要等设备取回才结算，这段时间状态仍是 reserved，所以另记生成有没有结束。
-- true 是图片正在生成，false 是已经结束。空值不占名额：不是图片，或者是旧版 API 接的单，看不出有没有结束。
ALTER TABLE public.media_credit_reservations ADD COLUMN IF NOT EXISTS generating boolean;
CREATE INDEX IF NOT EXISTS media_credit_reservations_generating
  ON public.media_credit_reservations(user_id) WHERE generating AND state = 'reserved';

-- 整个部署一行，默认值只写在这里。修订号为 0 表示从来没有改过。
-- updated_by 不设外键：运维命令写全零标识，删除账号也不该影响它。
CREATE TABLE IF NOT EXISTS media_private.generation_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  image_limit integer NOT NULL DEFAULT 3 CHECK (image_limit BETWEEN 1 AND 10),
  revision bigint NOT NULL DEFAULT 0,
  updated_at timestamptz,
  updated_by uuid
);
INSERT INTO media_private.generation_settings DEFAULT VALUES ON CONFLICT DO NOTHING;
ALTER TABLE media_private.generation_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON media_private.generation_settings FROM PUBLIC, anon, authenticated, service_role;

-- 新版 API 用这个预占。media_reserve_task 不动，已经发布的 API 照常可用。
-- 先预占再数：积分不足会先报出来；超过上限时整笔回滚，不留预占和记录，同一个标识以后还能提交。
-- 预占已经锁住这个账号的积分行，同一账号的预占排队执行，后一笔数得到前一笔。
CREATE OR REPLACE FUNCTION public.media_reserve_generation(
  p_owner uuid, p_task uuid, p_cost integer, p_fingerprint text, p_token_hash text,
  p_operation text, p_model_id text, p_model_label text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_known boolean;
  v_result jsonb;
BEGIN
  IF p_task IS NULL OR p_operation IS NULL THEN
    RAISE EXCEPTION 'Invalid generation request' USING ERRCODE = '22023';
  END IF;
  -- 和 media_reserve_credits 同一把锁：先拿到，再看是不是重新提交
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_task::text, 12));
  v_known := EXISTS (SELECT 1 FROM public.media_credit_reservations WHERE task_id = p_task);
  v_result := public.media_reserve_task(
    p_owner, p_task, p_cost, p_fingerprint, p_token_hash, p_operation, p_model_id, p_model_label
  );
  IF v_known OR p_operation NOT IN ('text-to-image', 'reference-image') THEN RETURN v_result; END IF;

  UPDATE public.media_credit_reservations SET generating = true WHERE task_id = p_task;
  -- 任务最长保留 24 小时，更久的只可能是任务数据丢了，不再数。读不到上限时也拒绝，不当成不限制
  IF ((
    SELECT count(*) FROM public.media_credit_reservations
    WHERE user_id = p_owner AND generating AND state = 'reserved'
      AND created_at > pg_catalog.now() - interval '24 hours'
  ) <= (SELECT image_limit FROM media_private.generation_settings)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Image limit reached' USING ERRCODE = 'PT429';
  END IF;
  RETURN v_result;
END;
$$;

-- 图片已经生成好，或者确定等不到结果。只让出名额，不动积分和状态，可以重复调用。
CREATE OR REPLACE FUNCTION public.media_finish_generation(p_task uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_state text;
BEGIN
  IF p_task IS NULL THEN
    RAISE EXCEPTION 'Invalid generation request' USING ERRCODE = '22023';
  END IF;
  UPDATE public.media_credit_reservations SET generating = false WHERE task_id = p_task AND generating;
  SELECT state INTO v_state FROM public.media_credit_reservations WHERE task_id = p_task;
  IF v_state IS NULL THEN
    RAISE EXCEPTION 'Task not found' USING ERRCODE = 'PT404';
  END IF;
  RETURN pg_catalog.jsonb_build_object('state', v_state);
END;
$$;

-- API 核对登录以后读，随 /api/credits 告诉本人。
CREATE OR REPLACE FUNCTION public.media_generation_limits()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object('imageLimit', image_limit) FROM media_private.generation_settings;
$$;

REVOKE ALL ON FUNCTION
  public.media_reserve_generation(uuid, uuid, integer, text, text, text, text, text),
  public.media_finish_generation(uuid), public.media_generation_limits()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.media_reserve_generation(uuid, uuid, integer, text, text, text, text, text),
  public.media_finish_generation(uuid), public.media_generation_limits()
  TO service_role;

-- 后台页面看到的样子。
CREATE OR REPLACE FUNCTION media_private.console_generation_settings()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_build_object(
    'imageLimit', image_limit, 'revision', revision, 'updatedAt', updated_at, 'updatedBy', updated_by,
    'people', media_private.console_people(ARRAY[updated_by])
  ) FROM media_private.generation_settings;
$$;

-- 后台和运维命令共用的写入。p_revision 为空表示不核对修订号，只有运维命令这样用。
CREATE OR REPLACE FUNCTION media_private.console_write_image_limit(
  p_actor uuid, p_image_limit integer, p_revision bigint, p_request_id uuid
) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_settings media_private.generation_settings;
  v_receipt public.media_admin_audit;
BEGIN
  IF p_image_limit IS NULL OR p_image_limit NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'Image limit must be between 1 and 10' USING ERRCODE = '22023', DETAIL = 'image_limit_invalid';
  END IF;
  -- 先锁住这一行再查回执：同一个请求重试时，后到的那次看得到前一次的结果，不会误报成被别人改过
  SELECT * INTO STRICT v_settings FROM media_private.generation_settings FOR UPDATE;
  SELECT * INTO v_receipt FROM public.media_admin_audit WHERE actor_id = p_actor AND request_id = p_request_id;
  IF v_receipt.id IS NOT NULL THEN
    IF v_receipt.action <> 'generation-settings'
      OR (v_receipt.after_data->>'imageLimit')::integer IS DISTINCT FROM p_image_limit
      OR (v_receipt.before_data->>'revision')::bigint IS DISTINCT FROM p_revision THEN
      RAISE EXCEPTION 'Operation ID reused' USING ERRCODE = 'PT409', DETAIL = 'request_reused';
    END IF;
    RETURN;
  END IF;
  IF p_revision <> v_settings.revision THEN
    RAISE EXCEPTION 'Settings changed' USING ERRCODE = 'PT409', DETAIL = 'revision_conflict';
  END IF;
  -- 只有一行也要写 WHERE：Supabase 的网关账号带着 safeupdate，不带条件的修改一律报错
  UPDATE media_private.generation_settings
    SET image_limit = p_image_limit, revision = revision + 1, updated_at = pg_catalog.now(), updated_by = p_actor
    WHERE singleton;
  INSERT INTO public.media_admin_audit(actor_id, action, target_id, request_id, before_data, after_data)
    VALUES (p_actor, 'generation-settings', 'default', p_request_id,
      pg_catalog.jsonb_build_object('imageLimit', v_settings.image_limit, 'revision', v_settings.revision),
      pg_catalog.jsonb_build_object('imageLimit', p_image_limit, 'revision', v_settings.revision + 1));
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_generation_settings()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  RETURN media_private.console_generation_settings();
END;
$$;

CREATE OR REPLACE FUNCTION public.media_console_set_image_limit(
  p_image_limit integer, p_revision bigint, p_request_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_require_admin();
  IF p_revision IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'Invalid settings operation' USING ERRCODE = '22023', DETAIL = 'request_invalid';
  END IF;
  PERFORM media_private.console_write_image_limit(auth.uid(), p_image_limit, p_revision, p_request_id);
  RETURN media_private.console_generation_settings();
END;
$$;

-- 没有管理端的部署由数据库属主执行：SELECT media_private.set_image_limit(2);
CREATE OR REPLACE FUNCTION media_private.set_image_limit(p_image_limit integer)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM media_private.console_write_image_limit(
    '00000000-0000-0000-0000-000000000000', p_image_limit, NULL, pg_catalog.gen_random_uuid()
  );
  RETURN media_private.console_generation_settings();
END;
$$;

REVOKE ALL ON FUNCTION media_private.console_generation_settings(),
  media_private.console_write_image_limit(uuid, integer, bigint, uuid), media_private.set_image_limit(integer),
  public.media_console_generation_settings(), public.media_console_set_image_limit(integer, bigint, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.media_console_generation_settings(),
  public.media_console_set_image_limit(integer, bigint, uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
