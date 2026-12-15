CREATE TABLE `model_activations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`model_hash` text NOT NULL,
	`prev_model_hash` text NOT NULL,
	`activated_at` integer NOT NULL,
	`source` text NOT NULL,
	`reason` text
);
--> statement-breakpoint
CREATE TABLE `model_builds` (
	`run_date` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`model_hash` text,
	`export_sha256` text NOT NULL,
	`failures_json` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `model_validations` (
	`model_hash` text PRIMARY KEY NOT NULL,
	`scored_at` integer NOT NULL,
	`report_json` text NOT NULL
);
--> statement-breakpoint
-- Append-only (ADR 012): builds, validation scores and activations are never edited.
CREATE TRIGGER `model_builds_no_update` BEFORE UPDATE ON `model_builds` BEGIN SELECT RAISE(ABORT, 'model_builds is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `model_builds_no_delete` BEFORE DELETE ON `model_builds` BEGIN SELECT RAISE(ABORT, 'model_builds is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `model_validations_no_update` BEFORE UPDATE ON `model_validations` BEGIN SELECT RAISE(ABORT, 'model_validations is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `model_validations_no_delete` BEFORE DELETE ON `model_validations` BEGIN SELECT RAISE(ABORT, 'model_validations is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `model_activations_no_update` BEFORE UPDATE ON `model_activations` BEGIN SELECT RAISE(ABORT, 'model_activations is immutable'); END;
--> statement-breakpoint
CREATE TRIGGER `model_activations_no_delete` BEFORE DELETE ON `model_activations` BEGIN SELECT RAISE(ABORT, 'model_activations is immutable'); END;
