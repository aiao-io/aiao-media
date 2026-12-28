import { describe, expect, it } from 'vitest';
import {
  formatTime,
  formatZonedTime,
  localInputToIso,
  modelLabel,
  operationLabel,
  operationSummary,
  personLabel,
  settledTime,
  taskCredits,
  taskOperationLabel,
  taskStateLabel,
  timezoneLabel,
  toLocalInput
} from './ops-format';

const people = {
  known: { email: 'member@example.test', displayName: '小明' },
  unnamed: { email: 'other@example.test', displayName: null }
};

describe('运营页面的显示格式', () => {
  it('时间按本地时区显示，详情带上偏移，坏数据原样显示', () => {
    const local = new Date(2026, 11, 3, 4, 5, 6);
    expect(formatTime(local.toISOString())).toBe('2026/12/03 04:05:06');
    expect(formatZonedTime(local.toISOString())).toMatch(/^2026\/12\/03 04:05:06 (GMT|UTC)/);
    expect(formatTime(null)).toBe('—');
    expect(formatTime('不是时间')).toBe('不是时间');
    expect(timezoneLabel()).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it('筛选框里的本地时间和请求里的时间能来回换算', () => {
    const local = new Date(2026, 0, 2, 3, 4);
    expect(toLocalInput(local)).toBe('2026-01-02T03:04');
    expect(localInputToIso('2026-01-02T03:04')).toBe(local.toISOString());
    expect(localInputToIso('')).toBeNull();
    expect(localInputToIso('坏输入')).toBeNull();
  });

  it('没登记的代码原样显示，升级前的任务显示未记录', () => {
    expect(taskOperationLabel('text-to-image')).toBe('文字生成图片');
    expect(taskOperationLabel('text-to-hologram')).toBe('text-to-hologram');
    expect(taskOperationLabel('constructor')).toBe('constructor');
    expect(taskOperationLabel(null)).toBe('未记录');
    expect(modelLabel({ modelId: null, modelLabel: null })).toBe('未记录');
    expect(modelLabel({ modelId: 'image-01', modelLabel: '海螺图片' })).toBe('海螺图片（image-01）');
    expect(modelLabel({ modelId: 'image-01', modelLabel: 'image-01' })).toBe('image-01');
  });

  it('退回的任务说成未扣费，不说成已退回；冻结中的不当成消费', () => {
    expect(taskStateLabel('released')).toBe('未扣费');
    expect(taskCredits({ state: 'charged', credits: 1200 })).toBe('1,200');
    expect(taskCredits({ state: 'reserved', credits: 5 })).toBe('5（冻结中）');
    expect(taskCredits({ state: 'released', credits: 5 })).toBe('0（原定 5）');
    expect(settledTime({ state: 'reserved', endedAt: null })).toBe('—');
    expect(settledTime({ state: 'released', endedAt: null })).toBe('未记录');
  });

  it('操作按写入后的数据分清方向，缺数据时用中性说法', () => {
    expect(operationLabel('account-state', { disabled: true })).toBe('停用媒体访问');
    expect(operationLabel('account-state', { disabled: false })).toBe('恢复媒体访问');
    expect(operationLabel('account-state', null)).toBe('停用或恢复媒体访问');
    expect(operationLabel('credits-adjust', { delta: -3 })).toBe('扣减积分');
    expect(operationLabel('trusted-membership', { enabled: true })).toBe('授予管理员');
    expect(operationLabel('provider-credential', { configured: true })).toBe('设置供应商密钥');
    expect(operationLabel('provider-credential', { configured: false })).toBe('清除供应商密钥');
    expect(operationLabel('future-action', {})).toBe('future-action');
    expect(operationSummary('credits-adjust', null, { delta: 20, reason: '活动补发' })).toBe('+20 积分，活动补发');
    expect(operationSummary('content-save', null, { title: '海报' })).toBe('—');
    expect(operationSummary('template-commit-release', null, { message: '调整海报' })).toBe('调整海报');
    expect(operationLabel('generation-settings', { imageLimit: 5, revision: 1 })).toBe('修改生成设置');
    expect(operationSummary('generation-settings', { imageLimit: 3 }, { imageLimit: 5 })).toBe(
      '每个账号同时生成的图片 3 → 5 张'
    );
    expect(operationSummary('generation-settings', null, null)).toBe('—');
  });

  it('操作人优先显示邮箱和名称，查不到的账号显示标识', () => {
    expect(personLabel('known', people)).toBe('member@example.test（小明）');
    expect(personLabel('unnamed', people)).toBe('other@example.test');
    expect(personLabel('gone', people)).toBe('gone');
    expect(personLabel('00000000-0000-0000-0000-000000000000', people)).toBe('运维命令');
  });
});
