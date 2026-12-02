-- outcomes is empty before the resolver ships (M2). drizzle-kit's generated INSERT ... SELECT copied
-- columns that do not exist in the old table, so the copy is dropped. No foreign keys exist, so the
-- PRAGMA foreign_keys toggles are dropped too (D1 runs migrations in a transaction).
CREATE TABLE `__new_outcomes` (
	`prediction_id` text PRIMARY KEY NOT NULL,
	`label_version` text NOT NULL,
	`h` integer NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`died` integer,
	`death_time` integer,
	`death_reason` text,
	`end_price` real,
	`end_price_ratio` real,
	`end_reserve_usd` real,
	`tail_volume_usd` real,
	`reserve_observed_at` integer,
	`resolved_at` integer NOT NULL,
	`resolve_batch_id` text NOT NULL
);
--> statement-breakpoint
DROP TABLE `outcomes`;--> statement-breakpoint
ALTER TABLE `__new_outcomes` RENAME TO `outcomes`;--> statement-breakpoint
CREATE INDEX `outcomes_resolve_batch_idx` ON `outcomes` (`resolve_batch_id`);--> statement-breakpoint
CREATE INDEX `outcomes_h_status_idx` ON `outcomes` (`h`,`status`);--> statement-breakpoint
ALTER TABLE `batches` ADD `failures` integer DEFAULT 0 NOT NULL;