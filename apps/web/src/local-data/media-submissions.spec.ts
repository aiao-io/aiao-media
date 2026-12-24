import { describe, expect, it } from 'vitest';
import {
  createMediaSubmission,
  discardUnsentMediaSubmission,
  markMediaSubmissionHandled,
  markMediaSubmissionSent,
  validateMediaSubmissionBook,
  type MediaSubmissionBook
} from './media-submissions';

const request = {
  kind: 'audio' as const,
  operation: 'text-to-speech' as const,
  providerInstanceId: '10000000-0000-4000-8000-000000000001',
  providerRevision: 1,
  modelId: 'fixture-tts',
  language: 'zh-CN',
  voiceId: 'alloy',
  speed: 1,
  text: '你好'
};

describe('媒体统一提交日志', () => {
  it('允许多个不同意图，并阻止相同请求重复提交', () => {
    const book = { version: 1 as const, submissions: [] };
    const first = createMediaSubmission(book, request, new Date('2026-11-20T00:00:00.000Z'));
    createMediaSubmission(book, { ...request, text: '另一个任务' }, new Date('2026-11-20T00:00:01.000Z'));
    expect(book.submissions).toHaveLength(2);
    expect(() => createMediaSubmission(book, request)).toThrow('相同');
    const restored = validateMediaSubmissionBook(JSON.parse(JSON.stringify(book)));
    expect(restored.submissions.find(item => item.key === first.key)).toEqual(first);
  });

  it('记录满了先去掉最旧的、处理完的；都没处理完就不收新的', () => {
    const book: MediaSubmissionBook = { version: 1, submissions: [] };
    const submit = (text: string) => createMediaSubmission(book, { ...request, text });
    const all = Array.from({ length: 32 }, (_, index) => submit(`第 ${index} 个`));
    expect(() => submit('再来一个')).toThrow('没有处理完');
    expect(book.submissions).toHaveLength(32);
    for (const submission of all.slice(1)) submission.resultHandled = true;
    const latest = submit('再来一个');
    const keys = validateMediaSubmissionBook(JSON.parse(JSON.stringify(book))).submissions.map(item => item.key);
    expect([keys.length, keys[0], keys.includes(all[0].key), keys.includes(all[1].key)]).toEqual([
      32,
      latest.key,
      true,
      false
    ]);
  });

  it('没发出去的可以撤掉，同样的内容能再提交；平台给过说法的不能撤', () => {
    const book: MediaSubmissionBook = { version: 1, submissions: [] };
    const submission = createMediaSubmission(book, request);
    discardUnsentMediaSubmission(book, submission.key);
    expect(book.submissions).toEqual([]);
    const again = createMediaSubmission(book, request);
    again.jobId = '10000000-0000-4000-8000-000000000010';
    expect(() => discardUnsentMediaSubmission(book, again.key)).toThrow();
    expect(book.submissions).toEqual([again]);
  });

  it('发送和本机处理只更新日志，不覆盖请求快照', () => {
    const book = { version: 1 as const, submissions: [] };
    const submission = createMediaSubmission(book, request);
    markMediaSubmissionSent(book, submission.key);
    submission.jobId = '10000000-0000-4000-8000-000000000010';
    markMediaSubmissionHandled(book, submission.jobId);
    const restored = validateMediaSubmissionBook(JSON.parse(JSON.stringify(book)));
    expect(restored.submissions[0].request).toEqual(request);
    expect(restored.submissions[0].resultHandled).toBe(true);
  });
});
