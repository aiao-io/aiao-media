import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

/** 用仓库锁定的 Wrangler 发布一份准备好的配置，输出按行转发，退出码作为本进程的退出码。 */
export function deployWithWrangler(file, args) {
  const child = spawn('pnpm', ['exec', 'wrangler', 'deploy', '--config', file, ...args], {
    cwd: resolve(import.meta.dirname, '../../apps/web'),
    stdio: ['inherit', 'pipe', 'pipe']
  });
  for (const [stream, output] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr]
  ]) {
    createInterface({ input: stream }).on('line', line => output.write(`${line}\n`));
  }
  child.on('error', () => {
    console.error('Unable to start Wrangler');
    process.exitCode = 1;
  });
  child.on('exit', code => {
    process.exitCode = code ?? 1;
  });
}
