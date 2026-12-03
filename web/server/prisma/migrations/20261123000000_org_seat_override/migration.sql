-- Platform-admin seat override. Nullable and additive: existing rows keep
-- using the plan cap in "seats" until an admin sets a value.

-- AlterTable
ALTER TABLE "organization_subscription" ADD COLUMN "seats_override" INTEGER;
