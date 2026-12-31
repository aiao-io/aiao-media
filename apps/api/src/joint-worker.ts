import { withHyperdrive } from './hyperdrive.ts';
import { jointDeployment, type JointBindings, type JointDeployment } from './joint-deployment.ts';
import { serveSite } from './joint-site.ts';
import worker from './local-first-worker.ts';
import { response } from './product-http.ts';
import { RelayTask as MediaRelayTask, relayTaskLimits } from './relay-task.ts';
import { forwardCommand } from './workbench-container.ts';

export { WorkbenchContainer } from './workbench-container.ts';

/** 联合部署的设置；有问题时把原因写进日志，返回空。 */
function configured(env: JointBindings): JointDeployment | undefined {
  try {
    return jointDeployment(env, withHyperdrive);
  } catch (error) {
    console.error(`Joint deployment is misconfigured: ${error instanceof Error ? error.message : 'unknown error'}`);
    return undefined;
  }
}
const misconfigured = () => response({ error: '服务配置不完整，请联系管理员。' }, 503);

/**
 * 联合部署的生成任务。持久对象拿到的是原始绑定，在这里补上统一登录和账本再交给原来的任务。
 *
 * 设置有问题时不接请求，闹钟推迟再试：构造时直接报错的话，平台重试几次就放弃，占着的积分没有人退。
 */
export class RelayTask {
  private readonly ctx: DurableObjectState;
  private readonly task?: MediaRelayTask;
  constructor(ctx: DurableObjectState, env: JointBindings) {
    this.ctx = ctx;
    const joint = configured(env);
    if (joint) this.task = new MediaRelayTask(ctx, { ...joint.environment, RELAY_RESULTS: env.RELAY_RESULTS! });
  }
  async fetch(request: Request): Promise<Response> {
    return this.task ? this.task.fetch(request) : misconfigured();
  }
  async alarm() {
    if (this.task) return this.task.alarm();
    await this.ctx.storage.setAlarm(Date.now() + relayTaskLimits.creditRetryMs);
  }
}

/** 登记过的来源之外都不接。只有打开页面时把 http 转到 https，和自托管的入口一样。 */
function wrongOrigin(request: Request, url: URL, origin: string) {
  const secure = new URL(url);
  secure.protocol = 'https:';
  if (secure.origin !== origin || request.method !== 'GET') return new Response(null, { status: 400 });
  return new Response(null, { status: 308, headers: { location: secure.href } });
}

/** Cloudflare 上联合部署的入口：产品接口和 Node 共用同一份，另外负责页面、健康检查和命令服务的转发。 */
export default {
  async fetch(request: Request, env: JointBindings): Promise<Response> {
    const joint = configured(env);
    if (!joint) return misconfigured();
    const url = new URL(request.url);
    if (url.origin !== joint.origin) return wrongOrigin(request, url, joint.origin);
    if (url.pathname === '/api/health') {
      const ok = await joint.ready();
      return response({ ok }, ok ? 200 : 503);
    }
    if (url.pathname.startsWith('/collaboration-api/')) return forwardCommand(request, env);
    if (url.pathname.startsWith('/api/')) return worker.fetch(request, joint.environment);
    return serveSite(request, env.ASSETS!);
  }
} satisfies ExportedHandler<JointBindings>;
