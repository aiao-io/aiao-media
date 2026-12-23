import { describe, expect, it } from 'vitest';
import { appConfig } from '../app-config';
import { bindWorkbenchDescription, createWorkbenchI18n } from './workbench-i18n';

describe('后台的文案运行时', () => {
  it('只有中文：换成英文也没有别的目录可用，品牌名取自配置', async () => {
    const runtime = createWorkbenchI18n({ ...appConfig, title: '设备管理', brandTitle: '设备' });
    try {
      expect(runtime.locale).toBe('zh-Hans');
      expect(runtime.t('app.title')).toBe('设备管理');
      expect(runtime.t('app.brandTitle')).toBe('设备');
      await runtime.setLocale('en');
      expect(runtime.t('entity.none')).toBe('没有可见实体');
      expect(runtime.t('common.save', undefined, 'rx-model')).toBe('保存');
    } finally {
      runtime.destroy();
    }
  });

  it('HTML 说明取自配置，解绑时恢复原文', () => {
    const runtime = createWorkbenchI18n();
    const document = new DOMParser().parseFromString('<meta name="description" content="原始说明">', 'text/html');
    const stop = bindWorkbenchDescription(runtime, document);
    expect(document.querySelector('meta')?.content).toBe(appConfig.description);
    stop();
    expect(document.querySelector('meta')?.content).toBe('原始说明');
    runtime.destroy();
  });
});
