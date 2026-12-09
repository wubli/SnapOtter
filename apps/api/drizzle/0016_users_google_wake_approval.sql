-- This fork first shipped the Google wake approval column as migration 0014,
-- before upstream added its own 0014 and 0015. Installs that already ran the
-- fork migration recorded a newer timestamp than upstream 0014, so drizzle
-- skips upstream 0014 there. Add the column only once and seed approvals only
-- when the column is created, so revoked approvals stay revoked on replay.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'users'
      AND column_name = 'google_wake_approved'
  ) THEN
    ALTER TABLE "users" ADD COLUMN "google_wake_approved" boolean DEFAULT false NOT NULL;
    UPDATE "users" AS u
    SET "google_wake_approved" = true
    WHERE u."email" IS NOT NULL
      AND u."auth_provider" IN ('local', 'oidc')
      AND EXISTS (
        SELECT 1 FROM "audit_log" AS a
        WHERE a."action" = 'USER_CREATED'
          AND a."target_id" = u."id"
          AND a."details"->>'via' = 'google-approval-cli'
      );
  END IF;
END $$;
--> statement-breakpoint
-- Repeat upstream 0014 for installs that skipped it: keep the password rules
-- an existing install was enforcing. Rows an admin saved are left alone.
INSERT INTO "settings" ("key", "value", "updated_at")
SELECT defaults."key", defaults."value", now()
FROM (
  VALUES
    ('passwordMinLength', '8'),
    ('passwordRequireUppercase', 'true'),
    ('passwordRequireLowercase', 'true'),
    ('passwordRequireDigit', 'true')
) AS defaults ("key", "value")
WHERE EXISTS (SELECT 1 FROM "users")
ON CONFLICT ("key") DO NOTHING;
