CREATE TABLE `reserve_observations` (
	`pool_address` text NOT NULL,
	`e` integer NOT NULL,
	`kind` text NOT NULL,
	`observed_at` integer NOT NULL,
	`present` integer NOT NULL,
	`reserve_usd` real,
	`raw_key` text,
	PRIMARY KEY(`pool_address`, `e`, `kind`)
);
--> statement-breakpoint
ALTER TABLE `decision_points` ADD `t0` integer;--> statement-breakpoint
ALTER TABLE `decision_points` ADD `snapshot_id` integer;--> statement-breakpoint
ALTER TABLE `decision_points` ADD `model_hash` text;--> statement-breakpoint
ALTER TABLE `decision_points` ADD `job_errors` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pools` ADD `last_trades_ts` integer;--> statement-breakpoint
ALTER TABLE `pools` ADD `gt_category_pumpfun` integer;--> statement-breakpoint
ALTER TABLE `pools` ADD `launchpad_details_present` integer;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `offset_h` integer;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `vol_h6` real;--> statement-breakpoint
ALTER TABLE `snapshots` ADD `tx_h6` integer;