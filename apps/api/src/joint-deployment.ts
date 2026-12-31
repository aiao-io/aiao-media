import { readMediaPlatformSso, type MediaPlatformSso } from '@aiao-media/api-contracts';
import { assertRuntimeReady, assertUnprivileged, ssoService, type SsoDatabase } from './sso-service.ts';
import type { RelayTaskNamespace, WorkerEnv } from './worker-env.ts';

/** Hyperdrive 绑定里只用到连接串。 */
export type HyperdriveBinding = Pick<Hyperdrive, 'connectionString'>;

/** Cloudflare 上联合部署的绑定。`MEDIA_SSO_SETTINGS` 是 JSON 变量，内容和自托管的 `sso.json` 相同。 */
export interface JointBindings extends WorkerEnv {
  MEDIA_SSO_SETTINGS?: unknown;
  HYPERDRIVE?: HyperdriveBinding;
  MEDIA_WORKBENCH?: RelayTaskNamespace;
  /** 命令服务专用角色的连接串，只传给容器。 */
  MEDIA_WORKBENCH_DATABASE_URL?: string;
  /** 当前 Worker 版本。命令服务的容器靠它知道自己是不是旧版本启动的。 */
  CF_VERSION_METADATA?: Pick<WorkerVersionMetadata, 'id'>;
}

/** 开一个连接做一件事，不管成没成都关掉。测试里换成进程内的数据库。 */
export type Connect = <T>(binding: HyperdriveBinding, work: (database: SsoDatabase) => Promise<T>) => Promise<T>;

/** 核对过设置的联合部署。 */
export interface JointDeployment {
  config: MediaPlatformSso;
  /** 唯一的公开来源，取自登记过的登录回调。 */
  origin: string;
  /** 业务代码用的环境，和 Node 的联合部署给的一样。 */
  environment: WorkerEnv;
  ready(): Promise<boolean>;
}

/**
 * 读联合部署的设置，缺一项都不行。
 *
 * @throws 没有设置、设置无效，或者环境里有高权限凭据；消息里没有凭据的内容
 */
export function jointSettings(env: JointBindings) {
  assertUnprivileged(env);
  const config = readMediaPlatformSso(env.MEDIA_SSO_SETTINGS);
  if (!config) throw new Error('Joint deployment requires the JSON variable MEDIA_SSO_SETTINGS');
  return { config, origin: new URL(config.redirectUris[0]).origin };
}

// Worker 没有启动这一步。Node 在启动时做的核对放到第一次用数据库之前，同一个绑定通过以后不再重复
const verified = new WeakSet<HyperdriveBinding>();

/**
 * 从 Worker 的原始绑定建出联合部署的环境。请求入口和持久对象拿到的都是原始绑定，各自调用。
 *
 * @throws 同 {@link jointSettings}，或者没有绑定 Hyperdrive；不会退回自己的账号服务
 */
export function jointDeployment(env: JointBindings, connect: Connect): JointDeployment {
  const { config, origin } = jointSettings(env);
  const binding = env.HYPERDRIVE;
  if (!binding?.connectionString) throw new Error('Joint deployment requires the HYPERDRIVE binding');
  const verify = async (database: SsoDatabase) => {
    await assertRuntimeReady(database, config);
    verified.add(binding);
  };
  const query: SsoDatabase['query'] = (sql, values) =>
    connect(binding, async database => {
      if (!verified.has(binding)) await verify(database).catch(report);
      return database.query(sql, values);
    });
  return {
    config,
    origin,
    environment: {
      ...env,
      HYPERDRIVE: undefined,
      MEDIA_SSO_SETTINGS: undefined,
      MEDIA_WORKBENCH: undefined,
      MEDIA_WORKBENCH_DATABASE_URL: undefined,
      MEDIA_INSTALLATION: undefined,
      MEDIA_BILLING_MODE: undefined,
      MEDIA_ALLOW_DESKTOP_ORIGIN: 'false',
      MEDIA_SUPABASE_URL: config.url,
      MEDIA_SUPABASE_ANON_KEY: config.anonKey,
      MEDIA_PLATFORM_SSO: config,
      MEDIA_SSO_SERVICE: ssoService({ query })
    },
    ready: () =>
      connect(binding, verify).then(
        () => true,
        () => false
      )
  };
}

/** 业务接口只回「暂不可用」，原因写进日志。 */
function report(error: Error): never {
  console.error(error.message);
  throw error;
}
