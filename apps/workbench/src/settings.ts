import { open } from 'node:fs/promises';
import { errorCode, Refusal } from './refusal.ts';

/** 设置都来自环境变量，名字以协作包的为准；协作包没有的才由媒体另起。 */
export type Environment = Readonly<Record<string, string | undefined>>;

/** 必填的设置。空串等同没给：compose 模板里没填的变量就是空串。 */
export function required(env: Environment, name: string): string {
  const value = env[name];
  if (!value) throw new Refusal(`缺少环境变量 ${name}`);
  return value;
}

/** 必填的账号标识。 */
export function requiredAccount(env: Environment, name: string): string {
  const value = required(env, name);
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) throw new Refusal(`${name} 要填账号的 UUID，全小写`);
  return value;
}

/**
 * 口令和连接串：取自 `<名字>`，或者 `<名字>_FILE` 指向的只读文件。
 *
 * 命令行参数在进程列表里人人可见，所以不从参数取；报错只写变量名，不写内容。
 */
export async function secret(env: Environment, name: string): Promise<string> {
  const path = env[`${name}_FILE`];
  if (!path) {
    if (!env[name]) throw new Refusal(`缺少环境变量 ${name}，或者用 ${name}_FILE 指向存放它的文件`);
    return env[name];
  }
  if (env[name]) throw new Refusal(`${name} 和 ${name}_FILE 只能给一个`);
  // 只打开一次：查权限和读内容的是同一个文件，中间不会被换掉
  let file;
  try {
    file = await open(path);
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0)
      throw new Refusal(`${name}_FILE 要指向一个文件，而且只有属主能读（权限 0400 或 0600）`);
    const value = (await file.readFile('utf8')).trim();
    if (!value) throw new Refusal(`${name}_FILE 指向的文件是空的`);
    return value;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal(`读不了 ${name}_FILE 指向的文件（${errorCode(error) ?? '未知原因'}）`);
  } finally {
    await file?.close();
  }
}
