BEGIN;

-- 合并即发布：合并写完主干以后，在同一个事务里把公开的提示词模板写进公开目录。
-- 对应关系和检查规则以 packages/domain 的 workbench 和 api-contracts 的 validatePublishedTemplate 为准，
-- 用例拿同一份样例核对两边。这里宁可更严：放过一条读取时通不过校验的，整个目录都打不开。

CREATE OR REPLACE FUNCTION media_private.template_text_problem(p_value jsonb, p_label text, p_max integer, p_required boolean)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN p_value IS NULL THEN CASE WHEN p_required THEN '公开前要填写' || p_label END
    WHEN pg_catalog.jsonb_typeof(p_value) <> 'string' THEN p_label || '不合格'
    -- 长度按 JavaScript 的算法，表情算两个字符；逐字数很慢，只在有可能超过时才数
    WHEN pg_catalog.length(p_value #>> '{}') > p_max THEN p_label || '最长 ' || p_max || ' 个字符'
    WHEN pg_catalog.length(p_value #>> '{}') * 2 > p_max AND media_private.js_length(p_value #>> '{}') > p_max
      THEN p_label || '最长 ' || p_max || ' 个字符'
  END;
$$;

-- 一条公开模板：合格时给出写进目录的内容（不含 updatedAt），不合格时给出第一处问题。
-- 说明里只有字段名和规则，不带内容。
CREATE OR REPLACE FUNCTION media_private.public_template(
  p_fields jsonb, OUT payload jsonb, OUT field text, OUT reason text
) LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  -- 与 JavaScript 的 trim() 相同的一组空白；[[:space:]] 不含全角空格和不换行空格
  c_space constant text := '[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]';
  c_original constant text := '^/prompt-art/[a-z0-9-]+[.]svg$';
  c_reference constant text := '^/image-examples/[a-z0-9-]+[.]jpg$';
  -- 空文本当作没有
  v jsonb := (
    SELECT coalesce(pg_catalog.jsonb_object_agg(e.key, e.value), '{}') FROM pg_catalog.jsonb_each(p_fields) e
    WHERE e.value <> 'null' AND NOT (pg_catalog.jsonb_typeof(e.value) = 'string'
      AND (e.value #>> '{}') ~ ('^' || c_space || '*$'))
  );
  v_rights text := v->>'rights';
  v_tags text[];
BEGIN
  IF pg_catalog.jsonb_typeof(v->'tags') = 'string' THEN
    v_tags := ARRAY(
      SELECT t.tag FROM pg_catalog.regexp_split_to_table(v->>'tags', E'\\r\\n|\\r|\\n') WITH ORDINALITY AS l(line, n)
        CROSS JOIN LATERAL pg_catalog.regexp_replace(l.line, '^' || c_space || '+|' || c_space || '+$', '', 'g') AS t(tag)
      WHERE t.tag <> '' ORDER BY l.n
    );
  ELSIF v->'tags' IS NULL THEN
    v_tags := '{}';
  END IF;

  FOREACH field IN ARRAY ARRAY['name', 'key', 'prompt', 'purpose', 'style', 'tags', 'image', 'alt', 'author', 'source',
    'rights', 'needsReference', 'referenceModel', 'featuredRank'] LOOP
    reason := CASE field
      WHEN 'name' THEN media_private.template_text_problem(v->'name', '标题', 10000, true)
      WHEN 'key' THEN CASE WHEN pg_catalog.jsonb_typeof(v->'key') IS DISTINCT FROM 'string'
        OR v->>'key' !~ '^[a-z][a-z0-9-]{0,59}$'
        THEN '标识以小写字母开头，只用小写字母、数字和连字符，最长 60 个字符' END
      WHEN 'prompt' THEN coalesce(media_private.template_text_problem(v->'prompt', '提示词', 10000, true),
        CASE WHEN pg_catalog.length(v->>'prompt') - pg_catalog.length(pg_catalog.replace(v->>'prompt', E'\n', '')) > 999
          THEN '提示词最长 10000 个字符、最多 1000 行' END)
      WHEN 'purpose' THEN media_private.template_text_problem(v->'purpose', '用途', 10000, false)
      WHEN 'style' THEN media_private.template_text_problem(v->'style', '风格', 10000, false)
      WHEN 'tags' THEN CASE WHEN v_tags IS NULL OR pg_catalog.cardinality(v_tags) > 20
        OR EXISTS (SELECT 1 FROM pg_catalog.unnest(v_tags) t(tag)
          WHERE media_private.template_text_problem(pg_catalog.to_jsonb(t.tag), '', 60, true) IS NOT NULL)
        THEN '标签最多 20 个，每个最长 60 个字符' END
      WHEN 'image' THEN coalesce(media_private.template_text_problem(v->'image', '封面', 10000, true), CASE
        WHEN v_rights = 'aiao-original-text-and-svg' AND v->>'image' !~ c_original
          THEN '原创模板的封面要选 /prompt-art/ 下的 SVG 图片'
        WHEN v_rights = 'community-reference' AND v->>'image' !~ c_reference
          THEN '社区参考的封面要选 /image-examples/ 下的 JPG 图片'
        -- 使用依据本身有问题时，哪一种封面都先不算错
        WHEN v->>'image' !~ c_original AND v->>'image' !~ c_reference THEN '封面不合格' END)
      WHEN 'alt' THEN media_private.template_text_problem(v->'alt', '封面替代文本', 10000, true)
      WHEN 'author' THEN media_private.template_text_problem(v->'author', '作者', 10000, true)
      WHEN 'source' THEN coalesce(media_private.template_text_problem(v->'source', '来源', 10000, true),
        -- 粘贴网址时常带上首尾空白，浏览器解析时会去掉，这里也不算错
        CASE WHEN v_rights = 'community-reference' AND (media_private.js_length(v->>'source') > 2048
          OR pg_catalog.btrim(v->>'source', E' \t\r\n') !~* '^https://(github[.]com|x[.]com)(/[^[:space:]?#\\]*)?$')
          THEN '社区参考的来源要填 github.com 或 x.com 的 https 链接，不带参数' END)
      WHEN 'rights' THEN CASE WHEN v->'rights' IS NULL THEN '公开前要填写使用依据'
        WHEN v->'rights' NOT IN ('"aiao-original-text-and-svg"', '"community-reference"')
          THEN '使用依据不在可选范围内' END
      WHEN 'needsReference' THEN CASE WHEN v->'needsReference' NOT IN ('0', '1', 'true', 'false')
        THEN '需要参考图只能填是或否' END
      WHEN 'referenceModel' THEN media_private.template_text_problem(v->'referenceModel', '参考模型', 128, false)
      WHEN 'featuredRank' THEN CASE WHEN pg_catalog.jsonb_typeof(v->'featuredRank') <> 'number' THEN '推荐位要填 0 到 1000000 的整数'
        WHEN (v->>'featuredRank')::numeric NOT BETWEEN 0 AND 1000000 OR (v->>'featuredRank')::numeric % 1 <> 0
          THEN '推荐位要填 0 到 1000000 的整数' END
    END;
    IF reason IS NOT NULL THEN
      RETURN;
    END IF;
  END LOOP;
  field := NULL;

  payload := pg_catalog.jsonb_build_object(
    'id', v->'key', 'title', v->'name', 'prompt', v->'prompt',
    'purpose', coalesce(v->>'purpose', '创意设计'), 'style', coalesce(v->>'style', '通用'),
    'tags', pg_catalog.to_jsonb(v_tags), 'image', v->'image', 'alt', v->'alt', 'author', v->'author',
    'source', v->'source', 'rights', v->'rights', 'referenceModel', v->'referenceModel',
    -- 浏览器存的是 0 和 1，脚本写的是 true 和 false
    'needsReference', coalesce(v->'needsReference' IN ('1', 'true'), false),
    'featuredRank', (v->>'featuredRank')::numeric::integer
  );
  -- 草稿表的上限；留出 updatedAt 的位置
  IF pg_catalog.octet_length(payload::text) > 262144 - 40 THEN
    payload := NULL;
    field := '$record';
    reason := '这条模板的内容太长';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION media_private.payload_digest(p_payload jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((p_payload - 'updatedAt')::text, 'UTF8')), 'hex');
$$;

-- 主干上的全部提示词模板，连同整份目录才看得出来的问题：标识重复、公开的太多。
-- 内部模板只查可见范围和标识重复，没填完也能合并。code 给程序看，reason 给人看。
CREATE OR REPLACE FUNCTION media_private.trunk_templates(p_team_id text, p_app_id text)
RETURNS TABLE (record_id text, key text, title text, payload jsonb, digest text, field text, reason text, code text)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH records AS (
    SELECT r.entity_id, r.fields, r.fields->>'key' AS key,
      CASE WHEN coalesce(pg_catalog.btrim(r.fields->>'visibility'), '') = '' THEN 'internal' ELSE r.fields->>'visibility' END
        AS visibility,
      pg_catalog.count(r.fields->>'key') OVER (PARTITION BY r.fields->>'key') AS uses
    FROM rx_team.records r
    WHERE r.team_id = p_team_id AND r.app_id = p_app_id AND r.namespace = 'media' AND r.entity = 'PromptTemplate'
  ), checked AS (
    SELECT r.*, t.payload, t.field, t.reason, pg_catalog.count(*) FILTER (WHERE r.visibility = 'public') OVER () AS total
    FROM records r LEFT JOIN LATERAL media_private.public_template(r.fields) t ON r.visibility = 'public'
  )
  SELECT c.entity_id, c.key, c.fields->>'name', c.payload, media_private.payload_digest(c.payload), p.field, p.reason, p.code
  FROM checked c CROSS JOIN LATERAL (
    SELECT * FROM (VALUES
      (1, c.visibility NOT IN ('internal', 'public'), 'visibility', '可见范围只能是内部或公开', 'invalid-field'),
      (2, c.uses > 1, 'key', '标识和另一条模板重复', 'duplicate-key'),
      (3, c.field IS NOT NULL, c.field, c.reason, 'invalid-field'),
      (4, c.visibility = 'public' AND c.total > 200, 'visibility', '公开的模板最多 200 条', 'too-many-public'),
      (5, true, NULL, NULL, NULL)
    ) AS rule(n, broken, field, reason, code) WHERE rule.broken ORDER BY rule.n LIMIT 1
  ) p;
$$;

-- 整体比对，不逐条跟着记录走：两条模板在一次合并里互换标识时，逐条写会把刚写好的一条又删掉。
CREATE OR REPLACE FUNCTION media_private.publish_templates(p_team_id text, p_app_id text, p_commit_id text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_problem record;
  v_row record;
  v_keys text[] := '{}';
  v_changed integer := 0;
  v_withdrawn integer;
  v_missing integer;
BEGIN
  -- 第一次合并要把线上的模板全带上，正常由导入来做。导入没做完就有人先合并了别的，下面会把没带上的都撤下，
  -- 而主干有了内容以后，再导入也认不出它们原来在线上
  IF p_commit_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM rx_team.trunk_commits t WHERE t.team_id = p_team_id AND t.app_id = p_app_id
      AND t.mainline_seq IS NOT NULL AND t.commit_id <> p_commit_id
  ) THEN
    SELECT pg_catalog.count(*) INTO v_missing FROM public.media_public_content p WHERE p.kind = 'template' AND NOT EXISTS (
      SELECT 1 FROM media_private.trunk_templates(p_team_id, p_app_id) t WHERE t.key = p.key
    );
    IF v_missing > 0 THEN
      RAISE EXCEPTION '线上还有 % 条模板没有导入工作台，现在合并会把它们撤下。请部署的人先运行 import-templates', v_missing
        USING ERRCODE = 'ZA001', DETAIL = 'catalogue-not-imported';
    END IF;
  END IF;

  -- 先指出这次合并改过的、还没公开过的那条，别让人去翻一条没动过的
  SELECT t.reason, t.code,
      -- 协作包把这句话原样显示给合并的人，所以要说清是哪一条；标题可能很长，截短
      '「' || pg_catalog.left(coalesce(nullif(pg_catalog.btrim(t.title), ''), '没有标题'), 40) || '」'
        || coalesce('（' || pg_catalog.left(t.key, 60) || '）', '') AS name
    INTO v_problem
  FROM media_private.trunk_templates(p_team_id, p_app_id) t
  WHERE t.field IS NOT NULL
  ORDER BY EXISTS (
      SELECT 1 FROM rx_team.commit_changes c WHERE c.team_id = p_team_id AND c.app_id = p_app_id
        AND c.commit_id = p_commit_id AND c.entity = 'PromptTemplate' AND c.entity_id = t.record_id
    ) DESC, EXISTS (SELECT 1 FROM public.media_public_content p WHERE p.kind = 'template' AND p.key = t.key),
    t.record_id COLLATE "C"
  LIMIT 1;
  IF FOUND THEN
    -- ZA001 是协作包约定的「宿主拒绝」，整笔合并回滚
    RAISE EXCEPTION '模板%不能合并：%', v_problem.name, v_problem.reason USING ERRCODE = 'ZA001', DETAIL = v_problem.code;
  END IF;

  FOR v_row IN
    SELECT t.key, t.payload, t.digest, p.payload AS published, p.revision AS published_revision,
      -- 内容没变的一条连更新日期也不动；日期写坏了的不算没变，读取时会通不过校验
      coalesce(media_private.payload_digest(p.payload) = t.digest
        AND p.payload->>'updatedAt' ~ '^\d{4}-\d{2}-\d{2}$', false) AS unchanged,
      greatest(p.revision, d.revision, i.revision, 0) AS latest,
      coalesce(d.payload = p.payload AND d.revision = p.revision
        AND i.digest = t.digest AND i.revision >= p.revision, false) AS recorded
    FROM media_private.trunk_templates(p_team_id, p_app_id) t
      LEFT JOIN public.media_public_content p ON p.kind = 'template' AND p.key = t.key
      LEFT JOIN public.media_content_drafts d ON d.kind = 'template' AND d.key = t.key
      LEFT JOIN media_private.publish_instances i ON i.kind = 'template' AND i.key = t.key
    WHERE t.payload IS NOT NULL
    ORDER BY t.key COLLATE "C"
  LOOP
    v_keys := v_keys || v_row.key;
    CONTINUE WHEN v_row.unchanged AND v_row.recorded;
    IF v_row.unchanged THEN
      v_row.payload := v_row.published;
    ELSE
      v_row.payload := v_row.payload || pg_catalog.jsonb_build_object('updatedAt',
        pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD'));
      v_row.published_revision := v_row.latest + 1;
      v_changed := v_changed + 1;
    END IF;
    -- 公开表有外键指向旧草稿表，回退后旧页面也靠草稿撤下模板，所以两张表写同一份
    INSERT INTO public.media_content_drafts AS d (kind, key, payload, revision)
      VALUES ('template', v_row.key, v_row.payload, v_row.published_revision)
      ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload, revision = excluded.revision, updated_at = pg_catalog.now()
        WHERE (d.payload, d.revision) IS DISTINCT FROM (excluded.payload, excluded.revision);
    INSERT INTO public.media_public_content AS p (kind, key, payload, revision)
      VALUES ('template', v_row.key, v_row.payload, v_row.published_revision)
      ON CONFLICT (kind, key) DO UPDATE SET payload = excluded.payload, revision = excluded.revision, published_at = pg_catalog.now()
        WHERE (p.payload, p.revision) IS DISTINCT FROM (excluded.payload, excluded.revision);
    INSERT INTO media_private.publish_instances AS i (kind, key, revision, digest)
      VALUES ('template', v_row.key, v_row.published_revision, v_row.digest)
      ON CONFLICT (kind, key) DO UPDATE SET revision = greatest(i.revision, excluded.revision), digest = excluded.digest,
        updated_at = pg_catalog.now();
  END LOOP;

  -- 撤下的留着草稿和修订号，再公开时接着往上加
  INSERT INTO media_private.publish_instances AS i (kind, key, revision, digest)
    SELECT 'template', p.key, greatest(p.revision, d.revision), media_private.payload_digest(p.payload)
    FROM public.media_public_content p JOIN public.media_content_drafts d USING (kind, key)
    WHERE p.kind = 'template' AND p.key <> ALL (v_keys)
    ON CONFLICT (kind, key) DO UPDATE SET revision = greatest(i.revision, excluded.revision), digest = excluded.digest,
      updated_at = pg_catalog.now();
  DELETE FROM public.media_public_content p WHERE p.kind = 'template' AND p.key <> ALL (v_keys);
  GET DIAGNOSTICS v_withdrawn = ROW_COUNT;
  RETURN pg_catalog.jsonb_build_object(
    'published', pg_catalog.cardinality(v_keys), 'changed', v_changed, 'withdrawn', v_withdrawn);
END;
$$;

-- 发布当前工作台已登记的内容种类；没启用时返回 NULL。主干上还没有合并时也什么都不做：
-- 刚初始化的工作台是空的，这时发布会把现有目录清空。第一次合并由各个种类自己确认线上的内容都带上了。
CREATE OR REPLACE FUNCTION media_private.publish_workbench(p_commit_id text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_workbench media_private.workbench;
  v_kind text;
  v_result jsonb := '{}';
  v_problem text;
BEGIN
  -- 与平台配置的写入共用一把锁。先拿锁再读，否则后完成的一方会用旧数据盖掉整份目录
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('media-platform-configuration', 0));
  SELECT * INTO v_workbench FROM media_private.workbench;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1 FROM rx_team.trunk_commits t WHERE t.team_id = v_workbench.team_id AND t.app_id = v_workbench.app_id
      AND t.mainline_seq IS NOT NULL
  ) THEN
    RETURN NULL;
  END IF;
  PERFORM media_private.sync_credentials(v_workbench.team_id, v_workbench.app_id, p_commit_id);
  FOREACH v_kind IN ARRAY v_workbench.kinds LOOP
    CASE v_kind
      WHEN 'template' THEN
        v_result := v_result || pg_catalog.jsonb_build_object(v_kind,
          media_private.publish_templates(v_workbench.team_id, v_workbench.app_id, p_commit_id));
      WHEN 'platform-configuration' THEN
        v_result := v_result || pg_catalog.jsonb_build_object(v_kind,
          media_private.publish_capabilities(v_workbench.team_id, v_workbench.app_id));
        -- 只拦合并。换密钥不拦，几个连接都不合格时才能逐个换掉；安装时不拦，由最后的核对列出来
        SELECT a.message INTO v_problem FROM media_private.provider_address_problems(v_workbench.team_id, v_workbench.app_id) a
          WHERE p_commit_id IS NOT NULL AND a.used LIMIT 1;
        IF FOUND THEN
          RAISE EXCEPTION '%', v_problem USING ERRCODE = 'ZA001', DETAIL = 'invalid-address';
        END IF;
      ELSE
        RAISE EXCEPTION '还不会发布这类内容：%', v_kind USING ERRCODE = '0A000';
    END CASE;
  END LOOP;
  RETURN v_result;
END;
$$;

-- 合并由命令服务的角色写入，它没有产品表的任何权限，所以以定义者身份发布。
CREATE OR REPLACE FUNCTION media_private.publish_on_merge()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM media_private.workbench w WHERE w.team_id = NEW.team_id AND w.app_id = NEW.app_id) THEN
    PERFORM media_private.publish_workbench(NEW.commit_id);
  END IF;
  RETURN NULL;
END;
$$;
-- mainline_seq 非空的一行每次合并只写一次，写它的时候主干记录已经全部写完。
CREATE OR REPLACE TRIGGER media_publish_on_merge
  AFTER INSERT ON rx_team.trunk_commits
  FOR EACH ROW WHEN (NEW.mainline_seq IS NOT NULL) EXECUTE FUNCTION media_private.publish_on_merge();

REVOKE ALL ON FUNCTION media_private.template_text_problem(jsonb, text, integer, boolean),
  media_private.public_template(jsonb), media_private.payload_digest(jsonb), media_private.trunk_templates(text, text),
  media_private.publish_templates(text, text, text), media_private.publish_workbench(text), media_private.publish_on_merge()
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
