BEGIN;

-- 图片模型和音视频能力的检查和转换，不读表。对应 packages/domain 的 record-values、capability-checks 和 platform-records，
-- 用例拿同一批样例和随机组合核对两边：第一处问题的字段、说明，转换出来的内容都要相同。
-- 图片模型和能力里有一条不合格，接口就会拒绝整份目录，所以这里不能比接口的契约松。

-- 去掉空着的字段：不存在、null 和只含空白的文本都算空。空白与 JavaScript 的 trim() 是同一组，[[:space:]] 不含全角空格。
CREATE OR REPLACE FUNCTION media_private.filled_fields(p_fields jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce(pg_catalog.jsonb_object_agg(e.key, e.value), '{}') FROM pg_catalog.jsonb_each(p_fields) e
  WHERE e.value <> 'null' AND NOT (pg_catalog.jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}')
    ~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*$');
$$;

-- 多行文本拆成列表：一行一项，去掉每行首尾空白，跳过空行。没填是空列表，不是文本时为 NULL。
CREATE OR REPLACE FUNCTION media_private.text_lines(p_value jsonb)
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN p_value IS NULL THEN '{}' WHEN pg_catalog.jsonb_typeof(p_value) = 'string' THEN ARRAY(
    SELECT t.line FROM pg_catalog.regexp_split_to_table(p_value #>> '{}', E'\\r\\n|\\r|\\n') WITH ORDINALITY AS l(line, n)
      CROSS JOIN LATERAL pg_catalog.regexp_replace(l.line,
        '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+'
          '|[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$', '', 'g') AS t(line)
    WHERE t.line <> '' ORDER BY l.n
  ) END;
$$;

-- 拆成数字列表。有一行不像数字就整个为 NULL：不能变成 0，也不能悄悄丢掉。
CREATE OR REPLACE FUNCTION media_private.number_lines(p_value jsonb)
RETURNS numeric[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM pg_catalog.unnest(l.lines) t(line) WHERE t.line !~ '^(0|[1-9][0-9]{0,9})([.][0-9]{1,6})?$'
  ) THEN ARRAY(
    SELECT pg_catalog.trim_scale(t.line::numeric) FROM pg_catalog.unnest(l.lines) WITH ORDINALITY t(line, n) ORDER BY t.n
  ) END FROM (SELECT media_private.text_lines(p_value) AS lines) l WHERE l.lines IS NOT NULL;
$$;

-- 每行都符合写法、不重复、不超过个数。
CREATE OR REPLACE FUNCTION media_private.lines_match(p_lines text[], p_pattern text, p_count integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT p_lines IS NOT NULL AND pg_catalog.cardinality(p_lines) <= p_count AND (
    SELECT coalesce(pg_catalog.bool_and(t.line ~ p_pattern), true)
      AND pg_catalog.count(DISTINCT t.line COLLATE "C") = pg_catalog.count(*)
    FROM pg_catalog.unnest(p_lines) t(line)
  );
$$;

-- 每个数都大于 0、不超过上限、不重复、不超过个数。
CREATE OR REPLACE FUNCTION media_private.numbers_within(p_numbers numeric[], p_max numeric, p_whole boolean, p_count integer)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT p_numbers IS NOT NULL AND pg_catalog.cardinality(p_numbers) <= p_count AND (
    SELECT coalesce(pg_catalog.bool_and(t.n > 0 AND t.n <= p_max AND NOT (p_whole AND t.n % 1 <> 0)), true)
      AND pg_catalog.count(DISTINCT t.n) = pg_catalog.count(*)
    FROM pg_catalog.unnest(p_numbers) t(n)
  );
$$;

-- 1 到上限的整数。
CREATE OR REPLACE FUNCTION media_private.whole_number(p_value jsonb, p_max bigint)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN pg_catalog.jsonb_typeof(p_value) = 'number'
    THEN (p_value #>> '{}')::numeric BETWEEN 1 AND p_max AND (p_value #>> '{}')::numeric % 1 = 0 ELSE false END;
$$;

-- 名称的写法：最长 80 个字符，长度按 JavaScript 的算法；音视频的还不能带控制字符。
CREATE OR REPLACE FUNCTION media_private.label_ok(p_value jsonb, p_plain boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_typeof(p_value) = 'string' AND pg_catalog.length(p_value #>> '{}') <= 80
    AND media_private.js_length(p_value #>> '{}') <= 80
    AND NOT (p_plain AND (p_value #>> '{}') ~ '[\u0001-\u001f\u007f]');
$$;

-- 尺寸：16 的倍数，最大 4096，长边不超过短边的 3 倍，约分后最多两位数。最多 40 个，24 种比例。
CREATE OR REPLACE FUNCTION media_private.image_sizes_ok(p_lines text[])
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN media_private.lines_match(p_lines, '^[0-9]{1,4}x[0-9]{1,4}$', 40) THEN (
    SELECT coalesce(pg_catalog.bool_and(s.w BETWEEN 16 AND 4096 AND s.h BETWEEN 16 AND 4096 AND s.w % 16 = 0 AND s.h % 16 = 0
        AND s.w <= s.h * 3 AND s.h <= s.w * 3 AND greatest(s.w, s.h) <= 99 * pg_catalog.gcd(s.w, s.h)), true)
      AND pg_catalog.count(DISTINCT (s.w / nullif(pg_catalog.gcd(s.w, s.h), 0), s.h / nullif(pg_catalog.gcd(s.w, s.h), 0))) <= 24
    FROM pg_catalog.unnest(p_lines) t(line)
      CROSS JOIN LATERAL (SELECT pg_catalog.split_part(t.line, 'x', 1)::integer AS w, pg_catalog.split_part(t.line, 'x', 2)::integer AS h) s
  ) ELSE false END;
$$;

CREATE OR REPLACE FUNCTION media_private.protocol_name(p_protocol text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_protocol WHEN 'openai' THEN 'OpenAI 兼容协议' WHEN 'minimax' THEN 'MiniMax 协议' WHEN 'gemini' THEN 'Gemini 协议' END;
$$;

-- 有官方预设的上游型号和它用的协议，与 api-contracts 的 officialImagePresets 一致，由用例核对。没有预设时为 NULL。
CREATE OR REPLACE FUNCTION media_private.official_image_protocol(p_model text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN p_model IN ('gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst') THEN 'openai'
    WHEN p_model IN ('gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-3-pro-image',
      'gemini-2.5-flash-image') THEN 'gemini'
  END;
$$;

-- 一条公开图片模型的第一处问题，按字段顺序；没有问题时两项都为空。画幅组合由整份目录的检查去看。
CREATE OR REPLACE FUNCTION media_private.image_model_problem(p_fields jsonb, OUT field text, OUT reason text)
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  c_labels constant jsonb := '{"name": "名称", "key": "标识", "connectionId": "供应商连接", "upstreamModel": "上游型号",
    "preset": "能力预设", "protocol": "请求协议", "credits": "每张积分", "sizes": "尺寸", "qualities": "质量", "complexities": "复杂度",
    "thinkingLevels": "思考强度", "counts": "张数", "supportsImageEditing": "支持参考图", "visibility": "可见范围", "position": "排序",
    "note": "备注"}';
  v jsonb := media_private.filled_fields(p_fields);
  v_protocol text := v->>'protocol';
  -- 选了官方预设时，这个型号的预设用哪个协议
  v_official text := media_private.official_image_protocol(v->>'upstreamModel');
BEGIN
  FOREACH field IN ARRAY ARRAY['name', 'key', 'connectionId', 'upstreamModel', 'preset', 'protocol', 'credits', 'sizes', 'qualities',
    'complexities', 'thinkingLevels', 'counts', 'supportsImageEditing', 'visibility', 'position', 'note'] LOOP
    reason := CASE
      WHEN field = 'key' AND (pg_catalog.jsonb_typeof(v->'key') IS DISTINCT FROM 'string' OR v->>'key' !~ '^[a-zA-Z0-9._-]{1,80}$')
        THEN '标识只用字母、数字、点、下划线和连字符，最长 80 个字符'
      WHEN pg_catalog.jsonb_typeof(p_fields->field) = 'string'
        AND media_private.template_text_problem(p_fields->field, '', 10000, false) IS NOT NULL
        THEN (c_labels->>field) || '最长 10000 个字符'
      WHEN v->field IS NULL AND field = 'protocol' THEN '请选择请求协议'
      WHEN v->field IS NULL THEN
        CASE WHEN field IN ('name', 'connectionId', 'upstreamModel', 'credits') THEN '公开前要填写' || (c_labels->>field) END
      ELSE CASE field
        WHEN 'name' THEN CASE WHEN NOT media_private.label_ok(v->'name', false) THEN '名称最长 80 个字符' END
        WHEN 'upstreamModel' THEN CASE
          WHEN v->'preset' = '"official"' AND pg_catalog.jsonb_typeof(v->'upstreamModel') = 'string' AND v_official IS NULL
            THEN '官方预设里没有这个型号；换一个，或把能力预设清空后自己填'
          WHEN pg_catalog.jsonb_typeof(v->'upstreamModel') <> 'string' OR v->>'upstreamModel' !~ '^[a-zA-Z0-9._:-]{1,128}$'
            THEN '上游型号只用字母、数字、点、下划线、冒号和连字符，最长 128 个字符' END
        WHEN 'preset' THEN CASE WHEN v->'preset' <> '"official"' THEN '能力预设不在可选范围内' END
        WHEN 'protocol' THEN CASE
          WHEN v->'protocol' NOT IN ('"openai"', '"minimax"', '"gemini"') THEN '请求协议不在可选范围内'
          WHEN v->'preset' = '"official"' AND v_protocol <> v_official
            THEN '这个型号的官方预设用 ' || media_private.protocol_name(v_official) END
        WHEN 'credits' THEN CASE WHEN NOT media_private.whole_number(v->'credits', 100000) THEN '每张积分要填 1 到 100000 的整数' END
        WHEN 'sizes' THEN CASE
          WHEN v_protocol = 'gemini' THEN 'Gemini 协议用不到尺寸，请清空'
          WHEN NOT media_private.image_sizes_ok(media_private.text_lines(v->'sizes'))
            THEN '尺寸每行一个，写成 1024x1024：宽高是 16 的倍数，最大 4096，长边不超过短边的 3 倍，约分后的比例最多两位数；最多 40 个，不能重复' END
        WHEN 'qualities' THEN CASE
          WHEN v_protocol <> 'openai' THEN media_private.protocol_name(v_protocol) || '用不到质量，请清空'
          WHEN NOT media_private.lines_match(media_private.text_lines(v->'qualities'), '^(auto|low|medium|high|xhigh|max)$', 6)
            THEN '质量每行一个，只能填 auto、low、medium、high、xhigh、max，不能重复' END
        WHEN 'complexities' THEN CASE
          WHEN v_protocol <> 'openai' THEN media_private.protocol_name(v_protocol) || '用不到复杂度，请清空'
          WHEN NOT media_private.lines_match(media_private.text_lines(v->'complexities'), '^(low|medium|high)$', 6)
            THEN '复杂度每行一个，只能填 low、medium、high，不能重复' END
        WHEN 'thinkingLevels' THEN CASE
          WHEN v_protocol <> 'gemini' THEN media_private.protocol_name(v_protocol) || '用不到思考强度，请清空'
          WHEN NOT media_private.lines_match(media_private.text_lines(v->'thinkingLevels'), '^(minimal|low|medium|high)$', 6)
            THEN '思考强度每行一个，只能填 minimal、low、medium、high，不能重复' END
        WHEN 'counts' THEN CASE WHEN NOT media_private.numbers_within(media_private.number_lines(v->'counts'), 10, true, 10)
          THEN '张数每行一个，填 1 到 10 的整数，不能重复' END
        -- 浏览器存的是 0 和 1，脚本写的是 true 和 false
        WHEN 'supportsImageEditing' THEN CASE
          WHEN v_protocol = 'minimax' AND v->'supportsImageEditing' NOT IN ('0', 'false') THEN 'MiniMax 协议不支持参考图'
          WHEN v->'supportsImageEditing' NOT IN ('0', '1', 'true', 'false') THEN '支持参考图只能填是或否' END
      END
    END;
    IF reason IS NOT NULL THEN
      RETURN;
    END IF;
  END LOOP;
  field := NULL;
END;
$$;

-- 一个画幅组合的第一处问题。
CREATE OR REPLACE FUNCTION media_private.image_option_problem(p_fields jsonb, OUT field text, OUT reason text)
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  c_labels constant jsonb := '{"modelId": "图片模型", "aspectRatio": "画幅", "resolution": "分辨率", "outputSize": "输出尺寸", "position": "排序"}';
  v jsonb := media_private.filled_fields(p_fields);
  v_size integer[] := CASE WHEN v->>'outputSize' ~ '^[0-9]{1,4}x[0-9]{1,4}$'
    THEN pg_catalog.string_to_array(v->>'outputSize', 'x')::integer[] END;
  v_ratio integer[] := CASE WHEN v->>'aspectRatio' ~ '^[0-9]{1,2}:[0-9]{1,2}$'
    THEN pg_catalog.string_to_array(v->>'aspectRatio', ':')::integer[] END;
BEGIN
  FOREACH field IN ARRAY ARRAY['modelId', 'aspectRatio', 'resolution', 'outputSize', 'position'] LOOP
    reason := CASE
      WHEN pg_catalog.jsonb_typeof(p_fields->field) = 'string'
        AND media_private.template_text_problem(p_fields->field, '', 10000, false) IS NOT NULL
        THEN (c_labels->>field) || '最长 10000 个字符'
      WHEN v->field IS NULL THEN
        CASE WHEN field IN ('aspectRatio', 'resolution', 'outputSize') THEN '要填写' || (c_labels->>field) END
      WHEN field = 'aspectRatio' AND v->'aspectRatio' NOT IN ('"1:1"', '"3:2"', '"2:3"', '"16:9"', '"9:16"', '"4:3"', '"3:4"', '"5:4"',
        '"4:5"', '"21:9"', '"1:4"', '"4:1"', '"1:8"', '"8:1"') THEN '画幅不在可选范围内'
      WHEN field = 'resolution' AND v->'resolution' NOT IN ('"512"', '"1K"', '"2K"', '"4K"') THEN '分辨率不在可选范围内'
      -- 走到这里时画幅已经合格，横、竖、方要和它一致
      WHEN field = 'outputSize' AND coalesce(v_size[1] BETWEEN 1 AND 4096 AND v_size[2] BETWEEN 1 AND 4096
        AND pg_catalog.sign(v_size[1] - v_size[2]) = pg_catalog.sign(v_ratio[1] - v_ratio[2]), false) = false
        THEN '输出尺寸写成 1376x768，最大 4096，方向要和画幅一致'
    END;
    IF reason IS NOT NULL THEN
      RETURN;
    END IF;
  END LOOP;
  field := NULL;
END;
$$;

-- 一条公开音视频能力的第一处问题，按字段顺序。用不到的字段只查长度和枚举；音色由整份目录的检查去看。
CREATE OR REPLACE FUNCTION media_private.capability_problem(p_fields jsonb, OUT field text, OUT reason text)
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  c_labels constant jsonb := '{"name": "名称", "modelKey": "模型标识", "operation": "能力类型", "connectionId": "供应商连接",
    "protocol": "请求协议", "upstreamModel": "上游型号", "path": "接口路径", "credits": "每次积分", "maxBytes": "大小上限",
    "maxDurationMs": "时长上限", "languages": "语言代码", "speeds": "可选语速", "durationsSeconds": "可选时长", "ratios": "可选画面比例",
    "resolutions": "可选分辨率", "instrumental": "纯音乐", "visibility": "可见范围", "position": "排序", "note": "备注"}';
  -- 每种能力的名称、大小和时长上限、必填的那几项
  c_operations constant jsonb := '{
    "text-to-speech": {"label": "文字转语音", "maxBytes": 8388608, "maxDurationMs": 120000, "needs": ["languages", "speeds"]},
    "speech-to-text": {"label": "语音转文字", "maxBytes": 16777216, "maxDurationMs": 600000, "needs": []},
    "text-to-music": {"label": "生成音乐", "maxBytes": 33554432, "maxDurationMs": 300000, "needs": ["durationsSeconds", "instrumental"]},
    "text-to-video": {"label": "生成视频", "maxBytes": 67108864, "maxDurationMs": 300000,
      "needs": ["durationsSeconds", "ratios", "resolutions"]}}';
  v jsonb := media_private.filled_fields(p_fields);
  v_kind text := v->>'operation';
  v_operation jsonb := c_operations->v_kind;
  -- MiniMax 自己的转写接口一次最长 500 秒，按路径结尾认
  v_short boolean := coalesce(v_kind = 'speech-to-text' AND v->>'protocol' = 'minimax' AND v->>'path' ~ '/speech_to_text/*$', false);
  v_lines text[];
BEGIN
  FOREACH field IN ARRAY ARRAY['name', 'modelKey', 'operation', 'connectionId', 'protocol', 'upstreamModel', 'path', 'credits',
    'maxBytes', 'maxDurationMs', 'languages', 'speeds', 'durationsSeconds', 'ratios', 'resolutions', 'instrumental', 'visibility',
    'position', 'note'] LOOP
    reason := CASE
      WHEN field = 'modelKey' AND (pg_catalog.jsonb_typeof(v->'modelKey') IS DISTINCT FROM 'string'
        OR v->>'modelKey' !~ '^[a-zA-Z0-9._:-]{1,128}$')
        THEN '模型标识只用字母、数字、点、下划线、冒号和连字符，最长 128 个字符'
      WHEN pg_catalog.jsonb_typeof(p_fields->field) = 'string'
        AND media_private.template_text_problem(p_fields->field, '', 10000, false) IS NOT NULL
        THEN (c_labels->>field) || '最长 10000 个字符'
      WHEN v->field IS NULL THEN
        CASE WHEN field IN ('name', 'operation', 'connectionId', 'protocol', 'upstreamModel', 'credits', 'maxBytes', 'maxDurationMs')
          OR v_operation->'needs' ? field THEN '公开前要填写' || (c_labels->>field) END
      ELSE CASE field
        WHEN 'name' THEN CASE WHEN NOT media_private.label_ok(v->'name', true) THEN '名称最长 80 个字符，不能带换行和制表符' END
        WHEN 'operation' THEN CASE WHEN pg_catalog.jsonb_typeof(v->'operation') <> 'string' OR v_operation IS NULL
          THEN '能力类型不在可选范围内' END
        WHEN 'protocol' THEN CASE WHEN v->'protocol' NOT IN ('"openai"', '"minimax"') THEN '请求协议不在可选范围内' END
        WHEN 'upstreamModel' THEN CASE
          WHEN pg_catalog.jsonb_typeof(v->'upstreamModel') <> 'string' OR v->>'upstreamModel' !~ '^[a-zA-Z0-9._:-]{1,128}$'
            THEN '上游型号只用字母、数字、点、下划线、冒号和连字符，最长 128 个字符' END
        WHEN 'path' THEN CASE
          WHEN pg_catalog.jsonb_typeof(v->'path') <> 'string' OR v->>'path' !~ '^/[a-zA-Z0-9._~!$&''()*+,;=:@%/-]{1,180}$'
            THEN '接口路径以 / 开头，不带参数、空格和中文，最长 181 个字符' END
        WHEN 'credits' THEN CASE WHEN NOT media_private.whole_number(v->'credits', 2147483647)
          THEN '每次积分要填 1 到 2147483647 的整数' END
        WHEN 'maxBytes' THEN CASE WHEN NOT media_private.whole_number(v->'maxBytes', (v_operation->>'maxBytes')::bigint)
          THEN (v_operation->>'label') || '的大小上限要填 1 到 ' || (v_operation->>'maxBytes') || ' 的整数' END
        WHEN 'maxDurationMs' THEN CASE
          WHEN v_short AND NOT media_private.whole_number(v->'maxDurationMs', 500000)
            THEN 'MiniMax 转写接口的时长上限要填 1 到 500000 的整数'
          WHEN NOT media_private.whole_number(v->'maxDurationMs', (v_operation->>'maxDurationMs')::bigint)
            THEN (v_operation->>'label') || '的时长上限要填 1 到 ' || (v_operation->>'maxDurationMs') || ' 的整数' END
        WHEN 'instrumental' THEN CASE WHEN v->'instrumental' NOT IN ('"both"', '"yes"', '"no"') THEN '纯音乐不在可选范围内' END
        WHEN 'languages' THEN CASE WHEN v_kind IN ('text-to-speech', 'speech-to-text')
          AND NOT media_private.lines_match(media_private.text_lines(v->'languages'), '^[a-zA-Z]{2,12}(-[a-zA-Z0-9]{2,8})?$', 50)
          THEN '语言代码每行一个，写成 zh 或 zh-CN，最多 50 个，不能重复' END
        WHEN 'speeds' THEN CASE WHEN v_kind = 'text-to-speech'
          AND NOT media_private.numbers_within(media_private.number_lines(v->'speeds'), 4, false, 20)
          THEN '可选语速每行一个，填大于 0、不超过 4 的数，最多 20 个，不能重复' END
        WHEN 'durationsSeconds' THEN CASE WHEN v_kind IN ('text-to-music', 'text-to-video')
          AND NOT media_private.numbers_within(media_private.number_lines(v->'durationsSeconds'), 300, true, 20)
          THEN '可选时长每行一个，填 1 到 300 的整数，单位是秒，最多 20 个，不能重复' END
        WHEN 'ratios' THEN CASE WHEN v_kind = 'text-to-video'
          AND NOT media_private.lines_match(media_private.text_lines(v->'ratios'), '^[0-9]{1,2}:[0-9]{1,2}$', 20)
          THEN '可选画面比例每行一个，写成 16:9，最多 20 个，不能重复' END
        WHEN 'resolutions' THEN CASE WHEN v_kind = 'text-to-video'
          AND NOT (media_private.lines_match(media_private.text_lines(v->'resolutions'), '^[^\u0001-\u001f\u007f]+$', 20)
            AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(media_private.text_lines(v->'resolutions')) t(line)
              WHERE NOT media_private.label_ok(pg_catalog.to_jsonb(t.line), true)))
          THEN '可选分辨率每行一个，每个最长 80 个字符，最多 20 个，不能重复' END
      END
    END;
    IF reason IS NOT NULL THEN
      RETURN;
    END IF;
  END LOOP;
  field := NULL;
END;
$$;

-- 一个音色的第一处问题。
CREATE OR REPLACE FUNCTION media_private.voice_problem(p_fields jsonb, OUT field text, OUT reason text)
LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  c_labels constant jsonb := '{"capabilityId": "音视频能力", "name": "名称", "voiceKey": "音色标识", "position": "排序"}';
  v jsonb := media_private.filled_fields(p_fields);
BEGIN
  FOREACH field IN ARRAY ARRAY['capabilityId', 'name', 'voiceKey', 'position'] LOOP
    reason := CASE
      WHEN pg_catalog.jsonb_typeof(p_fields->field) = 'string'
        AND media_private.template_text_problem(p_fields->field, '', 10000, false) IS NOT NULL
        THEN (c_labels->>field) || '最长 10000 个字符'
      WHEN v->field IS NULL THEN CASE WHEN field IN ('name', 'voiceKey') THEN '要填写' || (c_labels->>field) END
      WHEN field = 'name' AND NOT media_private.label_ok(v->'name', true) THEN '名称最长 80 个字符，不能带换行和制表符'
      WHEN field = 'voiceKey' AND (pg_catalog.jsonb_typeof(v->'voiceKey') <> 'string' OR v->>'voiceKey' !~ '^[a-zA-Z0-9_-]{1,128}$')
        THEN '音色标识只用字母、数字、下划线和连字符，最长 128 个字符'
    END;
    IF reason IS NOT NULL THEN
      RETURN;
    END IF;
  END LOOP;
  field := NULL;
END;
$$;

-- 一条公开条目的子记录的第一处问题：该有的没有、不该有的有、太多、不合格、重复。p_children 按排序排好。
CREATE OR REPLACE FUNCTION media_private.children_problem(
  p_kind text, p_fields jsonb, p_children jsonb, OUT code text, OUT reason text
) LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE
  v jsonb := media_private.filled_fields(p_fields);
  v_model boolean := p_kind = 'image-model';
  v_label text := CASE WHEN v_model THEN '画幅组合' ELSE '音色' END;
  v_limit integer := CASE WHEN v_model THEN 60 ELSE 200 END;
  v_count integer := pg_catalog.jsonb_array_length(p_children);
  v_child jsonb;
  v_name text;
  v_seen text[] := '{}';
BEGIN
  -- 四种能力共用一个实体，改了类型后留下的音色和别的用不到的字段一样，不管它
  IF NOT v_model AND v->'operation' <> '"text-to-speech"' THEN
    RETURN;
  END IF;
  IF v_model AND v->'protocol' <> '"gemini"' THEN
    IF v_count > 0 THEN
      code := 'unexpected-child';
      reason := '用的是 ' || media_private.protocol_name(v->>'protocol') || '，用不到画幅组合，请删掉';
    END IF;
    RETURN;
  END IF;
  -- Gemini 的官方预设自带画幅组合，填了就以填的为准
  IF v_count = 0 THEN
    IF NOT (v_model AND v ? 'preset') THEN
      code := 'missing-child';
      reason := '至少要有一个' || v_label;
    END IF;
    RETURN;
  END IF;
  IF v_count > v_limit THEN
    code := 'too-many-children';
    reason := '最多 ' || v_limit || ' 个' || v_label || '，现在有 ' || v_count || ' 个';
    RETURN;
  END IF;
  FOR v_child IN SELECT c.item FROM pg_catalog.jsonb_array_elements(p_children) WITH ORDINALITY c(item, n) ORDER BY c.n LOOP
    IF v_model THEN
      reason := (media_private.image_option_problem(v_child)).reason;
      v_name := (v_child->>'aspectRatio') || ' ' || (v_child->>'resolution');
    ELSE
      reason := (media_private.voice_problem(v_child)).reason;
      v_name := v_child->>'voiceKey';
    END IF;
    IF reason IS NOT NULL THEN
      code := 'invalid-child';
      reason := '的' || v_label || '：' || reason;
      RETURN;
    END IF;
    IF v_name = ANY (v_seen) THEN
      code := 'duplicate-child';
      reason := '的' || v_label || ' ' || v_name || ' 重复了';
      RETURN;
    END IF;
    v_seen := v_seen || v_name;
  END LOOP;
END;
$$;

-- 下面两个把合格的记录换成平台配置里存的条目，还没有地址和密钥。没填的列表和开关整项省略，由官方预设或接口的默认补。
CREATE OR REPLACE FUNCTION media_private.image_model_entry(p_fields jsonb, p_options jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'id', v->'key', 'name', v->'name', 'model', v->'upstreamModel', 'protocol', v->'protocol', 'preset', v->'preset',
    'credits', v->'credits',
    'sizes', pg_catalog.to_jsonb(nullif(media_private.text_lines(v->'sizes'), '{}')),
    'imageOptions', (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('aspectRatio', o.item->'aspectRatio',
        'resolution', o.item->'resolution', 'outputSize', o.item->'outputSize') ORDER BY o.n)
      FROM pg_catalog.jsonb_array_elements(p_options) WITH ORDINALITY o(item, n)
    ),
    'qualities', pg_catalog.to_jsonb(nullif(media_private.text_lines(v->'qualities'), '{}')),
    'complexities', pg_catalog.to_jsonb(nullif(media_private.text_lines(v->'complexities'), '{}')),
    'thinkingLevels', pg_catalog.to_jsonb(nullif(media_private.text_lines(v->'thinkingLevels'), '{}')),
    'counts', pg_catalog.to_jsonb(nullif(media_private.number_lines(v->'counts'), '{}')),
    'supportsImageEditing', v->'supportsImageEditing' IN ('1', 'true')
  )) FROM (SELECT media_private.filled_fields(p_fields) AS v) f;
$$;

CREATE OR REPLACE FUNCTION media_private.capability_entry(p_fields jsonb, p_voices jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'operation', v->'operation', 'label', v->'name', 'modelId', v->'modelKey', 'credits', v->'credits',
    'model', v->'upstreamModel', 'protocol', v->'protocol', 'path', v->'path'
  )) || CASE v->>'operation'
    WHEN 'text-to-speech' THEN pg_catalog.jsonb_build_object(
      'kind', 'audio', 'input', pg_catalog.jsonb_build_object('textMaxLength', 500), 'output', '{"mediaTypes": ["audio/wav"]}' || f.limits,
      'parameters', pg_catalog.jsonb_build_object('languages', media_private.text_lines(v->'languages'),
        'speeds', media_private.number_lines(v->'speeds'), 'voices', (
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', o.item->'voiceKey', 'label', o.item->'name') ORDER BY o.n)
          FROM pg_catalog.jsonb_array_elements(p_voices) WITH ORDINALITY o(item, n)
        )))
    -- 没填语言表示不限，契约要求写成空数组，不能省略
    WHEN 'speech-to-text' THEN pg_catalog.jsonb_build_object(
      'kind', 'audio', 'input', '{"mediaTypes": ["audio/wav"]}' || f.limits, 'output', '{"mediaTypes": ["application/json"]}'::jsonb,
      'parameters', pg_catalog.jsonb_build_object('languages', media_private.text_lines(v->'languages')))
    WHEN 'text-to-music' THEN pg_catalog.jsonb_build_object(
      'kind', 'audio', 'input', pg_catalog.jsonb_build_object('textMaxLength', 1000), 'output', '{"mediaTypes": ["audio/wav"]}' || f.limits,
      'parameters', pg_catalog.jsonb_build_object('durationsSeconds', media_private.number_lines(v->'durationsSeconds'),
        'instrumental', CASE v->>'instrumental' WHEN 'both' THEN '[true, false]' WHEN 'yes' THEN '[true]' ELSE '[false]' END::jsonb))
    WHEN 'text-to-video' THEN pg_catalog.jsonb_build_object(
      'kind', 'video', 'input', pg_catalog.jsonb_build_object('textMaxLength', 1000), 'output', '{"mediaTypes": ["video/mp4"]}' || f.limits,
      'parameters', pg_catalog.jsonb_build_object('ratios', media_private.text_lines(v->'ratios'),
        'durationsSeconds', media_private.number_lines(v->'durationsSeconds'), 'resolutions', media_private.text_lines(v->'resolutions')))
  END
  FROM (SELECT r.v, pg_catalog.jsonb_build_object('maxBytes', r.v->'maxBytes', 'maxDurationMs', r.v->'maxDurationMs') AS limits
    FROM (SELECT media_private.filled_fields(p_fields) AS v) r) f;
$$;

-- 供应商地址：https，不带账号、参数和锚点。接口拿它拼请求，解析不了的地址会让整份目录读不出来，
-- 所以域名只收英文写法，比契约更严：不收方括号里的 IPv6 和 xn-- 开头的。
CREATE OR REPLACE FUNCTION media_private.provider_base_url_ok(p_value text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce(pg_catalog.length(p_value) <= 2048
    AND p_value ~ ('^https://[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?(:[0-9]{1,5})?'
      '(/[^?#\\\u0001-\u0020\u007f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*)?$')
    AND p_value !~* '^https://([^/]*[.])?xn--'
    AND coalesce(pg_catalog.substring(p_value, '^https://[^/:]+:([0-9]+)')::integer, 443) <= 65535
    -- 最后一段是数字的会当成 IPv4 解析
    AND (p_value !~* '^https://([^/:]*[.])?([0-9]+|0x[0-9a-f]*)(:[0-9]+)?(/|$)'
      OR p_value ~ '^https://((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])[.]){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(:[0-9]+)?(/|$)'), false);
$$;

-- 供应商密钥：只收可见的英文字符。粘贴时多带的空格和换行会让请求发不出去。
CREATE OR REPLACE FUNCTION media_private.provider_api_key_ok(p_value text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce(pg_catalog.length(p_value) <= 4096 AND p_value ~ '^[\u0021-\u007e]+$', false);
$$;

REVOKE ALL ON FUNCTION media_private.filled_fields(jsonb), media_private.text_lines(jsonb), media_private.number_lines(jsonb),
  media_private.lines_match(text[], text, integer), media_private.numbers_within(numeric[], numeric, boolean, integer),
  media_private.whole_number(jsonb, bigint), media_private.label_ok(jsonb, boolean), media_private.image_sizes_ok(text[]),
  media_private.protocol_name(text), media_private.official_image_protocol(text), media_private.image_model_problem(jsonb),
  media_private.image_option_problem(jsonb), media_private.capability_problem(jsonb), media_private.voice_problem(jsonb),
  media_private.children_problem(text, jsonb, jsonb), media_private.image_model_entry(jsonb, jsonb),
  media_private.capability_entry(jsonb, jsonb), media_private.provider_base_url_ok(text), media_private.provider_api_key_ok(text)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
