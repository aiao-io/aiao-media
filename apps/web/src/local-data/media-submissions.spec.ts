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
    markMediaSubmissionSent(book, first.key, new Date('2026-11-20T00:00:00.000Z'));
    createMediaSubmission(book, { ...request, text: '另一个任务' }, new Date('2026-11-20T00:00:01.000Z'));
    expect(book.submissions).toHaveLength(2);
    expect(() => createMediaSubmission(book, request)).toThrow('同样的内容已经提交过');
    const restored = validateMediaSubmissionBook(JSON.parse(JSON.stringify(book)));
    expect(restored.submissions.find(item => item.key === first.key)).toEqual(first);
  });

  it('记录满了先去掉最旧的、处理完的；都没处理完就不收新的', () => {
    const book: MediaSubmissionBook = { version: 1, submissions: [] };
    const submit = (text: string) => createMediaSubmission(book, { ...request, text });
    const all = Array.from({ length: 32 }, (_, index) => submit(`第 ${index} 个`));
    for (const { key } of all) markMediaSubmissionSent(book, key);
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

  it('没发出去的可以撤掉；发过的不能撤，可能真的扣过积分', () => {
    const book: MediaSubmissionBook = { version: 1, submissions: [] };
    const submission = createMediaSubmission(book, request);
    discardUnsentMediaSubmission(book, submission.key);
    expect(book.submissions).toEqual([]);
    const sent = createMediaSubmission(book, request);
    markMediaSubmissionSent(book, sent.key);
    expect(() => discardUnsentMediaSubmission(book, sent.key)).toThrow();
    expect(book.submissions).toEqual([sent]);
  });

  it('没发出去的不挡住同样的内容，换成新的；原来那次再要发送就停下', () => {
    const book: MediaSubmissionBook = { version: 1, submissions: [] };
    const abandoned = createMediaSubmission(book, request);
    const next = createMediaSubmission(book, request);
    expect(book.submissions).toEqual([next]);
    expect(() => markMediaSubmissionSent(book, abandoned.key)).toThrow('不发送新请求');
    markMediaSubmissionSent(book, next.key);
    expect(() => createMediaSubmission(book, request)).toThrow('同样的内容已经提交过');
  });

  it('记录满了，没有处理完的可去时去掉最旧的、没发出去的；发过的不去', () => {
    const book: MediaSubmissionBook = { version: 1, submissions: [] };
    const submit = (text: string) => createMediaSubmission(book, { ...request, text });
    const all = Array.from({ length: 32 }, (_, index) => submit(`第 ${index} 个`));
    for (const submission of all.filter((_, index) => ![3, 7].includes(index)))
      markMediaSubmissionSent(book, submission.key);
    const kept = () => all.filter(item => book.submissions.includes(item)).length;
    markMediaSubmissionSent(book, submit('再来一个').key);
    expect([book.submissions.length, kept(), book.submissions.includes(all[3])]).toEqual([32, 31, false]);
    markMediaSubmissionSent(book, submit('再来两个').key);
    expect([kept(), book.submissions.includes(all[7])]).toEqual([30, false]);
    expect(() => submit('再来三个')).toThrow('没有处理完');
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
