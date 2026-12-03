CREATE TABLE `confirmatory_results` (
	`analysis_at` integer PRIMARY KEY NOT NULL,
	`computed_at` integer NOT NULL,
	`json` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `gate_usage_snapshots` (
	`computed_at` integer PRIMARY KEY NOT NULL,
	`json` text NOT NULL
);
--> statement-breakpoint
-- Immutable: the confirmatory result is written once and never changed (protocol P1 §7, §9).
CREATE TRIGGER `confirmatory_results_no_update` BEFORE UPDATE ON `confirmatory_results` BEGIN SELECT RAISE(ABORT, 'confirmatory_results is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `confirmatory_results_no_delete` BEFORE DELETE ON `confirmatory_results` BEGIN SELECT RAISE(ABORT, 'confirmatory_results is immutable'); END;
