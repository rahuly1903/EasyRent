-- AlterTable
ALTER TABLE "ProductRentalConfig" ADD COLUMN "metafieldPending" BOOLEAN NOT NULL DEFAULT false;

-- Close Saturday and Sunday starts on every product, and drop the unused "end" flags.
UPDATE "ProductRentalConfig"
SET "weekdays" = jsonb_build_object(
  'sunday', jsonb_build_object('start', false),
  'monday', jsonb_build_object('start', COALESCE("weekdays"->'monday'->'start', 'true'::jsonb)),
  'tuesday', jsonb_build_object('start', COALESCE("weekdays"->'tuesday'->'start', 'true'::jsonb)),
  'wednesday', jsonb_build_object('start', COALESCE("weekdays"->'wednesday'->'start', 'true'::jsonb)),
  'thursday', jsonb_build_object('start', COALESCE("weekdays"->'thursday'->'start', 'true'::jsonb)),
  'friday', jsonb_build_object('start', COALESCE("weekdays"->'friday'->'start', 'true'::jsonb)),
  'saturday', jsonb_build_object('start', false)
);

-- The app rewrites the storefront metafield of these products the next time it is opened.
UPDATE "ProductRentalConfig" SET "metafieldPending" = true WHERE "active" = true;
