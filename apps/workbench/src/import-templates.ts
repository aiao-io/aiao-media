import type { PromptTemplate } from '@aiao-media/api-contracts';
import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import { fromPublicTemplate, templateProblems } from '@aiao-media/domain/workbench';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { asAdministrator } from './acting-admin.ts';
import type { Fields } from './editor-client.ts';
import type { ActiveWorkbench } from './owner.ts';
import { Refusal } from './refusal.ts';
import type { Environment } from './settings.ts';

/** 导入之前主干和线上目录的样子。 */
export interface ImportState {
  /** 主干上出现过的标识，删掉的也算。 */
  readonly known: ReadonlySet<string>;
  /** 线上目录里还没进过主干的模板。主干合并过一次以后，线上目录就由主干决定，这里是空的。 */
  readonly existing: readonly PromptTemplate[];
  /** 有过草稿或上过线、现在没公开的标识。 */
  readonly offline: ReadonlySet<string>;
  /** 公开着、又存过更新的草稿的标识。 */
  readonly edited: ReadonlySet<string>;
}
export interface ImportPlan {
  readonly records: readonly Fields[];
  /** 导入会丢掉或换掉的内容，执行前告诉操作的人。 */
  readonly notices: readonly string[];
}

/**
 * 要导入哪些模板：线上已有而打包清单里没有的，再加打包的 11 条，各只导一次。
 *
 * 导入过又被管理员删掉的不会再导回来；撤下过的打包模板导入成内部的，不重新公开。线上已有的要在同一次合并里带上：
 * 第一次合并之后公开目录就和主干对齐，没带上的会从灵感页消失。
 */
export function planImport({ known, existing, offline, edited }: ImportState): ImportPlan {
  const starters = new Map(starterTemplates.map(template => [template.id, template]));
  const added = existing.filter(({ id }) => !starters.has(id) && !known.has(id));
  const fresh = [...starters.values()].filter(({ id }) => !known.has(id));
  const notices = existing.flatMap(template => {
    const starter = starters.get(template.id);
    const lines: string[] = [];
    if (edited.has(template.id)) lines.push(`${label(template)}存过还没公开的修改，没有导入`);
    if (starter && !sameContent(template, starter))
      lines.push(`线上的${label(template)}和打包的版本不同，导入后以打包的为准`);
    if (!starter && (template.templateDocument || template.fields?.length))
      lines.push(`${label(template)}带有可填的参数，导入后只留正文`);
    return lines;
  });
  const hidden = fresh.filter(({ id }) => offline.has(id));
  return {
    records: [...added, ...fresh].map(
      template => fromPublicTemplate(template, offline.has(template.id) ? 'internal' : 'public') as Fields
    ),
    notices: [...notices, ...hidden.map(starter => `${label(starter)}在线上没有公开，导入后也只在工作台里能看到`)]
  };
}
const label = ({ id, title }: PromptTemplate) => `「${title}」（${id}）`;
const sameContent = (left: PromptTemplate, right: PromptTemplate) =>
  JSON.stringify(fromPublicTemplate(left)) === JSON.stringify(fromPublicTemplate(right));

/**
 * 导入模板：以管理员身份推送一条分支，直接合并到主干，合并的同时发布。没有要导入的时什么都不做。
 *
 * @throws {@link Refusal} 有模板不合格，或者主干保护不是「无需审核」。两种情况都还没有写入任何东西
 */
export async function importTemplates(
  env: Environment,
  db: pg.Pool,
  workbench: ActiveWorkbench,
  log: (line: string) => void
): Promise<void> {
  const trunk = await readState(db, workbench);
  const plan = planImport(trunk);
  if (plan.records.length === 0) return log('模板都已经导入过，没有要导入的');
  if (trunk.reviewed)
    throw new Refusal('主干保护不是「无需审核」，导入不能直接合并。先运行 set-policy none，导入后再改回来');

  const records = new Map(plan.records.map(fields => [randomUUID() as string, fields]));
  const problems = plan.records.flatMap(fields =>
    templateProblems(fields).map(({ message }) => `「${fields['name']}」（${fields['key']}）：${message}`)
  );
  // 打包的都合格，不合格的只会是线上的。这时工作台已经启用，旧页面改不了，要先退回去
  if (problems.length > 0)
    throw new Refusal(
      '有模板不合格，一条都没有导入。先运行 rollback，在旧页面改好，再运行 install 和 init：',
      problems
    );

  for (const notice of plan.notices) log(notice);
  await asAdministrator(env, db, workbench, async client => {
    // 只新增，不用先读主干的内容：从空内容算差，得到的就是全部新增
    const branch = client.branch('导入模板', { commitId: trunk.head, records: new Map(), entities: new Map() });
    await client.push(branch, records, '导入模板');
    await client.mergeBranch(branch, '导入模板');
  });
  log(`导入了 ${records.size} 条模板：${plan.records.map(fields => fields['key']).join('、')}`);
}

async function readState(db: pg.Pool, { teamId, appId }: ActiveWorkbench) {
  const { rows } = await db.query<{
    head: string;
    reviewed: boolean;
    known: string[];
    existing: PromptTemplate[];
    offline: string[];
    edited: string[];
  }>(
    `WITH mainline AS (
       SELECT t.commit_id FROM rx_team.trunk_commits t
       WHERE t.team_id = $1 AND t.app_id = $2 AND t.mainline_seq IS NOT NULL
     )
     SELECT r.head,
       EXISTS (
         SELECT 1 FROM rx_team.workbenches w
         WHERE w.team_id = r.team_id AND w.app_id = r.app_id AND jsonb_array_length(w.policy -> 'stages') > 0
       ) AS reviewed,
       ARRAY(
         SELECT DISTINCT c.patch ->> 'key' FROM rx_team.commit_changes c JOIN mainline m ON m.commit_id = c.commit_id
         WHERE c.team_id = $1 AND c.app_id = $2 AND c.entity = 'PromptTemplate' AND c.patch ->> 'key' IS NOT NULL
       ) AS known,
       coalesce((
         SELECT jsonb_agg(p.payload ORDER BY p.key) FROM public.media_public_content p
         WHERE p.kind = 'template' AND NOT EXISTS (SELECT 1 FROM mainline)
       ), '[]'::jsonb) AS existing,
       -- 回退时会删掉工作台撤下的草稿，那些在发布记录里还查得到
       ARRAY(
         SELECT u.key FROM (
           SELECT d.kind, d.key FROM public.media_content_drafts d UNION SELECT i.kind, i.key FROM media_private.publish_instances i
         ) u LEFT JOIN public.media_public_content p USING (kind, key)
         WHERE u.kind = 'template' AND p.key IS NULL
       ) AS offline,
       ARRAY(
         SELECT p.key FROM public.media_public_content p JOIN public.media_content_drafts d USING (kind, key)
         WHERE p.kind = 'template' AND d.revision > p.revision
       ) AS edited
     FROM rx_team.refs r WHERE r.team_id = $1 AND r.app_id = $2 AND r.ref = 'shared'`,
    [teamId, appId]
  );
  const [row] = rows;
  if (!row) throw new Refusal(`工作台 ${teamId} 没有主干`);
  return { ...row, known: new Set(row.known), offline: new Set(row.offline), edited: new Set(row.edited) };
}
