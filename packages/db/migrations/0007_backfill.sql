CREATE TABLE `backfill_labels` (
	`pool_address` text NOT NULL,
	`offset_h` integer NOT NULL,
	`h` integer NOT NULL,
	`t0` integer NOT NULL,
	`e` integer NOT NULL,
	`label_version` text NOT NULL,
	`status` text NOT NULL,
	`strict_l1` text NOT NULL,
	`death_reason` text,
	`death_time` integer,
	`end_price_ratio` real,
	`loss_frac` real,
	`tail_volume_usd` real,
	`ohlcv_raw_key` text,
	`ohlcv_fetched_at` integer,
	`labelled_at` integer NOT NULL,
	PRIMARY KEY(`pool_address`, `offset_h`, `h`)
);
--> statement-breakpoint
CREATE TABLE `backfill_points` (
	`pool_address` text NOT NULL,
	`offset_h` integer NOT NULL,
	`t0` integer NOT NULL,
	`in_scope` integer NOT NULL,
	`scope_reason` text,
	`trades_6h` integer,
	`vol_6h_usd` real,
	`candle_vol_6h_usd` real,
	`price_t0` real,
	`feature_version` text,
	`features_json` text,
	`features_sha256` text,
	`proxy_json` text,
	`computed_at` integer NOT NULL,
	PRIMARY KEY(`pool_address`, `offset_h`)
);
--> statement-breakpoint
CREATE TABLE `backfill_pools` (
	`pool_address` text PRIMARY KEY NOT NULL,
	`slice_start` integer NOT NULL,
	`dex_id` text NOT NULL,
	`base_mint` text NOT NULL,
	`quote_mint` text NOT NULL,
	`quote_kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`discovered_at` integer NOT NULL,
	`run_id` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`errors` integer DEFAULT 0 NOT NULL,
	`developer_address` text,
	`trades_pages` integer DEFAULT 0 NOT NULL,
	`liq_complete` integer,
	`raw_keys_json` text DEFAULT '[]' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `backfill_pools_status_idx` ON `backfill_pools` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `backfill_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`params_json` text NOT NULL,
	`credit_cap` integer NOT NULL,
	`credits_used` integer DEFAULT 0 NOT NULL,
	`mode` text DEFAULT 'full' NOT NULL,
	`proxy_json` text,
	`forward_cutoff` integer,
	`summary_json` text
);
--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `run_id` text;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `listed` integer;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `candidates` integer;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `pages` integer;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `truncated` integer;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `invalid` integer;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `kind` text;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `forward_n` integer;--> statement-breakpoint
ALTER TABLE `backfill_progress` ADD `forward_missing` integer;