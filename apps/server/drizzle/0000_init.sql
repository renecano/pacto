CREATE TABLE `agents` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`member_id` text NOT NULL,
	`label` text NOT NULL,
	`tool` text NOT NULL,
	`session_id` text,
	`status` text NOT NULL,
	`current_task_id` text,
	`token_hash` text NOT NULL,
	`last_seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agents_token_hash_unique` ON `agents` (`token_hash`);--> statement-breakpoint
CREATE INDEX `agents_room` ON `agents` (`room_id`);--> statement-breakpoint
CREATE TABLE `alerts` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`kind` text NOT NULL,
	`severity` text NOT NULL,
	`fingerprint` text NOT NULL,
	`title` text NOT NULL,
	`detail` text NOT NULL,
	`member_ids` text NOT NULL,
	`agent_ids` text NOT NULL,
	`files` text NOT NULL,
	`symbols` text NOT NULL,
	`contract_id` text,
	`claim_id` text,
	`task_id` text,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	`resolved_by` text
);
--> statement-breakpoint
CREATE INDEX `alerts_room_status` ON `alerts` (`room_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `alerts_open_fingerprint` ON `alerts` (`room_id`,`fingerprint`) WHERE status = 'open';--> statement-breakpoint
CREATE TABLE `claims` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`member_id` text NOT NULL,
	`agent_id` text,
	`kind` text NOT NULL,
	`pattern` text NOT NULL,
	`file_glob` text,
	`task_id` text,
	`reason` text,
	`created_at` integer NOT NULL,
	`expires_at` integer,
	`released_at` integer
);
--> statement-breakpoint
CREATE INDEX `claims_room_active` ON `claims` (`room_id`,`released_at`);--> statement-breakpoint
CREATE TABLE `contract_versions` (
	`contract_id` text NOT NULL,
	`version` integer NOT NULL,
	`content` text NOT NULL,
	`bindings` text NOT NULL,
	`author` text NOT NULL,
	`proposal_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`contract_id`, `version`),
	FOREIGN KEY (`contract_id`) REFERENCES `contracts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `contracts` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`description` text NOT NULL,
	`owner_member_id` text NOT NULL,
	`owner_agent_id` text,
	`consumers` text NOT NULL,
	`version` integer NOT NULL,
	`content` text NOT NULL,
	`bindings` text NOT NULL,
	`declarations` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `contracts_room_name` ON `contracts` (`room_id`,`name`);--> statement-breakpoint
CREATE TABLE `events` (
	`room_id` text NOT NULL,
	`seq` integer NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`actor` text NOT NULL,
	`at` integer NOT NULL,
	`data` text NOT NULL,
	PRIMARY KEY(`room_id`, `seq`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_id_unique` ON `events` (`id`);--> statement-breakpoint
CREATE TABLE `handoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`task_id` text NOT NULL,
	`from_actor` text NOT NULL,
	`to_agent_id` text,
	`to_member_id` text,
	`context` text NOT NULL,
	`created_at` integer NOT NULL,
	`accepted_at` integer,
	`accepted_by` text,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `handoffs_room` ON `handoffs` (`room_id`);--> statement-breakpoint
CREATE TABLE `members` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `members_token_hash_unique` ON `members` (`token_hash`);--> statement-breakpoint
CREATE INDEX `members_room` ON `members` (`room_id`);--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`seq` integer NOT NULL,
	`from_actor` text NOT NULL,
	`to_target` text NOT NULL,
	`to_kind` text NOT NULL,
	`to_id` text,
	`thread_id` text,
	`body` text NOT NULL,
	`task_change_request_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `messages_room_seq` ON `messages` (`room_id`,`seq`);--> statement-breakpoint
CREATE TABLE `proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`contract_id` text NOT NULL,
	`base_version` integer NOT NULL,
	`content` text NOT NULL,
	`bindings` text NOT NULL,
	`summary` text NOT NULL,
	`proposed_by` text NOT NULL,
	`status` text NOT NULL,
	`required_approvers` text NOT NULL,
	`reviews` text NOT NULL,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`contract_id`) REFERENCES `contracts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `proposals_room` ON `proposals` (`room_id`);--> statement-breakpoint
CREATE TABLE `questions` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`task_id` text,
	`asked_by` text NOT NULL,
	`to_member_id` text NOT NULL,
	`body` text NOT NULL,
	`status` text NOT NULL,
	`answer` text,
	`answered_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `questions_room` ON `questions` (`room_id`);--> statement-breakpoint
CREATE TABLE `rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`repo` text,
	`invite_code` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rooms_invite_code_unique` ON `rooms` (`invite_code`);--> statement-breakpoint
CREATE TABLE `task_change_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`task_id` text NOT NULL,
	`requested_by` text NOT NULL,
	`approver_member_id` text NOT NULL,
	`change` text NOT NULL,
	`reason` text NOT NULL,
	`status` text NOT NULL,
	`decided_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tcr_room` ON `task_change_requests` (`room_id`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`room_id` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`status` text NOT NULL,
	`assignee_agent_id` text,
	`assignee_member_id` text,
	`depends_on` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`version` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tasks_room` ON `tasks` (`room_id`);--> statement-breakpoint
CREATE TABLE `working_sets` (
	`room_id` text NOT NULL,
	`client_id` text NOT NULL,
	`member_id` text NOT NULL,
	`agent_id` text,
	`branch` text,
	`base_commit` text,
	`files` text NOT NULL,
	`generated_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	PRIMARY KEY(`room_id`, `client_id`)
);
