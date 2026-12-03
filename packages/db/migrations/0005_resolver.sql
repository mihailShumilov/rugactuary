CREATE TABLE `resolver_ohlcv` (
	`prediction_id` text PRIMARY KEY NOT NULL,
	`pool_address` text NOT NULL,
	`e` integer NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_attempt_at` integer,
	`last_error` text,
	`fetched_at` integer,
	`raw_key` text,
	`series_json` text,
	`attempts_log` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `resolver_ohlcv_status_idx` ON `resolver_ohlcv` (`status`);--> statement-breakpoint
ALTER TABLE `outcomes` ADD `record_jcs` text;