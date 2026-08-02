CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`idempotency_key` text,
	`source` text NOT NULL,
	`type` text NOT NULL,
	`subject` text,
	`target_session_id` text,
	`data_json` text DEFAULT '{}' NOT NULL,
	`extensions_json` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'received' NOT NULL,
	`intervention_id` text,
	`occurred_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`target_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`intervention_id`) REFERENCES `interventions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_events_idempotency_key` ON `events` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_events_type_occurred_at` ON `events` (`type`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `idx_events_source_occurred_at` ON `events` (`source`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `idx_events_target_occurred_at` ON `events` (`target_session_id`,`occurred_at`);