/** 浏览器经平台身份入口能读写的表和视图。清单由 identity-paths.test.mjs 和代码里真的用到的比对。 */
export const tables = [
  'media_accounts',
  'media_workspaces',
  'media_sync_records',
  'media_file_records',
  'media_public_content',
  'media_credit_accounts',
  'media_credit_ledger',
  'media_content_drafts',
  'media_task_reports',
  'media_profiles',
  'media_prompt_templates',
  // 供应商策略已经没有作用。上一版后台还会同步这张表，回退静态文件时要能读到；删表时一起去掉。
  'media_provider_policies',
  'media_platform_models',
  'media_config_projection_commits',
  'media_config_projection_changes',
  'media_config_records',
  // 内容工作台的视图，读得到什么由成员和平台权限决定。没装或者没启用工作台时放行也没有影响
  'admin_audit_events',
  'admin_candidates',
  'admin_comments',
  'admin_commits',
  'admin_members',
  'admin_notifications',
  'admin_prs',
  'admin_receipts',
  'admin_reviews',
  'admin_schemas',
  'admin_task_comparisons',
  'admin_tasks',
  'admin_threads',
  'admin_workspaces',
  'rx_team_refs',
  'rx_change',
  'rx_backend',
  'rx_branch'
];
/** 浏览器经平台身份入口能调的函数。 */
export const procedures = [
  'media_sso_member_authorized',
  'media_sso_refusal',
  'media_admin_authorized',
  'media_ensure_workspace',
  'media_submit_task_reports',
  'media_sync_capabilities',
  'media_sync_status',
  'media_export_sync',
  'media_delete_remote_metadata',
  'media_file_capabilities',
  'media_image_upload_allowed',
  'media_preview_image_delete',
  'media_begin_image_delete',
  'media_complete_image_delete',
  'media_preview_image_reupload',
  'media_prepare_image_reupload',
  'media_retain_image_conflict',
  'media_release_image_conflict',
  'media_admin_profile',
  'media_admin_update_profile',
  'media_admin_content_self',
  'media_admin_platform_configuration_self_read',
  'media_admin_platform_configuration_self_write',
  'apply_media_config_commit',
  'rollback_media_config_commit',
  'release_media_template_commit',
  'media_console_account',
  'media_console_users',
  'media_console_set_account',
  'media_console_credit_read',
  'media_console_credit_adjust',
  'media_console_audit',
  'media_console_tasks',
  'media_console_usage',
  'media_console_generation_settings',
  'media_console_set_image_limit',
  'media_console_add_member',
  'media_console_credentials',
  'media_console_set_credential',
  'media_console_clear_credential',
  // 协作包的函数。邀请的那几个不放行，见 identity-paths.test.mjs
  'admin_audit_page',
  'admin_branch_overview',
  'admin_commit_change_counts',
  'admin_commit_changes',
  'admin_commit_history',
  'admin_commit_lineage',
  'admin_commit_path_page',
  'admin_notice_page',
  'admin_pr_page',
  'admin_review_inbox',
  'admin_shared_records',
  'admin_task_page',
  'rx_team_commit_page',
  'rx_team_leave',
  'rx_team_members',
  'rx_team_set_permissions',
  // 上一版后台用的那一组，回退静态文件以后还要用
  'media_sso_admin_users',
  'media_sso_admin_account',
  'media_sso_admin_set_account',
  'media_sso_admin_credit_read',
  'media_sso_admin_credit_adjust',
  'media_sso_admin_audit',
  'media_sso_admin_rollbacks',
  'rx_backend_id',
  'rx_bucket_snapshot_point',
  'rx_caller_buckets',
  'rx_caller_grants',
  'rx_check_rls',
  'rx_enable_sync_for_branch',
  'rx_entity_history',
  'rx_entity_sync_info',
  'rx_entity_sync_infos',
  'rx_mutations',
  'rx_mutations_reconcile',
  'rx_pending_change_counts',
  'rx_pull_bucket_changes',
  'rx_pull_bucket_snapshot',
  'rx_pull_changes',
  'rx_server_protocol',
  'rx_server_version',
  'rx_sync_exchange'
];

/** 平台身份站点显式导入此片段，外层网关仍保留自己的 allowlist 与 RLS。 */
export function mediaIdentityRoutes(port) {
  const proxy = `reverse_proxy 127.0.0.1:${port} {
			header_up CF-Connecting-IP {client_ip}
			header_up X-Forwarded-Proto https
			lb_try_duration 15s
			lb_try_interval 100ms
			# 入口重新载入配置时，实时频道的长连接再留一会儿，不一起断开
			stream_close_delay 5m
		}`;
  return `	@media_product path ${[
    ...tables.map(name => `/rest/v1/${name}`),
    ...procedures.map(name => `/rest/v1/rpc/${name}`),
    '/storage/v1/object/authenticated/aiao-media-images/*',
    '/storage/v1/object/aiao-media-images',
    '/storage/v1/object/aiao-media-images/*',
    '/storage/v1/upload/resumable',
    '/storage/v1/upload/resumable/*',
    '/realtime/v1/websocket'
  ].join(' ')}
	handle @media_product {
		${proxy}
	}
`;
}
