ALTER TABLE "drivers" ADD COLUMN "app_access" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "drivers" ADD COLUMN "is_online" boolean DEFAULT false NOT NULL;