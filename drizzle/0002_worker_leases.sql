ALTER TABLE `agent_tasks` ADD `lockedBy` varchar(128);--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `leaseExpiresAt` timestamp;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `heartbeatAt` timestamp;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `attemptCount` int DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_tasks` ADD `nextRunAt` timestamp;--> statement-breakpoint
CREATE INDEX `agent_tasks_queue_idx` ON `agent_tasks` (`status`,`leaseExpiresAt`,`updatedAt`);