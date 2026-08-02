CREATE TABLE `agent_instances` (
	`id` text PRIMARY KEY NOT NULL,
	`runner_id` text NOT NULL,
	`adapter_id` text,
	`name` text NOT NULL,
	`platform` text NOT NULL,
	`mode` text DEFAULT 'managed' NOT NULL,
	`workspace` text NOT NULL,
	`discovery_policy` text DEFAULT 'managed_only' NOT NULL,
	`desired_state` text DEFAULT 'stopped' NOT NULL,
	`runtime_state` text DEFAULT 'stopped' NOT NULL,
	`config_json` text DEFAULT '{}' NOT NULL,
	`last_error` text,
	`started_at` integer,
	`stopped_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`runner_id`) REFERENCES `runners`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`adapter_id`) REFERENCES `adapters`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_agent_instances_runner_updated_at` ON `agent_instances` (`runner_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_agent_instances_platform_updated_at` ON `agent_instances` (`platform`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_agent_instances_desired_state` ON `agent_instances` (`desired_state`,`runtime_state`);--> statement-breakpoint
CREATE TABLE `automations` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`event_type` text NOT NULL,
	`source_session_id` text,
	`target_session_id` text NOT NULL,
	`message_template` text NOT NULL,
	`max_hops` integer DEFAULT 3 NOT NULL,
	`last_triggered_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`source_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_automations_event_source` ON `automations` (`enabled`,`event_type`,`source_session_id`);--> statement-breakpoint
CREATE INDEX `idx_automations_target_updated_at` ON `automations` (`target_session_id`,`updated_at`);--> statement-breakpoint
CREATE TABLE `runners` (
	`id` text PRIMARY KEY NOT NULL,
	`native_runner_id` text NOT NULL,
	`name` text NOT NULL,
	`os` text NOT NULL,
	`arch` text NOT NULL,
	`version` text NOT NULL,
	`capabilities_json` text DEFAULT '[]' NOT NULL,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'online' NOT NULL,
	`connection_id` text NOT NULL,
	`last_heartbeat_at` integer NOT NULL,
	`lease_expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_runners_native_runner_id` ON `runners` (`native_runner_id`);--> statement-breakpoint
CREATE INDEX `idx_runners_lease_expires_at` ON `runners` (`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `idx_runners_updated_at` ON `runners` (`updated_at`);