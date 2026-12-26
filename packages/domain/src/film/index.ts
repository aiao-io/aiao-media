/**
 * 图文成片（MEDIA-US-116）的工程数据和规则：编辑、时长、画面、字幕断行、音量曲线。
 *
 * 只有纯函数，预览和导出共用。单独一个入口，因为包的主入口带着平台配置的实体，用户端用不到。
 */
export * from './film-edit.ts';
export * from './film-mix.ts';
export * from './film-project.ts';
export * from './film-scene.ts';
export * from './film-size.ts';
export * from './film-style.ts';
export * from './film-subtitle.ts';
export * from './film-timeline.ts';
