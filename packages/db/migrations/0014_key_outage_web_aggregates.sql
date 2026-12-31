CREATE TABLE `cg_key_outages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`started_at` integer NOT NULL,
	`last_checked_at` integer NOT NULL,
	`ended_at` integer,
	`reason` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `web_aggregates` (
	`id` integer PRIMARY KEY NOT NULL,
	`computed_at` integer NOT NULL,
	`json` text NOT NULL
);
