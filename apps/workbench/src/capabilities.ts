import { isProviderBaseUrl } from '@aiao-media/api-contracts';
import type pg from 'pg';
import { demandInstalled } from './owner.ts';
import { Refusal } from './refusal.ts';

type Log = (line: string) => void;

interface Counts {
  readonly models: number;
  readonly capabilities: number;
}
/** `media_private.workbench_capability_state()` 的结果。里面没有地址和密钥。 */
interface CapabilityState {
  readonly enabled: boolean;
  readonly missingEntities: readonly string[];
  /** 现在公开的 */
  readonly current: Counts;
  /** 改由合并发布以后公开的 */
  readonly trunk: Counts;
  readonly waiting: readonly {
    readonly kind: 'image-model' | 'media-capability';
    readonly name: string;
    readonly connection: string;
  }[];
  readonly problems: readonly string[];
}

const counted = ({ models, capabilities }: Counts) => `${models} 个图片模型、${capabilities} 项音视频能力`;
const labels = { 'image-model': '图片模型', 'media-capability': '音视频能力' };

/**
 * 图片模型和音视频能力改由合并发布：备份现在的配置，从主干发布，停掉旧页面和旧函数的写入。
 *
 * 演练走的是同一段 SQL，做完退掉，所以演练通过的正式执行也能通过。
 *
 * @throws {@link Refusal} 还没登记这些实体、主干上有发布不了的，或者会把线上的全部撤下而没有写明 `allowEmpty`
 */
export async function enableCapabilities(
  db: pg.Pool,
  { dryRun, allowEmpty }: { readonly dryRun: boolean; readonly allowEmpty: boolean },
  log: Log
): Promise<void> {
  await demandInstalled(db);
  const { rows } = await db.query<{ state: CapabilityState }>(
    'SELECT media_private.workbench_capability_state() AS state'
  );
  const { enabled, missingEntities, current, trunk, waiting, problems } = rows[0]!.state;
  if (enabled) return log('模型和音视频能力早已启用，没有改动');
  if (missingEntities.length > 0)
    throw new Refusal(`工作台还没有登记这些实体，先运行 register-schema：${missingEntities.join('、')}`);
  if (problems.length > 0) throw new Refusal('主干上有发布不了的内容，改好、合并以后再启用：', problems);

  log(`现在公开的是 ${counted(current)}`);
  log(`启用后是 ${counted(trunk)}`);
  if (waiting.length > 0) log('这些已经公开，但连接没有密钥，设好之前不出现：');
  for (const { kind, name, connection } of waiting) log(`  - ${labels[kind]}「${name}」（连接「${connection}」）`);
  if (!allowEmpty && trunk.models + trunk.capabilities === 0 && current.models + current.capabilities > 0)
    throw new Refusal(
      '主干上没有能发布的模型和能力，启用会把线上现有的全部撤下。先在工作台里建好并设好密钥；确实要清空就加 --allow-empty'
    );

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT media_private.workbench_enable_capabilities($1)', [allowEmpty]);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  log(
    dryRun ? '可以启用，这次只是演练，没有改数据' : (
      '已启用：模型和音视频能力合并后就公开，旧页面不能再改。原来的配置已备份，disable-capabilities 能恢复'
    )
  );
}

/**
 * 停用能力部分以后，写回来的配置里如果有不合格的供应商地址，逐条说明要换掉哪些。只写名称，不写地址。
 *
 * 有一条不合格，接口就读不出整份目录。恢复本身不能因此拒绝，所以由做这件事的人马上改。
 */
export async function reportRestoredAddresses(db: pg.Pool | pg.PoolClient, log: Log): Promise<void> {
  const { rows } = await db.query<{ title: string; baseUrl: unknown }>(
    `SELECT e.title, e."baseUrl" FROM public.media_platform_configuration c CROSS JOIN LATERAL (
       SELECT 1 AS part, n, '图片模型「' || (item->>'name') || '」' AS title, item->'baseUrl' AS "baseUrl"
       FROM jsonb_array_elements(c.models) WITH ORDINALITY m(item, n)
       UNION ALL
       SELECT 2, n, '音视频能力「' || (item->>'label') || '」', item->'baseUrl'
       FROM jsonb_array_elements(c.capabilities) WITH ORDINALITY m(item, n)
     ) e WHERE c.id = 'default' ORDER BY e.part, e.n`
  );
  const unusable = rows.filter(({ baseUrl }) => !isProviderBaseUrl(baseUrl));
  if (unusable.length === 0) return;
  log('恢复的配置里有不合格的供应商地址，换掉之前整份目录都读不出来。马上在旧的「媒体平台」页改掉这些：');
  for (const { title } of unusable) log(`  - ${title}`);
}

/** 停用能力部分，写回启用前的配置；提示词模板照常合并发布。没启用时什么都不做。 */
export async function disableCapabilities(db: pg.Pool, log: Log): Promise<void> {
  await demandInstalled(db);
  const { rows } = await db.query<{ disabled: boolean }>(
    'SELECT media_private.workbench_disable_capabilities() AS disabled'
  );
  const disabled = rows[0]?.disabled ?? false;
  log(
    disabled ?
      '已停用：模型和音视频能力恢复成启用前的配置，旧页面可以改了。主干上的记录和密钥都保留'
    : '模型和音视频能力没有启用，没有改动'
  );
  if (disabled) await reportRestoredAddresses(db, log);
}
