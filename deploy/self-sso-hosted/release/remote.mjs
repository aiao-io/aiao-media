import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from './run.mjs';

const conclude = code => {
  if (code === 255) throw new Error('和服务器的连接断了。已经开始的操作会在服务器上继续做完，用 status 查看结果');
  if (code !== 0) throw new Error('服务器没有完成这次操作，原因见上面的输出');
};

async function follow(sshArgs) {
  const [code] = await once(spawn('ssh', sshArgs, { stdio: ['ignore', 'inherit', 'inherit'] }), 'close');
  conclude(code);
}

/** 打包一个目录传给远端命令。macOS 的扩展属性不带上，Linux 的 tar 不认识。 */
async function send(directory, sshArgs) {
  const archive = spawn('tar', ['--no-xattrs', '-czf', '-', '-C', directory, '.'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const remote = spawn('ssh', sshArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
  // 服务器提前拒绝时管道会先断，以远端的退出码为准
  const [[archived], [code]] = await Promise.all([
    once(archive, 'close'),
    once(remote, 'close'),
    pipeline(archive.stdout, remote.stdin).catch(() => undefined)
  ]);
  conclude(code);
  if (archived !== 0) throw new Error(`打包 ${directory} 失败（${archived}）`);
}

/**
 * 连接服务器。只认配置里写的那个主机公钥，不看也不改用户自己的 known_hosts。
 *
 * @param server - 环境配置的 `server` 一段。
 * @param key - 发布专用私钥的内容；不给就用 `identityFile`，再没有就按这台电脑平时登录服务器的方式。
 */
export async function connect({ ssh, port = 22, identityFile, hostKey, root }, key) {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-ssh-'));
  const file = (name, content) => writeFile(join(directory, name), content, { mode: 0o600 });
  const host = ssh.split('@')[1];
  await file('known_hosts', `${port === 22 ? host : `[${host}]:${port}`} ${hostKey}\n`);
  if (key) await file('key', `${key.trim()}\n`);
  const identity = key ? ['-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-i', join(directory, 'key')] : [];
  if (!key && identityFile) identity.push('-i', identityFile);
  const options = [
    ...['-p', String(port), '-T', '-o', `UserKnownHostsFile=${join(directory, 'known_hosts')}`],
    ...['-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=yes'],
    ...['-o', `HostKeyAlgorithms=${hostKey.split(' ')[0].replace('ssh-rsa', 'rsa-sha2-512,rsa-sha2-256')}`],
    ...['-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=8'],
    // 一次安装要连很多回，共用一个连接
    ...['-o', 'ControlMaster=auto', '-o', `ControlPath=${join(directory, 'c')}`, '-o', 'ControlPersist=60'],
    ...identity,
    ssh
  ];
  const agent = args => [`${root}/bin/aiao-deploy`, ...args].join(' ');
  return {
    /** 执行一段命令，返回输出。 */
    run: (command, input) => run('ssh', [...options, command], { input }),
    /** 执行一段命令，输出直接显示。 */
    show: command => follow([...options, command]),
    /** 执行部署程序，输出直接显示。 */
    agent: args => follow([...options, agent(args)]),
    /** 把一个目录交给部署程序。 */
    sendToAgent: (path, args) => send(path, [...options, agent(args)]),
    /** 把一个目录交给一段命令的标准输入。 */
    send: (path, command) => send(path, [...options, command]),
    /** 给需要自己接管道的调用方：执行这段命令的 ssh 参数。 */
    command: command => [...options, command],
    close: async () => {
      await run('ssh', ['-O', 'exit', ...options]).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  };
}
