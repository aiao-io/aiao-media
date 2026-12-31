BEGIN;

-- 能力发布单独启用、单独停用，提示词模板不受影响。登记实体、合并记录、设密钥都不改变用户看到的内容，
-- 直到部署的人执行启用命令。都只能用数据库属主执行。

-- 启用前后的对照，不改任何数据：现在公开多少、改由合并发布以后有多少、哪些会因为缺密钥不出现、哪些发布不了。
CREATE OR REPLACE FUNCTION media_private.workbench_capability_state()
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
  v_workbench media_private.workbench;
BEGIN
  SELECT * INTO v_workbench FROM media_private.workbench;
  IF NOT FOUND THEN
    RAISE EXCEPTION '还没有启用的工作台，先运行初始化' USING ERRCODE = '55000';
  END IF;
  RETURN (
    WITH entries AS (
      SELECT e.*, c.connection_id IS NOT NULL AS configured
      FROM media_private.trunk_entries(v_workbench.team_id, v_workbench.app_id) e
        LEFT JOIN media_private.provider_credentials c ON c.connection_id = e.connection_id
    )
    SELECT pg_catalog.jsonb_build_object(
      'enabled', 'platform-configuration' = ANY (v_workbench.kinds),
      'missingEntities', (
        SELECT coalesce(pg_catalog.jsonb_agg(n.entity ORDER BY n.i), '[]') FROM pg_catalog.unnest(ARRAY['ProviderConnection',
          'ImageModel', 'ImageModelOption', 'MediaCapability', 'CapabilityVoice']) WITH ORDINALITY AS n(entity, i)
        WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_workbench.manifest->'entities') m(item)
          WHERE m.item->>'namespace' = 'media' AND m.item->>'entity' = n.entity)
      ),
      'current', (
        SELECT pg_catalog.jsonb_build_object('models', coalesce(pg_catalog.max(pg_catalog.jsonb_array_length(c.models)), 0),
          'capabilities', coalesce(pg_catalog.max(pg_catalog.jsonb_array_length(c.capabilities)), 0))
        FROM public.media_platform_configuration c
      ),
      'trunk', (
        SELECT pg_catalog.jsonb_build_object(
          'models', pg_catalog.count(*) FILTER (WHERE e.kind = 'image-model'),
          'capabilities', pg_catalog.count(*) FILTER (WHERE e.kind = 'media-capability'))
        FROM entries e WHERE e.configured AND e.code IS NULL
      ),
      'waiting', (
        SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('kind', e.kind, 'name', e.name, 'key', e.key,
          'connection', (SELECT r.fields->>'name' FROM rx_team.records r WHERE r.team_id = v_workbench.team_id
            AND r.app_id = v_workbench.app_id AND r.namespace = 'media' AND r.entity = 'ProviderConnection'
            AND r.entity_id = e.connection_id)) ORDER BY e.kind, e.place), '[]')
        FROM entries e WHERE NOT e.configured AND e.code IS NULL
      ),
      'problems', (
        SELECT coalesce(pg_catalog.jsonb_agg(p.message ORDER BY p.part, p.kind, p.problem_rank, p.place), '[]') FROM (
          SELECT 1 AS part, e.kind, e.problem_rank, e.place, e.message FROM entries e WHERE e.code IS NOT NULL
          UNION ALL
          SELECT 2, NULL, NULL, d.place, d.message
          FROM media_private.trunk_duplicate_keys(v_workbench.team_id, v_workbench.app_id)
            WITH ORDINALITY AS d(record_id, message, place)
          UNION ALL
          SELECT 3, NULL, NULL, a.place, a.message
          FROM media_private.provider_address_problems(v_workbench.team_id, v_workbench.app_id)
            WITH ORDINALITY AS a(used, message, place) WHERE a.used
        ) p
      )
    )
  );
END;
$$;

-- 启用：原来的配置整份备份，从主干发布，停掉旧的写入，都在一个事务里。已经启用时什么都不做，备份也不会被盖掉。
-- 主干什么都发布不了、线上却有内容时拒绝，除非明确说可以清空。返回启用之前的对照。
CREATE OR REPLACE FUNCTION media_private.workbench_enable_capabilities(p_allow_empty boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_workbench media_private.workbench;
  v_state jsonb;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-platform-configuration', 0));
  v_state := media_private.workbench_capability_state();
  IF (v_state->>'enabled')::boolean THEN
    RETURN v_state;
  END IF;
  IF v_state->'missingEntities' <> '[]' THEN
    RAISE EXCEPTION '工作台还没有登记这些实体：%。先运行 register-schema', (
      SELECT pg_catalog.string_agg(e, '、') FROM pg_catalog.jsonb_array_elements_text(v_state->'missingEntities') e
    ) USING ERRCODE = '55000';
  END IF;
  IF v_state->'problems' <> '[]' THEN
    RAISE EXCEPTION '主干上有发布不了的内容：%', v_state->'problems'->>0 USING ERRCODE = '55000';
  END IF;
  IF NOT p_allow_empty AND v_state->'trunk' = '{"models": 0, "capabilities": 0}'
    AND v_state->'current' <> '{"models": 0, "capabilities": 0}' THEN
    RAISE EXCEPTION '主干上没有能发布的模型和能力，启用会把线上现有的全部撤下' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_workbench FROM media_private.workbench;
  INSERT INTO media_private.platform_configuration_backup (revision, models, capabilities, updated_at, updated_by)
    SELECT coalesce(c.revision, 0), coalesce(c.models, '[]'), coalesce(c.capabilities, '[]'), c.updated_at, c.updated_by
    FROM (SELECT 1) one LEFT JOIN public.media_platform_configuration c ON c.id = 'default';
  -- 内容没变也加修订号：旧页面正排在这把锁后面的保存已经过了权限检查，只有修订号对不上才写不进来
  INSERT INTO public.media_platform_configuration AS c (id, revision, models, capabilities) VALUES ('default', 1, '[]', '[]')
    ON CONFLICT (id) DO UPDATE SET revision = c.revision + 1, last_request_id = NULL, last_fingerprint = NULL;
  UPDATE media_private.workbench w SET kinds = w.kinds || ARRAY['platform-configuration'];
  PERFORM media_private.publish_capabilities(v_workbench.team_id, v_workbench.app_id);
  PERFORM media_private.workbench_stop_write();
  RETURN v_state;
END;
$$;

-- 停用：把备份写回去，旧页面和旧函数恢复可写。没启用时什么都不做，可以重复执行。
-- 主干上的记录、供应商密钥和修订号都留着，重新启用时接着用。返回这一次有没有停用。
CREATE OR REPLACE FUNCTION media_private.workbench_disable_capabilities()
RETURNS boolean LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_backup media_private.platform_configuration_backup;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-platform-configuration', 0));
  UPDATE media_private.workbench w SET kinds = pg_catalog.array_remove(w.kinds, 'platform-configuration')
    WHERE 'platform-configuration' = ANY (w.kinds);
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  DELETE FROM media_private.platform_configuration_backup RETURNING * INTO v_backup;
  IF NOT FOUND THEN
    RAISE EXCEPTION '找不到启用能力发布时存的备份，没有停用' USING ERRCODE = '55000';
  END IF;
  -- 修订号接着往上加：浏览器和旧页面靠它看出内容换过了
  UPDATE public.media_platform_configuration c SET models = v_backup.models, capabilities = v_backup.capabilities,
    revision = greatest(c.revision, v_backup.revision) + 1, last_request_id = NULL, last_fingerprint = NULL,
    updated_at = coalesce(v_backup.updated_at, pg_catalog.now()),
    updated_by = (SELECT u.id FROM auth.users u WHERE u.id = v_backup.updated_by)
    WHERE c.id = 'default';
  PERFORM media_private.workbench_resume_capability_write();
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION media_private.workbench_capability_state(), media_private.workbench_enable_capabilities(boolean),
  media_private.workbench_disable_capabilities() FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
