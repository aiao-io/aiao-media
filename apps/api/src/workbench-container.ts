import { jointSettings, type JointBindings } from './joint-deployment.ts';
import { response } from './product-http.ts';

const port = 8790;
/** 这么久没有命令就让容器退出，下一条命令再启动。 */
const idleMs = 10 * 60 * 1000;
const commandPath = /^\/collaboration-api\/(?:config|teams(?:\/.*)?|workspaces(?:\/.*)?)$/;
const unavailable = () => response({ error: '命令服务暂不可用，请稍后重试。' }, 502);
function failed(error: unknown) {
  console.error(`Workbench service unavailable: ${error instanceof Error ? error.message : 'unknown error'}`);
  return unavailable();
}

type Running = Pick<Container, 'running' | 'images' | 'start' | 'inspect' | 'destroy' | 'setInactivityTimeout'> & {
  getTcpPort(port: number): Pick<Fetcher, 'fetch'>;
};

/** 命令服务的持久对象用到的运行时接口。 */
export interface WorkbenchContainerContext {
  container?: Running;
}

/**
 * 工作台命令服务的容器。服务没有状态，全站共用一个实例：第一条命令来时启动，空闲以后退出。
 *
 * 连接串在启动时作为环境变量交给容器，不写日志。服务自己核对数据库用户和权限，不合格就退出，这里回 502。
 */
export class WorkbenchContainer {
  private readonly ctx: WorkbenchContainerContext;
  private readonly env: JointBindings;
  private readonly probe: { attempts: number; intervalMs: number };
  private starting?: Promise<void>;
  private ready = false;
  constructor(ctx: WorkbenchContainerContext, env: JointBindings, probe = { attempts: 100, intervalMs: 200 }) {
    this.ctx = ctx;
    this.env = env;
    this.probe = probe;
  }
  async fetch(request: Request): Promise<Response> {
    const { container } = this.ctx;
    if (!container) return failed(new Error('the Worker has no container configured'));
    this.starting ??= this.start(container).finally(() => {
      this.starting = undefined;
    });
    try {
      await this.starting;
      const url = new URL(request.url);
      return await container
        .getTcpPort(port)
        .fetch(new Request(`http://workbench${url.pathname}${url.search}`, request));
    } catch (error) {
      return failed(error);
    }
  }
  private async start(container: Running) {
    if (this.ready && container.running) return;
    this.ready = false;
    const options = this.options(container);
    // 平台不会替换正在跑的容器：发布新镜像、换连接串都会产生新的 Worker 版本，版本不同就停掉重来
    const current = await container.inspect();
    if (current && current.labels.version !== options.labels.version) await container.destroy();
    if (!container.running) container.start(options);
    await container.setInactivityTimeout(idleMs);
    await this.untilReady(container);
    this.ready = true;
  }
  private options(container: Running) {
    const { config, origin } = jointSettings(this.env);
    const { MEDIA_WORKBENCH_DATABASE_URL: database, CF_VERSION_METADATA: version } = this.env;
    if (!database) throw new Error('the secret MEDIA_WORKBENCH_DATABASE_URL is not set');
    if (!version) throw new Error('the Worker has no CF_VERSION_METADATA binding');
    return {
      image: container.images.service,
      instance: 'lite',
      enableInternet: true,
      labels: { version: version.id },
      env: {
        SUPABASE_URL: config.url,
        SUPABASE_ANON_KEY: config.anonKey,
        ADMIN_PUBLIC_SUPABASE_URL: config.url,
        ADMIN_DATABASE_URL: database,
        ADMIN_ALLOWED_ORIGINS: origin,
        ADMIN_API_HOST: '0.0.0.0',
        ADMIN_API_PORT: String(port)
      }
    } satisfies ContainerStartupOptions;
  }
  /** `start()` 只是要求启动，服务应答了才能接命令。一直不行就停掉，下一条命令从头再来。 */
  private async untilReady(container: Running) {
    for (let attempt = 0; attempt < this.probe.attempts && container.running; attempt++) {
      if (await listening(container)) return;
      await new Promise(resolve => setTimeout(resolve, this.probe.intervalMs));
    }
    if (!container.running) throw new Error('the container exited before it was ready');
    await container.destroy();
    throw new Error('the container did not become ready in time');
  }
}

/**
 * 服务核对完数据库才开始监听，所以应答就是就绪。
 *
 * 不问 `/collaboration-api/health`：它把身份服务也算进去，身份服务断开时会把好好的容器当成坏的停掉。
 */
function listening(container: Running): Promise<boolean> {
  return container
    .getTcpPort(port)
    .fetch('http://workbench/collaboration-api/config', { signal: AbortSignal.timeout(1000) })
    .then(
      async reply => {
        await reply.body?.cancel();
        return reply.ok;
      },
      () => false
    );
}

/** 只转发管理端用到的三类路径，和自托管入口一致；健康检查和以后新增的路径外部都访问不到。没启用时马上回 502。 */
export async function forwardCommand(request: Request, env: JointBindings): Promise<Response> {
  if (!commandPath.test(new URL(request.url).pathname)) return response({ error: 'Unknown API' }, 404);
  const service = env.MEDIA_WORKBENCH;
  return service ? service.get(service.idFromName('workbench')).fetch(request).catch(failed) : unavailable();
}
