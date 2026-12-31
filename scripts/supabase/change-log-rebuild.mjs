/** 平台重做变更日志的脚本。升级包和本地迁移都不直接执行它，要经过 `confirmReadScopes`。 */
export const changeLogRebuild = 'docker/sql/production/rx-change-log-rebuild.sql';

/** 媒体登记了同步的表，只有所有者读得到，日志上有同样范围的限制（003 和 023 的两条策略，由迁移 040 核对）。 */
const scopedTables = [
  'media_sync_records',
  'media_prompt_templates',
  'media_provider_policies',
  'media_platform_models'
];

/**
 * 替人确认「媒体的四张表限制了谁能读」，别的一概不确认。
 *
 * 平台的确认 `rx.change_log_confirmed` 只有一个开关：打开以后，值只留在日志里的列、表里没有的列、没登记的实体也一起放行，
 * 只报一行 NOTICE，设备写过的值就从所有设备上消失了。所以先不确认、照原样执行一次；它停下来时列的只有这四行，才确认了再执行。
 * 多出别的就报错，内容和提示都是平台原来的，整个升级退回，由人看过以后决定。执行的人自己先确认过的，第一次就做完。
 *
 * 第一次停下时，它做到一半的都已退掉；表从升级开头就锁着，两次之间不会有新的写入。
 */
export function confirmReadScopes(sql) {
  if (/\$(?:media_rebuild|platform_script)\$/.test(sql)) throw new Error(`${changeLogRebuild} 用了外层的引号标记`);
  return `DO $media_rebuild$
DECLARE
  c_rebuild constant text := $platform_script$
${sql}
$platform_script$;
  c_scoped constant text := '^rx: check these before the change log is rebuilt[^\\n]*(\\n  public\\.(${scopedTables.join('|')}): its read policies [^\\n]*)+$';
  v_hint text;
BEGIN
  FOR v_round IN 1..2 LOOP
    BEGIN
      EXECUTE c_rebuild;
      EXIT;
    EXCEPTION WHEN raise_exception THEN
      IF v_round = 2 OR SQLERRM !~ c_scoped THEN
        -- 不用 RAISE; 原样抛出：出错的位置是整份脚本，psql 会全部印在后面，要看的几行就被冲掉了
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
        RAISE EXCEPTION USING MESSAGE = SQLERRM, HINT = v_hint;
      END IF;
    END;
    PERFORM pg_catalog.set_config('rx.change_log_confirmed', 'on', true);
  END LOOP;
END
$media_rebuild$;`;
}
