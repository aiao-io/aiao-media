import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** 执行一个命令，返回标准输出；失败时报错里带上它最后说的几行。 */
export async function run(command, args, { input = '', env = {}, cwd, output } = {}) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', output ?? 'pipe', 'pipe']
  });
  const text = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'])
    child[name]?.setEncoding('utf8').on('data', chunk => {
      text[name] += chunk;
    });
  // 命令没读完输入就退出时，以退出码为准
  child.stdin.on('error', () => undefined);
  child.stdin.end(input);
  const [code] = await once(child, 'close');
  if (code === 0) return text.stdout;
  const reason = (text.stderr || text.stdout).trim().split('\n').slice(-12).join('\n');
  throw new Error(`${command} ${args.find(value => !value.startsWith('-')) ?? ''} 失败（${code}）：\n${reason}`);
}

/** 执行一个命令，它的输出直接显示出来。 */
export async function show(command, args, { env = {}, cwd } = {}) {
  const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
  const [code] = await once(child, 'close');
  if (code !== 0) throw new Error(`${command} ${args.join(' ')} 失败（${code}）`);
}
