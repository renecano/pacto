CREATE TABLE `alert_suppressions` (
	`room_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`alert_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`room_id`, `fingerprint`)
);
