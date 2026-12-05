CREATE TABLE `sync_command_receipts` (
	`room_id` text NOT NULL,
	`principal_id` text NOT NULL,
	`command_id` text NOT NULL,
	`request_hash` text NOT NULL,
	`result_json` text NOT NULL,
	`revision` integer NOT NULL,
	`epoch` text NOT NULL,
	`commit_token` text NOT NULL,
	PRIMARY KEY(`room_id`, `principal_id`, `command_id`),
	FOREIGN KEY (`room_id`) REFERENCES `sync_rooms`(`room_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sync_receipts_revision_positive" CHECK("sync_command_receipts"."revision" > 0),
	CONSTRAINT "sync_receipts_result_valid_json" CHECK(json_valid("sync_command_receipts"."result_json"))
);
--> statement-breakpoint
CREATE TABLE `sync_rooms` (
	`room_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`epoch` text NOT NULL,
	`state_json` text NOT NULL,
	CONSTRAINT "sync_rooms_revision_nonnegative" CHECK("sync_rooms"."revision" >= 0),
	CONSTRAINT "sync_rooms_epoch_nonempty" CHECK(length("sync_rooms"."epoch") > 0),
	CONSTRAINT "sync_rooms_state_valid_json" CHECK(json_valid("sync_rooms"."state_json"))
);
