CREATE TABLE `sol_price_snapshots` (
	`observed_at` integer PRIMARY KEY NOT NULL,
	`usd` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `web_daily_usage` (
	`day` text NOT NULL,
	`kind` text NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`day`, `kind`)
);
