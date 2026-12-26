import { nativeSchema } from '../platform/local-backend';
import { LocalMediaError } from './local-media-error';

/**
 * 工作区的数据版本，只升不降。旧应用遇到不认识的版本就停止读写，原数据不动。
 *
 * - 1：最初的版本
 * - 2：有 JPEG 图片
 * - 3：有图文成片工程
 */
export type LocalSchemaVersion = 1 | 2 | 3;
const latest: LocalSchemaVersion = 3;

const schemaKey = (userId: string) => `aiao-local-schema-${userId}`;

function readVersion(userId: string): number | null {
  const value = localStorage.getItem(schemaKey(userId));
  if (value === null) return null;
  const version = Number(value);
  if (String(version) !== value || !Number.isInteger(version) || version < 1 || version > latest)
    throw new LocalMediaError('incompatible', '本机数据版本与此应用不兼容，请更新应用后重试；原数据未更改。');
  return version;
}

/** This marker must be checked under the workspace lock before opening or using
 * the database. Future incompatible migrations must raise it before changing
 * data. An old, already open tab must stop too; never lower or remove the marker.
 * Releases predating this guard are not safe rollback targets.
 */
export async function assertLocalSchema(userId: string): Promise<void> {
  await nativeSchema(userId);
  if (readVersion(userId) === null) localStorage.setItem(schemaKey(userId), '1');
}

/**
 * 写入旧应用读不懂的数据之前，先提高版本标记。要在工作区锁内调用。
 *
 * @param failure - 标记写不进去时给用户看的说明，要讲清什么没有保存
 */
export async function raiseLocalSchema(userId: string, version: LocalSchemaVersion, failure: string): Promise<void> {
  await nativeSchema(userId, version);
  if ((readVersion(userId) ?? 0) >= version) return;
  try {
    localStorage.setItem(schemaKey(userId), String(version));
  } catch {
    throw new LocalMediaError('unavailable', failure);
  }
}
