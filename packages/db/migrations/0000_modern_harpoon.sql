CREATE TABLE `api_usage` (
	`day` text NOT NULL,
	`category` text NOT NULL,
	`calls` integer DEFAULT 0 NOT NULL,
	`errors` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`day`, `category`)
);
--> statement-breakpoint
CREATE TABLE `backfill_progress` (
	`slice_key` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`pools` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `batches` (
	`batch_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`n` integer NOT NULL,
	`merkle_root` text,
	`protocol_hash` text,
	`model_hash` text,
	`memo` text NOT NULL,
	`tx_sig` text,
	`slot` integer,
	`block_time` integer,
	`public_url` text,
	`status` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `batches_kind_created_idx` ON `batches` (`kind`,`created_at`);--> statement-breakpoint
CREATE INDEX `batches_status_idx` ON `batches` (`status`);--> statement-breakpoint
CREATE TABLE `cohort_stats` (
	`cohort_key` text NOT NULL,
	`computed_at` integer NOT NULL,
	`json` text NOT NULL,
	PRIMARY KEY(`cohort_key`, `computed_at`)
);
--> statement-breakpoint
CREATE TABLE `decision_points` (
	`pool_address` text NOT NULL,
	`offset_h` integer NOT NULL,
	`due_at` integer NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	PRIMARY KEY(`pool_address`, `offset_h`)
);
--> statement-breakpoint
CREATE INDEX `decision_points_due_idx` ON `decision_points` (`status`,`due_at`);--> statement-breakpoint
CREATE TABLE `features` (
	`pool_address` text NOT NULL,
	`t0` integer NOT NULL,
	`feature_version` text NOT NULL,
	`json` text NOT NULL,
	PRIMARY KEY(`pool_address`, `t0`, `feature_version`)
);
--> statement-breakpoint
CREATE TABLE `metrics_snapshots` (
	`computed_at` integer PRIMARY KEY NOT NULL,
	`json` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `outcomes` (
	`prediction_id` text PRIMARY KEY NOT NULL,
	`label_version` text NOT NULL,
	`died` integer NOT NULL,
	`death_time` integer,
	`death_reason` text,
	`end_price_ratio` real NOT NULL,
	`end_reserve_usd` real,
	`resolved_at` integer NOT NULL,
	`resolve_batch_id` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `outcomes_resolve_batch_idx` ON `outcomes` (`resolve_batch_id`);--> statement-breakpoint
CREATE TABLE `pools` (
	`pool_address` text PRIMARY KEY NOT NULL,
	`dex_id` text NOT NULL,
	`base_mint` text NOT NULL,
	`quote_mint` text NOT NULL,
	`quote_kind` text NOT NULL,
	`launchpad` text,
	`developer_address` text,
	`created_at` integer NOT NULL,
	`first_seen_at` integer NOT NULL,
	`source` text NOT NULL,
	`in_scope` integer,
	`scope_reason` text
);
--> statement-breakpoint
CREATE INDEX `pools_base_mint_idx` ON `pools` (`base_mint`);--> statement-breakpoint
CREATE INDEX `pools_created_at_idx` ON `pools` (`created_at`);--> statement-breakpoint
CREATE TABLE `predictions` (
	`id` text PRIMARY KEY NOT NULL,
	`batch_id` text NOT NULL,
	`pool_address` text NOT NULL,
	`t0` integer NOT NULL,
	`model_hash` text NOT NULL,
	`feature_version` text NOT NULL,
	`label_version` text NOT NULL,
	`p_death` real NOT NULL,
	`el_frac` real NOT NULL,
	`lgd` real NOT NULL,
	`price_t0` real NOT NULL,
	`reserve_t0` real NOT NULL,
	`gt_score_t0` real,
	`record_jcs` text NOT NULL,
	`leaf_hash` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `predictions_batch_idx` ON `predictions` (`batch_id`);--> statement-breakpoint
CREATE INDEX `predictions_pool_t0_idx` ON `predictions` (`pool_address`,`t0`);--> statement-breakpoint
CREATE TABLE `snapshots` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`pool_address` text NOT NULL,
	`ts` integer NOT NULL,
	`price_usd` real,
	`reserve_usd` real,
	`vol_h1` real,
	`vol_h24` real,
	`tx_h1` integer,
	`gt_score` real,
	`holders` integer,
	`top10_pct` real,
	`locked_liq_pct` real,
	`raw_keys` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `snapshots_pool_ts_idx` ON `snapshots` (`pool_address`,`ts`);--> statement-breakpoint
CREATE TABLE `train_rows` (
	`pool_address` text NOT NULL,
	`t0` integer NOT NULL,
	`feature_version` text NOT NULL,
	`label_version` text NOT NULL,
	`features_json` text NOT NULL,
	`died` integer NOT NULL,
	`death_time` integer,
	`loss_frac` real NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`pool_address`, `t0`, `feature_version`, `label_version`)
);
