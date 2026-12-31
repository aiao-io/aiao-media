BEGIN;

-- 合并即发布，能力部分：把主干上公开的图片模型和音视频能力写进平台配置，接口读到的格式不变。
-- 由 40 的发布函数在同一个事务、同一把锁里调用，只有 workbench.kinds 登记了 platform-configuration 才会走到。
-- 规则以 packages/domain 的 platform-catalog 为准，用例拿同一批样例核对。

-- 主干上全部公开的条目，按目录里的先后。code 不为空就不能发布，message 说清是哪条、什么原因，不带地址和密钥。
-- 内部的条目不看，没填完也不影响发布；缺密钥的条目一样要合格、一样算进数量上限。
-- problem_rank 是几类问题的先后：自己的问题、标识重复、超过上限。
CREATE OR REPLACE FUNCTION media_private.trunk_entries(p_team_id text, p_app_id text)
RETURNS TABLE (kind text, place bigint, record_id text, name text, key text, connection_id text, entry jsonb,
  problem_rank integer, code text, message text)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH records AS MATERIALIZED (
    SELECT r.entity, r.entity_id AS id, r.fields,
      CASE WHEN pg_catalog.jsonb_typeof(r.fields->'position') = 'number' THEN (r.fields->>'position')::numeric END AS position
    FROM rx_team.records r
    WHERE r.team_id = p_team_id AND r.app_id = p_app_id AND r.namespace = 'media'
      AND r.entity IN ('ProviderConnection', 'ImageModel', 'ImageModelOption', 'MediaCapability', 'CapabilityVoice')
  ), children AS (
    SELECT r.entity, coalesce(r.fields->>'modelId', r.fields->>'capabilityId') AS parent_id,
      pg_catalog.jsonb_agg(r.fields ORDER BY r.position NULLS LAST, r.id COLLATE "C") AS items
    FROM records r WHERE r.entity IN ('ImageModelOption', 'CapabilityVoice') GROUP BY 1, 2
  ), entries AS (
    SELECT k.kind, k.label, k.most, r.id, r.fields, coalesce(c.items, '[]') AS children,
      r.fields->>k.key_field AS key, r.fields->>'connectionId' AS connection_id,
      -- 名称空着时用标识，标识也没有就用记录标识，总要指得出是哪条
      k.label || '「' || coalesce(f.v->>'name', f.v->>k.key_field, r.id) || '」' AS title,
      pg_catalog.row_number() OVER (PARTITION BY k.kind ORDER BY r.position NULLS LAST, r.id COLLATE "C") AS place,
      pg_catalog.count(*) OVER (PARTITION BY k.kind) AS total,
      -- 同一个标识里排在最前面的那条
      pg_catalog.row_number() OVER same_key AS copy, pg_catalog.first_value(r.fields->>'name') OVER same_key AS first_name
    FROM (VALUES
        ('image-model', 'ImageModel', 'ImageModelOption', 'key', '图片模型', 20),
        ('media-capability', 'MediaCapability', 'CapabilityVoice', 'modelKey', '音视频能力', 200)
      ) AS k(kind, entity, child, key_field, label, most)
      JOIN records r ON r.entity = k.entity
      LEFT JOIN children c ON c.entity = k.child AND c.parent_id = r.id
      CROSS JOIN LATERAL (SELECT media_private.filled_fields(r.fields) AS v) f
    WHERE r.fields->'visibility' = '"public"'
    WINDOW same_key AS (PARTITION BY k.kind, r.fields->>k.key_field ORDER BY r.position NULLS LAST, r.id COLLATE "C")
  )
  SELECT e.kind, e.place, e.id, e.fields->>'name', e.key, e.connection_id,
    CASE WHEN p.code IS NOT NULL THEN NULL
      WHEN e.kind = 'image-model' THEN media_private.image_model_entry(e.fields, e.children)
      ELSE media_private.capability_entry(e.fields, e.children) END,
    p.rank, p.code, p.message
  FROM entries e
    CROSS JOIN LATERAL (SELECT CASE e.kind WHEN 'image-model' THEN (media_private.image_model_problem(e.fields)).reason
      ELSE (media_private.capability_problem(e.fields)).reason END AS reason) own
    -- 记录自己合格了才看子记录：有没有、用不用得到，要看它的协议和类型
    LEFT JOIN LATERAL media_private.children_problem(e.kind, e.fields, e.children) child ON own.reason IS NULL
    CROSS JOIN LATERAL (
      SELECT * FROM (VALUES
        (1, 1, own.reason IS NOT NULL, 'invalid-field', e.title || '：' || own.reason),
        (2, 1, NOT EXISTS (SELECT 1 FROM records r WHERE r.entity = 'ProviderConnection' AND r.id = e.connection_id),
          'missing-connection', e.title || '用的供应商连接已经不在了，请重新选'),
        (3, 1, child.code IS NOT NULL, child.code, e.title || child.reason),
        -- 能力靠另存的公开标识区分，模型标识可以相同；图片模型公开的就是标识，不能重复
        (4, 2, e.kind = 'image-model' AND e.copy > 1, 'duplicate-key', e.title || '的标识和「' || e.first_name || '」重复'),
        (5, 3, e.place = e.most + 1, 'too-many-public',
          '公开的' || e.label || '最多 ' || e.most || ' 个，现在有 ' || e.total || ' 个'),
        (6, 4, true, NULL, NULL)
      ) AS rule(n, rank, broken, code, message) WHERE rule.broken ORDER BY rule.n LIMIT 1
    ) p;
$$;

-- 连接和图片模型的标识在整份主干上只能用一次，内部的也算；音视频能力的模型标识可以相同。
-- 两个都公开的由 trunk_entries 报，这里只报不公开的那条，和公开的重复时线上那条不用改。
-- 两条分支各建一条、先后合并时，每边看自己都没有重复，只有这里看得到整份主干。
CREATE OR REPLACE FUNCTION media_private.trunk_duplicate_keys(p_team_id text, p_app_id text)
RETURNS TABLE (record_id text, message text) LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT d.id, d.label || '「' || d.name || '」的标识和「' || d.first_name || '」重复' FROM (
    SELECT r.entity_id AS id, k.label, r.fields->>'name' AS name, r.fields->'visibility' = '"public"' AS public,
      pg_catalog.row_number() OVER same_key AS copy, pg_catalog.first_value(r.fields->>'name') OVER same_key AS first_name
    FROM (VALUES ('ProviderConnection', '供应商连接'), ('ImageModel', '图片模型')) AS k(entity, label)
      JOIN rx_team.records r ON r.team_id = p_team_id AND r.app_id = p_app_id AND r.namespace = 'media' AND r.entity = k.entity
    WINDOW same_key AS (PARTITION BY r.entity, r.fields->>'key'
      ORDER BY (r.fields->'visibility' = '"public"') IS TRUE DESC, r.entity_id COLLATE "C")
  ) d WHERE d.copy > 1 AND d.public IS NOT TRUE ORDER BY d.label, d.id COLLATE "C";
$$;

-- 主干上地址不合格的连接，都是规则收紧以前存下的；写进目录会让整份目录读不出来。
-- used 表示有公开的条目在用它。说明里写连接的名称，不带地址。
CREATE OR REPLACE FUNCTION media_private.provider_address_problems(p_team_id text, p_app_id text)
RETURNS TABLE (used boolean, message text) LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (
      SELECT 1 FROM rx_team.records e WHERE e.team_id = p_team_id AND e.app_id = p_app_id AND e.namespace = 'media'
        AND e.entity IN ('ImageModel', 'MediaCapability') AND e.fields->'visibility' = '"public"'
        AND e.fields->>'connectionId' = r.entity_id
    ), '供应商连接「' || coalesce(r.fields->>'name', r.fields->>'key', r.entity_id)
      || '」的地址不合格，请管理员在「供应商密钥」页换成 https 的公网域名，不能是 IP、内网名，也不能带端口'
  FROM rx_team.records r JOIN media_private.provider_credentials c ON c.connection_id = r.entity_id
  WHERE r.team_id = p_team_id AND r.app_id = p_app_id AND r.namespace = 'media' AND r.entity = 'ProviderConnection'
    AND NOT media_private.provider_base_url_ok(c.base_url)
  ORDER BY r.fields->>'name', r.entity_id COLLATE "C";
$$;

-- 整份目录重算一遍，和现在的配置比对，变了才写。缺密钥的条目不出现，不影响其余的。
-- 修订号：条目有任何变化就加一，换密钥、下线后再上线也算；公开标识第一次发布时生成，以后不变。
CREATE OR REPLACE FUNCTION media_private.publish_capabilities(p_team_id text, p_app_id text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_current public.media_platform_configuration;
  v_row record;
  v_entry jsonb;
  v_live boolean;
  v_models jsonb := '[]';
  v_capabilities jsonb := '[]';
  v_waiting integer := 0;
  v_duplicate text;
BEGIN
  SELECT d.message INTO v_duplicate FROM media_private.trunk_duplicate_keys(p_team_id, p_app_id) d LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '%', v_duplicate USING ERRCODE = 'ZA001', DETAIL = 'duplicate-key';
  END IF;
  SELECT * INTO v_current FROM public.media_platform_configuration c WHERE c.id = 'default' FOR UPDATE;
  FOR v_row IN
    SELECT e.*, k.key AS instance_key, i.public_id, i.revision, c.connection_id IS NOT NULL AS configured, c.base_url, c.api_key
    FROM media_private.trunk_entries(p_team_id, p_app_id) e
      LEFT JOIN media_private.provider_credentials c ON c.connection_id = e.connection_id
      -- 图片模型公开的是它的标识；能力的模型标识可以重复，按记录算
      CROSS JOIN LATERAL (SELECT CASE e.kind WHEN 'image-model' THEN e.key ELSE e.record_id END AS key) k
      LEFT JOIN media_private.publish_instances i ON i.kind = e.kind AND i.key = k.key
    ORDER BY e.code IS NULL, e.kind = 'media-capability', e.problem_rank, e.place
  LOOP
    IF v_row.code IS NOT NULL THEN
      -- ZA001 是协作包约定的「宿主拒绝」，整笔合并回滚，message 原样显示给合并的人
      RAISE EXCEPTION '%', v_row.message USING ERRCODE = 'ZA001', DETAIL = v_row.code;
    END IF;
    IF NOT v_row.configured THEN
      v_waiting := v_waiting + 1;
      CONTINUE;
    END IF;
    v_entry := v_row.entry || pg_catalog.jsonb_build_object('baseUrl', v_row.base_url, 'apiKey', v_row.api_key);
    IF v_row.kind = 'image-model' THEN
      v_live := EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_current.models) t(item) WHERE t.item = v_entry);
    ELSE
      v_row.public_id := coalesce(v_row.public_id, pg_catalog.gen_random_uuid());
      v_entry := v_entry || pg_catalog.jsonb_build_object('providerInstanceId', v_row.public_id, 'providerRevision', v_row.revision);
      v_live := EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_current.capabilities) t(item) WHERE t.item = v_entry);
    END IF;
    IF NOT v_live OR v_row.revision IS NULL THEN
      v_row.revision := coalesce(v_row.revision, 0) + 1;
      -- 摘要只算不含地址和密钥的部分
      INSERT INTO media_private.publish_instances AS i (kind, key, revision, digest, public_id)
        VALUES (v_row.kind, v_row.instance_key, v_row.revision, media_private.payload_digest(v_row.entry), v_row.public_id)
        ON CONFLICT (kind, key) DO UPDATE SET revision = excluded.revision, digest = excluded.digest, updated_at = pg_catalog.now();
    END IF;
    IF v_row.kind = 'image-model' THEN
      v_models := v_models || pg_catalog.jsonb_build_array(v_entry);
    ELSE
      v_capabilities := v_capabilities
        || pg_catalog.jsonb_build_array(v_entry || pg_catalog.jsonb_build_object('providerRevision', v_row.revision));
    END IF;
  END LOOP;

  IF (coalesce(v_current.models, '[]'), coalesce(v_current.capabilities, '[]')) IS DISTINCT FROM (v_models, v_capabilities) THEN
    -- 旧写入的回执一起清掉：迟到的重试要按修订号冲突拒绝，不能当成已经生效
    INSERT INTO public.media_platform_configuration AS c (id, revision, models, capabilities, updated_by)
      VALUES ('default', 1, v_models, v_capabilities, auth.uid())
      ON CONFLICT (id) DO UPDATE SET revision = c.revision + 1, models = excluded.models, capabilities = excluded.capabilities,
        last_request_id = NULL, last_fingerprint = NULL, updated_at = pg_catalog.now(), updated_by = excluded.updated_by;
  END IF;
  RETURN pg_catalog.jsonb_build_object('models', pg_catalog.jsonb_array_length(v_models),
    'capabilities', pg_catalog.jsonb_array_length(v_capabilities), 'waiting', v_waiting);
END;
$$;

-- 连接从主干上删掉时，它的地址和密钥一起删，不管能力发布有没有启用。操作记录里留一条，操作者是提交的人。
-- 看的是所有工作台的主干：回退以后换一个团队标识初始化，原来那个工作台的密钥要留着，改回去还能用。
CREATE OR REPLACE FUNCTION media_private.sync_credentials(p_team_id text, p_app_id text, p_commit_id text)
RETURNS void LANGUAGE sql SET search_path = '' AS $$
  WITH dropped AS (
    DELETE FROM media_private.provider_credentials c WHERE NOT EXISTS (
      SELECT 1 FROM rx_team.records r
      WHERE r.namespace = 'media' AND r.entity = 'ProviderConnection' AND r.entity_id = c.connection_id
    ) RETURNING c.connection_id
  )
  INSERT INTO public.media_admin_audit (actor_id, action, target_id, request_id, before_data, after_data)
    SELECT coalesce((
        SELECT u.id FROM rx_team.commits t JOIN auth.users u ON u.id::text = t.author_id
        WHERE t.team_id = p_team_id AND t.app_id = p_app_id AND t.commit_id = p_commit_id
      ), '00000000-0000-0000-0000-000000000000'), 'provider-credential', d.connection_id, pg_catalog.gen_random_uuid(),
      '{"configured": true}', '{"configured": false, "connectionRemoved": true}'
    FROM dropped d;
$$;

REVOKE ALL ON FUNCTION media_private.trunk_entries(text, text), media_private.trunk_duplicate_keys(text, text),
  media_private.provider_address_problems(text, text), media_private.publish_capabilities(text, text),
  media_private.sync_credentials(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
