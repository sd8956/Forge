CREATE TABLE `change_request_stage` (
	`id` text PRIMARY KEY NOT NULL,
	`change_request_id` text NOT NULL,
	`stage` text NOT NULL,
	`status` text NOT NULL,
	`summary` text,
	`step_id` text,
	`feedback` text,
	`last_error` text,
	`approved_screens` text NOT NULL,
	`approved_at` integer,
	`commit` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `change_request_stage_unique` ON `change_request_stage` (`change_request_id`,`stage`);--> statement-breakpoint
CREATE INDEX `change_request_stage_step_idx` ON `change_request_stage` (`step_id`);--> statement-breakpoint
CREATE TABLE `change_request` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`request` text NOT NULL,
	`path` text NOT NULL,
	`status` text NOT NULL,
	`repo_path` text NOT NULL,
	`worktree_path` text NOT NULL,
	`branch` text NOT NULL,
	`base_branch` text NOT NULL,
	`base_commit` text NOT NULL,
	`escalation_reason` text,
	`pr_url` text,
	`last_error` text,
	`merged_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `change_request_number_unique` ON `change_request` (`project_id`,`number`);