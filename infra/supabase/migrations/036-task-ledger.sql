BEGIN;

-- 任务台账：预占表记下能力类型、模型和结束时间，后台按它列任务、汇总用量。
-- 不存提示词、令牌原文、供应商地址和密钥。升级前的行没有这些信息，保持为空，不猜。
ALTER TABLE public.media_credit_reservations
  ADD COLUMN IF NOT EXISTS operation text,
  ADD COLUMN IF NOT EXISTS model_id text,
  ADD COLUMN IF NOT EXISTS model_label text,
  ADD COLUMN IF NOT EXISTS ended_at timestamptz;
ALTER TABLE public.media_credit_reservations DROP CONSTRAINT IF EXISTS media_credit_reservations_usage;
ALTER TABLE public.media_credit_reservations ADD CONSTRAINT media_credit_reservations_usage CHECK (
  num_nulls(operation, model_id, model_label) IN (0, 3)
  AND (operation IS NULL OR (
    operation IN ('text-to-image', 'reference-image', 'text-to-speech', 'speech-to-text', 'text-to-music', 'text-to-video')
    AND length(model_id) BETWEEN 1 AND 128 AND length(btrim(model_label)) BETWEEN 1 AND 80
  ))
);
ALTER TABLE public.media_credit_reservations DROP CONSTRAINT IF EXISTS media_credit_reservations_ended;
ALTER TABLE public.media_credit_reservations ADD CONSTRAINT media_credit_reservations_ended
  CHECK (ended_at IS NULL OR state <> 'reserved');
CREATE INDEX IF NOT EXISTS media_credit_reservations_created
  ON public.media_credit_reservations(created_at DESC, task_id);

-- 扣费、退回和直接封存都会离开 reserved，统一在这里记结束时间，结算函数不用改，旧版 API 结算的任务也有。
CREATE OR REPLACE FUNCTION media_private.mark_reservation_ended()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.ended_at := COALESCE(NEW.ended_at, pg_catalog.now());
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION media_private.mark_reservation_ended() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS media_reservation_ended ON public.media_credit_reservations;
CREATE TRIGGER media_reservation_ended BEFORE INSERT OR UPDATE OF state ON public.media_credit_reservations
  FOR EACH ROW WHEN (NEW.state <> 'reserved') EXECUTE FUNCTION media_private.mark_reservation_ended();

-- 已扣费的旧任务以流水时间为结束时间；已退回的旧任务没有记录过时间，保持为空。
UPDATE public.media_credit_reservations r SET ended_at = l.created_at
  FROM public.media_credit_ledger l
  WHERE r.state = 'charged' AND r.ended_at IS NULL AND l.source = 'generation' AND l.request_id = r.task_id;

-- 只补空值：同一任务重放时以第一次写入为准，不因为模型改名报冲突。
CREATE OR REPLACE FUNCTION media_private.describe_reservation(
  p_task uuid, p_operation text, p_model_id text, p_model_label text
) RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF pg_catalog.num_nulls(p_operation, p_model_id, p_model_label) NOT IN (0, 3) THEN
    RAISE EXCEPTION 'Invalid task description' USING ERRCODE = '22023';
  END IF;
  IF p_operation IS NOT NULL THEN
    UPDATE public.media_credit_reservations
      SET operation = p_operation, model_id = p_model_id, model_label = p_model_label
      WHERE task_id = p_task AND operation IS NULL;
  END IF;
  RETURN (
    SELECT pg_catalog.jsonb_build_object('state', state) FROM public.media_credit_reservations WHERE task_id = p_task
  );
END;
$$;
REVOKE ALL ON FUNCTION media_private.describe_reservation(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- 新版 API 用这两个。五个参数的 media_reserve_credits / media_abort_credits 不动，旧版 API 照常可用。
-- 三个描述参数可以同时为空：升级前接单、升级后才退回的任务没有这些信息。
CREATE OR REPLACE FUNCTION public.media_reserve_task(
  p_owner uuid, p_task uuid, p_cost integer, p_fingerprint text, p_token_hash text,
  p_operation text, p_model_id text, p_model_label text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.media_reserve_credits(p_owner, p_task, p_cost, p_fingerprint, p_token_hash);
  RETURN media_private.describe_reservation(p_task, p_operation, p_model_id, p_model_label);
END;
$$;
CREATE OR REPLACE FUNCTION public.media_abort_task(
  p_owner uuid, p_task uuid, p_cost integer, p_fingerprint text, p_token_hash text,
  p_operation text, p_model_id text, p_model_label text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.media_abort_credits(p_owner, p_task, p_cost, p_fingerprint, p_token_hash);
  RETURN media_private.describe_reservation(p_task, p_operation, p_model_id, p_model_label);
END;
$$;
REVOKE ALL ON FUNCTION public.media_reserve_task(uuid, uuid, integer, text, text, text, text, text),
  public.media_abort_task(uuid, uuid, integer, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.media_reserve_task(uuid, uuid, integer, text, text, text, text, text),
  public.media_abort_task(uuid, uuid, integer, text, text, text, text, text) TO service_role;

-- 列表和汇总共用一套筛选，两边的数字才对得上。时间按创建时间，左闭右开。
CREATE OR REPLACE FUNCTION media_private.check_task_filter(
  p_from timestamptz, p_to timestamptz, p_operation text, p_model text, p_state text, p_query text
) RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF p_query IS NULL OR length(p_query) > 254 OR length(p_model) > 128 OR p_from >= p_to
    OR p_state NOT IN ('reserved', 'charged', 'released')
    OR p_operation NOT IN
      ('text-to-image', 'reference-image', 'text-to-speech', 'speech-to-text', 'text-to-music', 'text-to-video') THEN
    RAISE EXCEPTION 'Invalid task query' USING ERRCODE = '22023';
  END IF;
END;
$$;
-- 故意写成不带 SET、不带 SECURITY DEFINER 的 SQL 函数：这样才会展开进外层查询，翻页能沿创建时间的索引取，
-- 不用先把全部任务读出来。名称都写全，只由下面两个函数以属主身份调用。p_query 要先去空格并转成小写。
CREATE OR REPLACE FUNCTION media_private.console_task_rows(
  p_from timestamptz, p_to timestamptz, p_operation text, p_model text, p_state text, p_query text
) RETURNS TABLE (
  id uuid, user_id uuid, email text, operation text, model_id text, model_label text,
  state text, credits integer, created_at timestamptz, ended_at timestamptz
) LANGUAGE sql STABLE AS $$
  SELECT r.task_id, r.user_id, u.email::text, r.operation, r.model_id, r.model_label,
    r.state, r.cost, r.created_at, r.ended_at
  FROM public.media_credit_reservations r LEFT JOIN auth.users u ON u.id = r.user_id
    AND u.id IN (SELECT a.id FROM media_private.console_accounts() a(id))
  WHERE (p_from IS NULL OR r.created_at >= p_from) AND (p_to IS NULL OR r.created_at < p_to)
    AND (p_operation IS NULL OR r.operation = p_operation)
    AND (p_model IS NULL OR r.model_id = p_model)
    AND (p_state IS NULL OR r.state = p_state)
    AND (p_query = '' OR position(p_query IN lower(COALESCE(u.email, ''))) > 0
      OR position(p_query IN r.user_id::text) > 0 OR r.task_id::text = p_query);
$$;
REVOKE ALL ON FUNCTION
  media_private.check_task_filter(timestamptz, timestamptz, text, text, text, text),
  media_private.console_task_rows(timestamptz, timestamptz, text, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.media_console_tasks(
  p_from timestamptz DEFAULT NULL, p_to timestamptz DEFAULT NULL, p_operation text DEFAULT NULL,
  p_model text DEFAULT NULL, p_state text DEFAULT NULL, p_query text DEFAULT '',
  p_page integer DEFAULT 1, p_limit integer DEFAULT 50
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query));
BEGIN
  PERFORM media_private.console_require_admin();
  PERFORM media_private.check_task_filter(p_from, p_to, p_operation, p_model, p_state, p_query);
  IF p_page IS NULL OR p_page NOT BETWEEN 1 AND 1000000 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid task query' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH page AS (
      SELECT r.id, r.user_id AS "userId", r.email, r.operation, r.model_id AS "modelId", r.model_label AS "modelLabel",
        r.state, r.credits, r.created_at AS "createdAt", r.ended_at AS "endedAt"
      FROM media_private.console_task_rows(p_from, p_to, p_operation, p_model, p_state, v_query) r
      ORDER BY r.created_at DESC, r.id LIMIT p_limit OFFSET (p_page - 1)::bigint * p_limit
    )
    SELECT pg_catalog.jsonb_build_object(
      'tasks', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(page) ORDER BY page."createdAt" DESC, page.id) FROM page
      ), '[]'::jsonb),
      'page', p_page, 'perPage', p_limit,
      'total', (
        SELECT count(*) FROM media_private.console_task_rows(p_from, p_to, p_operation, p_model, p_state, v_query)
      )
    )
  );
END;
$$;

-- 按天汇总时，一天从 p_timezone 的零点算起，页面传浏览器所在时区。credits 只算已扣的，冻结中的单列，不当成消费。
CREATE OR REPLACE FUNCTION public.media_console_usage(
  p_from timestamptz, p_to timestamptz, p_timezone text, p_operation text DEFAULT NULL,
  p_model text DEFAULT NULL, p_state text DEFAULT NULL, p_query text DEFAULT ''
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_query text := lower(btrim(p_query));
BEGIN
  PERFORM media_private.console_require_admin();
  PERFORM media_private.check_task_filter(p_from, p_to, p_operation, p_model, p_state, p_query);
  -- 最多 93 天，按当地日历算：夏令时结束那天有 25 小时，按小时数算会把刚好 93 天的范围拒掉。
  -- 「UTC+8」这种写法 PostgreSQL 会当成西八区，不收；认不出的时区由 AT TIME ZONE 自己报 22023。
  IF p_from IS NULL OR p_to IS NULL OR NOT isfinite(p_from) OR NOT isfinite(p_to)
    OR p_timezone IS NULL OR length(p_timezone) NOT BETWEEN 1 AND 64 OR p_timezone ~ '^[^/]*[+:-]' THEN
    RAISE EXCEPTION 'Invalid usage query' USING ERRCODE = '22023';
  END IF;
  IF (p_to AT TIME ZONE p_timezone) - (p_from AT TIME ZONE p_timezone) > interval '93 days' THEN
    RAISE EXCEPTION 'Invalid usage query' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH matching AS (
      SELECT m.*, (m.created_at AT TIME ZONE p_timezone)::date AS day
      FROM media_private.console_task_rows(p_from, p_to, p_operation, p_model, p_state, v_query) m
    ), grouped AS (
      SELECT m.day, m.operation, m.model_id AS "modelId",
        (pg_catalog.array_agg(m.model_label ORDER BY m.created_at DESC, m.id))[1] AS "modelLabel",
        count(*) AS tasks,
        count(*) FILTER (WHERE m.state = 'charged') AS charged,
        count(*) FILTER (WHERE m.state = 'released') AS released,
        count(*) FILTER (WHERE m.state = 'reserved') AS reserved,
        COALESCE(sum(m.credits) FILTER (WHERE m.state = 'charged'), 0) AS credits,
        COALESCE(sum(m.credits) FILTER (WHERE m.state = 'reserved'), 0) AS "reservedCredits"
      FROM matching m GROUP BY m.day, m.operation, m.model_id
    )
    SELECT pg_catalog.jsonb_build_object(
      'rows', COALESCE(pg_catalog.jsonb_agg(
        pg_catalog.to_jsonb(g) ORDER BY g.day DESC, g.credits DESC, g.operation, g."modelId"
      ), '[]'::jsonb),
      'totals', pg_catalog.jsonb_build_object(
        'tasks', COALESCE(sum(g.tasks), 0), 'charged', COALESCE(sum(g.charged), 0),
        'released', COALESCE(sum(g.released), 0), 'reserved', COALESCE(sum(g.reserved), 0),
        'credits', COALESCE(sum(g.credits), 0), 'reservedCredits', COALESCE(sum(g."reservedCredits"), 0)
      )
    ) FROM grouped g
  );
END;
$$;
REVOKE ALL ON FUNCTION
  public.media_console_tasks(timestamptz, timestamptz, text, text, text, text, integer, integer),
  public.media_console_usage(timestamptz, timestamptz, text, text, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.media_console_tasks(timestamptz, timestamptz, text, text, text, text, integer, integer),
  public.media_console_usage(timestamptz, timestamptz, text, text, text, text, text)
  TO authenticated;

-- 流水原因按能力类型写，不再一律写成图片生成；回执去掉请求摘要和令牌摘要。签名不变，已有授权照旧。
CREATE OR REPLACE FUNCTION public.media_settle_credits(p_task uuid, p_received boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_hold public.media_credit_reservations; v_balance integer; v_state text;
BEGIN
  IF p_task IS NULL OR p_received IS NULL THEN RAISE EXCEPTION 'Invalid settlement' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_hold FROM public.media_credit_reservations WHERE task_id = p_task FOR UPDATE;
  IF v_hold.task_id IS NULL THEN RAISE EXCEPTION 'Task not found' USING ERRCODE = 'PT404'; END IF;
  v_state := CASE WHEN p_received THEN 'charged' ELSE 'released' END;
  IF v_hold.state = v_state THEN RETURN pg_catalog.to_jsonb(v_hold) - 'fingerprint' - 'token_hash'; END IF;
  IF v_hold.state <> 'reserved' THEN RAISE EXCEPTION 'Task settlement conflict' USING ERRCODE = 'PT409'; END IF;
  UPDATE public.media_credit_accounts SET reserved = reserved - v_hold.cost,
    balance = balance - CASE WHEN p_received THEN v_hold.cost ELSE 0 END
    WHERE user_id = v_hold.user_id RETURNING balance INTO v_balance;
  IF p_received THEN
    INSERT INTO public.media_credit_ledger(user_id, actor_id, delta, balance_after, reason, source, request_id)
      VALUES (v_hold.user_id, v_hold.user_id, -v_hold.cost, v_balance, CASE v_hold.operation
        WHEN 'text-to-speech' THEN '语音合成' WHEN 'speech-to-text' THEN '语音识别'
        WHEN 'text-to-music' THEN '音乐生成' WHEN 'text-to-video' THEN '视频生成'
        ELSE '图片生成' END, 'generation', p_task);
  END IF;
  UPDATE public.media_credit_reservations SET state = v_state WHERE task_id = p_task RETURNING * INTO v_hold;
  RETURN pg_catalog.to_jsonb(v_hold) - 'fingerprint' - 'token_hash';
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
