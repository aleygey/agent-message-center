CREATE TABLE `adapters` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`platform` text NOT NULL,
	`native_instance_id` text NOT NULL,
	`adapter_contract_version` text NOT NULL,
	`native_api_version` text,
	`capabilities_json` text DEFAULT '[]' NOT NULL,
	`limits_json` text DEFAULT '{}' NOT NULL,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'online' NOT NULL,
	`connection_id` text,
	`last_heartbeat_at` integer NOT NULL,
	`lease_expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_adapters_platform_native_instance` ON `adapters` (`platform`,`native_instance_id`);--> statement-breakpoint
CREATE INDEX `idx_adapters_lease_expires_at` ON `adapters` (`lease_expires_at`);--> statement-breakpoint
CREATE INDEX `idx_adapters_platform_updated_at` ON `adapters` (`platform`,`updated_at`);--> statement-breakpoint
CREATE TABLE `deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`intervention_id` text NOT NULL,
	`adapter_id` text NOT NULL,
	`session_id` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempt` integer DEFAULT 0 NOT NULL,
	`available_at` integer NOT NULL,
	`lease_token` text,
	`lease_expires_at` integer,
	`accepted_at` integer,
	`last_error_code` text,
	`last_error_message` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`intervention_id`) REFERENCES `interventions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`adapter_id`) REFERENCES `adapters`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_deliveries_intervention` ON `deliveries` (`intervention_id`);--> statement-breakpoint
CREATE INDEX `idx_deliveries_adapter_poll` ON `deliveries` (`adapter_id`,`status`,`available_at`);--> statement-breakpoint
CREATE INDEX `idx_deliveries_session_created_at` ON `deliveries` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_deliveries_lease_expires_at` ON `deliveries` (`lease_expires_at`);--> statement-breakpoint
CREATE TABLE `interventions` (
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`session_id` text NOT NULL,
	`source` text DEFAULT 'local' NOT NULL,
	`mode` text NOT NULL,
	`expect` text DEFAULT 'applied' NOT NULL,
	`content_json` text NOT NULL,
	`expected_run_id` text,
	`after_sequence` integer,
	`fallback` text DEFAULT 'reject' NOT NULL,
	`priority` integer DEFAULT 5 NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`expires_at` integer NOT NULL,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_interventions_idempotency_key` ON `interventions` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_interventions_session_created_at` ON `interventions` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_interventions_status_expires_at` ON `interventions` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `observations` (
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`adapter_id` text NOT NULL,
	`session_id` text NOT NULL,
	`run_id` text,
	`sequence` integer NOT NULL,
	`type` text NOT NULL,
	`payload_json` text DEFAULT '{}' NOT NULL,
	`causation_id` text,
	`intervention_id` text,
	`transient` integer DEFAULT false NOT NULL,
	`occurred_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`adapter_id`) REFERENCES `adapters`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`intervention_id`) REFERENCES `interventions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_observations_session_sequence` ON `observations` (`session_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_observations_idempotency_key` ON `observations` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_observations_session_sequence` ON `observations` (`session_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `idx_observations_session_occurred_at` ON `observations` (`session_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `idx_observations_run_sequence` ON `observations` (`run_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `idx_observations_type_occurred_at` ON `observations` (`type`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `outcomes` (
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`intervention_id` text NOT NULL,
	`delivery_id` text,
	`adapter_id` text NOT NULL,
	`session_id` text NOT NULL,
	`run_id` text,
	`status` text NOT NULL,
	`applied_at` text,
	`evidence_id` text,
	`detail_json` text DEFAULT '{}' NOT NULL,
	`occurred_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`intervention_id`) REFERENCES `interventions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`delivery_id`) REFERENCES `deliveries`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`adapter_id`) REFERENCES `adapters`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_outcomes_idempotency_key` ON `outcomes` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_outcomes_intervention_occurred_at` ON `outcomes` (`intervention_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `idx_outcomes_session_occurred_at` ON `outcomes` (`session_id`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`adapter_id` text NOT NULL,
	`native_session_id` text NOT NULL,
	`name` text,
	`workspace` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`current_run_id` text,
	`last_sequence` integer DEFAULT 0 NOT NULL,
	`capabilities_json` text DEFAULT '[]' NOT NULL,
	`metadata_json` text DEFAULT '{}' NOT NULL,
	`last_seen_at` integer NOT NULL,
	`lease_expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`adapter_id`) REFERENCES `adapters`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_sessions_adapter_native_session` ON `sessions` (`adapter_id`,`native_session_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_adapter_updated_at` ON `sessions` (`adapter_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_sessions_state_lease` ON `sessions` (`state`,`lease_expires_at`);--> statement-breakpoint
PRAGMA optimize;
