export type ImagePauseReason = 'read-only' | 'file-limit' | 'authorization' | 'quota';

/** 传输层保留原始 HTTP 状态，响应正文能进一步区分只读事务和单文件限制。 */
export class ImageTransferError extends Error {
  readonly pauseReason?: ImagePauseReason;
  constructor(
    readonly status: number,
    message: string,
    reason?: ImagePauseReason
  ) {
    super(message);
    if (reason) this.pauseReason = reason;
    else if (status === 401 || status === 403) this.pauseReason = 'authorization';
    else if (status === 413) this.pauseReason = 'file-limit';
    else if (status === 507) this.pauseReason = 'quota';
  }
}

/** 远端移除作品或文件版本后拒绝旧上传。 */
export class RemovedImageError extends Error {}

/** 存储服务的行级权限不通过时答 HTTP 400，真正的状态写在正文里。 */
export const storageDenied = (body: { statusCode?: unknown; code?: unknown } | null): boolean =>
  body?.code === 'AccessDenied' && (body.statusCode === '403' || body.statusCode === 403);

/** 图片请求是不是因为没有权限被拒。不读走响应正文。 */
export async function accessDenied(response: Response): Promise<boolean> {
  if (response.status !== 400) return response.status === 401 || response.status === 403;
  return storageDenied(
    await response
      .clone()
      .json()
      .catch(() => null)
  );
}
