import {
  isGenerationUuid,
  validateAsrGenerationJobSummary,
  validateAudioGenerationJobSummary,
  validateGenerationJobRequest,
  validateMusicGenerationJobSummary,
  validateVideoGenerationJobSummary,
  type AsrGenerationJobSummary,
  type AsrJobRequest,
  type AudioGenerationJobSummary,
  type AudioJobRequest,
  type GenerationJobRequest,
  type MusicGenerationJobSummary,
  type MusicJobRequest,
  type VideoGenerationJobSummary,
  type VideoJobRequest
} from '@aiao-media/api-contracts';

export type MediaSubmissionRequest = AudioJobRequest | AsrJobRequest | MusicJobRequest | VideoJobRequest;
export type MediaSubmissionJob =
  AudioGenerationJobSummary | AsrGenerationJobSummary | MusicGenerationJobSummary | VideoGenerationJobSummary;
export interface LocalMediaSubmission {
  key: string;
  idempotencyKey: string;
  kind: 'audio' | 'video';
  operation: MediaSubmissionRequest['operation'];
  request: MediaSubmissionRequest;
  createdAt: string;
  firstSentAt: string | null;
  jobId: string | null;
  resultHandled: boolean;
  revision: number;
}
export interface MediaSubmissionBook {
  version: 1;
  submissions: LocalMediaSubmission[];
}
export class MediaSubmissionError extends Error {
  constructor(message = '媒体提交日志无效；停止提交，不用空日志覆盖或重复生成。') {
    super(message);
  }
}
/** 提交过的结果还不知道。可能是另一个账号提交的，所以不叫人去核对。 */
export const duplicateSubmission =
  '同样的内容已经提交过，还不知道有没有结果，不会再提交一次。要生成，请改一下内容再提交。';
/** 登记以后、发送之前被另一个窗口换掉了，什么都没有发出去。 */
export const replacedSubmission = '媒体意图已变化；请重新读取日志，不发送新请求。';
const timestamp = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MediaSubmissionError();
  return value as Record<string, unknown>;
};
const keys = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) => {
  const allowed = new Set([...required, ...optional]);
  if (
    required.some(key => !Object.prototype.hasOwnProperty.call(value, key)) ||
    Object.keys(value).some(key => !allowed.has(key))
  )
    throw new MediaSubmissionError();
};
function requestOperation(value: GenerationJobRequest): MediaSubmissionRequest['operation'] {
  if (!['text-to-speech', 'speech-to-text', 'text-to-music', 'text-to-video'].includes(value.operation))
    throw new MediaSubmissionError();
  return value.operation as MediaSubmissionRequest['operation'];
}
function validateRequest(value: unknown): MediaSubmissionRequest {
  const request = validateGenerationJobRequest(value);
  if (request.kind === 'image') throw new MediaSubmissionError('图片提交使用图片日志。');
  requestOperation(request);
  return request;
}
function validateJob(value: unknown): MediaSubmissionJob {
  const job = object(value);
  const request = validateRequest(job['request']);
  if (request.operation === 'speech-to-text') return validateAsrGenerationJobSummary(value);
  if (request.operation === 'text-to-speech') return validateAudioGenerationJobSummary(value);
  if (request.operation === 'text-to-music') return validateMusicGenerationJobSummary(value);
  return validateVideoGenerationJobSummary(value);
}
function requestIdentity(value: MediaSubmissionRequest): string {
  return JSON.stringify(value);
}
function validateSubmission(value: unknown): LocalMediaSubmission {
  const input = object(value);
  keys(input, [
    'key',
    'idempotencyKey',
    'kind',
    'operation',
    'request',
    'createdAt',
    'firstSentAt',
    'jobId',
    'resultHandled',
    'revision'
  ]);
  const request = validateRequest(input['request']);
  if (
    !isGenerationUuid(input['key']) ||
    !isGenerationUuid(input['idempotencyKey']) ||
    input['kind'] !== request.kind ||
    input['operation'] !== request.operation ||
    !timestamp(input['createdAt']) ||
    (input['firstSentAt'] !== null &&
      (!timestamp(input['firstSentAt']) || Date.parse(input['firstSentAt']) < Date.parse(input['createdAt']))) ||
    (input['jobId'] !== null && !isGenerationUuid(input['jobId'])) ||
    typeof input['resultHandled'] !== 'boolean' ||
    typeof input['revision'] !== 'number' ||
    !Number.isSafeInteger(input['revision']) ||
    input['revision'] < 1
  )
    throw new MediaSubmissionError();
  return {
    key: input['key'],
    idempotencyKey: input['idempotencyKey'],
    kind: input['kind'],
    operation: input['operation'],
    request,
    createdAt: input['createdAt'],
    firstSentAt: input['firstSentAt'],
    jobId: input['jobId'],
    resultHandled: input['resultHandled'],
    revision: input['revision']
  } as LocalMediaSubmission;
}

/** 一份副本里最多记这么多条。 */
const limit = 32;

export function validateMediaSubmissionBook(value: unknown): MediaSubmissionBook {
  const input = object(value);
  keys(input, ['version', 'submissions']);
  if (input['version'] !== 1 || !Array.isArray(input['submissions']) || input['submissions'].length > limit)
    throw new MediaSubmissionError();
  const submissions = input['submissions'].map(validateSubmission);
  const ids = new Set(submissions.map(item => item.key));
  const idempotencyKeys = new Set(submissions.map(item => item.idempotencyKey));
  if (ids.size !== submissions.length || idempotencyKeys.size !== submissions.length) throw new MediaSubmissionError();
  return { version: 1, submissions };
}

/** 发请求之前一定先记下发送时间，没有就是没发出去：页面中途关掉，或者任务没写进本机。 */
const unsent = (submission: LocalMediaSubmission): boolean => submission.firstSentAt === null;

/** 还有没处理完的相同内容就不收；没发出去的换成新的，另一个标签页正要发它时，会停在记发送时间那一步。 */
export function createMediaSubmission(
  book: MediaSubmissionBook,
  request: MediaSubmissionRequest,
  now = new Date()
): LocalMediaSubmission {
  const validated = validateRequest(request);
  const same = book.submissions.filter(
    submission => !submission.resultHandled && requestIdentity(submission.request) === requestIdentity(validated)
  );
  if (same.some(submission => !unsent(submission))) throw new MediaSubmissionError(duplicateSubmission);
  const submission: LocalMediaSubmission = {
    key: crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
    kind: validated.kind,
    operation: validated.operation,
    request: validated,
    createdAt: now.toISOString(),
    firstSentAt: null,
    jobId: null,
    resultHandled: false,
    revision: 1
  };
  const kept = book.submissions.filter(item => !same.includes(item));
  // 满了先去掉最旧的、处理完的，再去掉最旧的、没发出去的；发过又没处理完的还要靠它核对，不能丢
  while (kept.length >= limit) {
    const handled = kept.map(item => item.resultHandled).lastIndexOf(true);
    const index = handled < 0 ? kept.map(unsent).lastIndexOf(true) : handled;
    if (index < 0) throw new MediaSubmissionError(`已有 ${limit} 个媒体任务没有处理完，请先处理它们再提交。`);
    kept.splice(index, 1);
  }
  book.submissions = [submission, ...kept];
  return submission;
}

export function markMediaSubmissionSent(
  book: MediaSubmissionBook,
  key: string,
  now = new Date()
): LocalMediaSubmission {
  const submission = book.submissions.find(item => item.key === key);
  if (!submission) throw new MediaSubmissionError(replacedSubmission);
  const sent = submission.firstSentAt === null ? null : Date.parse(submission.firstSentAt);
  if (sent !== null && (now.getTime() < sent || now.getTime() >= sent + 24 * 60 * 60 * 1000))
    throw new MediaSubmissionError('原提交已超出安全核对期限或本机时钟回退；请核对任务及账单，不再次提交。');
  if (now.getTime() < Date.parse(submission.createdAt))
    throw new MediaSubmissionError('本机时钟回退；未发送媒体请求。');
  if (submission.firstSentAt === null) {
    submission.firstSentAt = now.toISOString();
    submission.revision += 1;
  }
  return submission;
}

export function confirmMediaSubmission(
  book: MediaSubmissionBook,
  key: string,
  value: MediaSubmissionJob
): MediaSubmissionJob {
  const submission = book.submissions.find(item => item.key === key);
  if (!submission || !submission.firstSentAt) throw new MediaSubmissionError('媒体回执与持久意图不一致。');
  const job = validateJob(value);
  if (
    job.request.operation !== submission.operation ||
    job.request.kind !== submission.kind ||
    requestIdentity(job.request) !== requestIdentity(submission.request)
  )
    throw new MediaSubmissionError('媒体回执与持久意图不一致；保留原日志，不允许新提交。');
  submission.jobId = job.id;
  submission.resultHandled = false;
  submission.revision += 1;
  return job;
}

export function markMediaSubmissionHandled(book: MediaSubmissionBook, jobId: string): LocalMediaSubmission {
  const submission = book.submissions.find(item => item.jobId === jobId);
  if (!submission) throw new MediaSubmissionError('媒体结果没有对应的本机提交意图。');
  submission.resultHandled = true;
  submission.revision += 1;
  return submission;
}

/** 请求没有发出去，不用留着核对。发过的不能撤：平台可能接了单。 */
export function discardUnsentMediaSubmission(book: MediaSubmissionBook, key: string): void {
  const index = book.submissions.findIndex(item => item.key === key && unsent(item));
  if (index < 0) throw new MediaSubmissionError('媒体意图已变化；请重新读取日志。');
  book.submissions.splice(index, 1);
}

export function migrateLegacyMediaSubmission(value: unknown): LocalMediaSubmission | null {
  if (!value) return null;
  const input = object(value);
  const request = validateRequest(input['request']);
  const key = input['key'];
  const createdAt = input['createdAt'];
  const firstSentAt = input['firstSentAt'];
  if (!isGenerationUuid(key) || !timestamp(createdAt) || (firstSentAt !== null && !timestamp(firstSentAt)))
    throw new MediaSubmissionError();
  return {
    key,
    idempotencyKey: key,
    kind: request.kind,
    operation: request.operation,
    request,
    createdAt,
    firstSentAt,
    jobId: null,
    resultHandled: false,
    revision: 1
  };
}
