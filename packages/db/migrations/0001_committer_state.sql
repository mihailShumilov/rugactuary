DROP INDEX `predictions_batch_idx`;--> statement-breakpoint
-- SQLite cannot ADD a NOT NULL column without a default. predictions is empty before M2 and the
-- application always writes offset_h and h; DEFAULT 0 only satisfies ALTER TABLE.
ALTER TABLE `predictions` ADD `offset_h` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `predictions` ADD `h` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `predictions` ADD `status` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `predictions` ADD `skip_reason` text;--> statement-breakpoint
CREATE INDEX `predictions_status_idx` ON `predictions` (`status`);--> statement-breakpoint
CREATE INDEX `predictions_batch_idx` ON `predictions` (`batch_id`,`status`);--> statement-breakpoint
ALTER TABLE `batches` ADD `last_valid_block_height` integer;--> statement-breakpoint
ALTER TABLE `batches` ADD `sent_at` integer;--> statement-breakpoint
ALTER TABLE `batches` ADD `error` text;