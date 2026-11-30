# SHR client identity migration

This is a one-time, idempotent SQLite schema/data migration for the Android/website integration.

## What it changes

- Creates the `clients` table with a unique normalized international phone number and unique sequential `SHR-n` public ID.
- Adds `enquiries.client_id`.
- Adds the original WhatsApp timestamp fields: `whatsapp_message_timestamp`, `whatsapp_message_at` (UTC ISO), and `whatsapp_message_at_harare` (Africa/Harare).
- Backfills existing `whatsapp_business` enquiries with a valid international phone number, ordered by earliest `created_at` and then enquiry ID.
- Reuses one client ID for repeated messages from the same normalized number.
- Leaves website enquiries and WhatsApp enquiries without a valid international phone number unchanged (their client ID remains null).

It does not delete or rewrite enquiries, staff, audit records, webhook events, bookings, payments, or hotel content.

## Before running

1. Run this on a staging database first.
2. Take and verify a private SQLite backup of the exact database file.
3. Stop or scale the backend to one instance so webhook writes do not race the migration.
4. Confirm `RAILWAY_VOLUME_MOUNT_PATH` and `DATABASE_PATH` point to the intended persistent-volume database.

## Run

From the `server/` directory:

```bash
NODE_ENV=production npm run migrate:client-identities
```

The command uses the configured Railway volume path, opens the existing SQLite file directly, applies the migration in an immediate transaction, and prints the resulting client count. It does not create a replacement database.

## Deployment order

1. Back up the staging database.
2. Run the migration command against staging.
3. Confirm the migration summary and inspect sample client/enquiry mappings.
4. Deploy the Android API integration backend to staging.
5. Verify returning customers retain their ID after another inbound message.
6. Repeat backup and migration on production only after staging acceptance and an approved maintenance window.
7. Deploy the backend version whose production schema validator requires the new clients table and enquiry columns.

Do not deploy the new backend to a database that has not been migrated: production startup deliberately fails closed when required schema elements are missing.
