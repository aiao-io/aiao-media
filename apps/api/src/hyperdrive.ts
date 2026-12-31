import { Client } from 'pg';
import type { Connect } from './joint-deployment.ts';

/**
 * 每次调用新建一个 `pg` 连接，用完就关：Worker 的连接不能跨请求使用，真正的连接池在 Hyperdrive 那边。
 *
 * 创建 Hyperdrive 时要关掉查询缓存（`--caching-disabled`）：默认会把读语句的结果留 60 秒，改了模型、上限和供应商密钥以后还会读到旧的。
 * 这里只设自己这边的超时。Hyperdrive 没有写明接受 `statement_timeout` 这样的启动参数，数据库那边的上限设在登录账号上。
 */
export const withHyperdrive: Connect = async (binding, work) => {
  const client = new Client({
    connectionString: binding.connectionString,
    connectionTimeoutMillis: 3000,
    query_timeout: 6000
  });
  // 没有语句在跑时断开会从这里报；下一条语句自己会失败
  client.on('error', () => undefined);
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.end();
  }
};
