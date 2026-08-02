CREATE TABLE `automation_executions` (
	`id` text PRIMARY KEY NOT NULL,
	`routing_job_id` text NOT NULL,
	`event_id` text NOT NULL,
	`automation_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`available_at` integer NOT NULL,
	`target_agent_instance_id` text,
	`resolved_session_id` text,
	`intervention_id` text,
	`coalesce_key` text,
	`last_error_code` text,
	`last_error_message` text,
	`completed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`routing_job_id`) REFERENCES `routing_jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`resolved_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`intervention_id`) REFERENCES `interventions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_automation_executions_event_rule` ON `automation_executions` (`event_id`,`automation_id`);--> statement-breakpoint
CREATE INDEX `idx_automation_executions_job` ON `automation_executions` (`routing_job_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_automation_executions_retry` ON `automation_executions` (`status`,`available_at`);--> statement-breakpoint
CREATE TABLE `routing_coalesces` (
	`id` text PRIMARY KEY NOT NULL,
	`automation_id` text NOT NULL,
	`coalesce_key` text NOT NULL,
	`owner_event_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`intervention_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`intervention_id`) REFERENCES `interventions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_routing_coalesces_rule_key` ON `routing_coalesces` (`automation_id`,`coalesce_key`);--> statement-breakpoint
CREATE INDEX `idx_routing_coalesces_expires_at` ON `routing_coalesces` (`expires_at`);--> statement-breakpoint
CREATE TABLE `routing_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`event_id` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`available_at` integer NOT NULL,
	`lease_token` text,
	`lease_expires_at` integer,
	`last_error_code` text,
	`last_error_message` text,
	`completed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_routing_jobs_event` ON `routing_jobs` (`event_id`);--> statement-breakpoint
CREATE INDEX `idx_routing_jobs_poll` ON `routing_jobs` (`status`,`available_at`);--> statement-breakpoint
CREATE INDEX `idx_routing_jobs_lease` ON `routing_jobs` (`lease_expires_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_automations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`event_type` text NOT NULL,
	`source_session_id` text,
	`source_prefix` text,
	`subject_prefix` text,
	`target_session_id` text,
	`target_agent_instance_id` text,
	`session_policy` text DEFAULT 'reuse_only' NOT NULL,
	`message_template` text NOT NULL,
	`coalesce_key_template` text,
	`coalesce_ttl_seconds` integer DEFAULT 0 NOT NULL,
	`delivery_ttl_seconds` integer DEFAULT 86400 NOT NULL,
	`max_hops` integer DEFAULT 3 NOT NULL,
	`last_triggered_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`target_agent_instance_id`) REFERENCES `agent_instances`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_automations`("id", "name", "enabled", "event_type", "source_session_id", "source_prefix", "subject_prefix", "target_session_id", "target_agent_instance_id", "session_policy", "message_template", "coalesce_key_template", "coalesce_ttl_seconds", "delivery_ttl_seconds", "max_hops", "last_triggered_at", "created_at", "updated_at") SELECT "id", "name", "enabled", "event_type", "source_session_id", NULL, NULL, "target_session_id", NULL, 'reuse_only', "message_template", NULL, 0, 86400, "max_hops", "last_triggered_at", "created_at", "updated_at" FROM `automations`;--> statement-breakpoint
DROP TABLE `automations`;--> statement-breakpoint
ALTER TABLE `__new_automations` RENAME TO `automations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `idx_automations_event_source` ON `automations` (`enabled`,`event_type`,`source_session_id`);--> statement-breakpoint
CREATE INDEX `idx_automations_target_updated_at` ON `automations` (`target_session_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_automations_agent_target_updated_at` ON `automations` (`target_agent_instance_id`,`updated_at`);--> statement-breakpoint
ALTER TABLE `events` ADD `expires_at` integer;--> statement-breakpoint
INSERT OR IGNORE INTO `routing_jobs`
  (`id`, `event_id`, `status`, `attempt`, `available_at`, `created_at`, `updated_at`)
SELECT 'rtj_migrated_' || `id`, `id`, 'pending', 0, `updated_at`, `updated_at`, `updated_at`
FROM `events`
WHERE `status` IN ('received', 'unrouted');
