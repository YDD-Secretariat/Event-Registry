# Event Registry

One registration system for every programme. Data lives in **Supabase (Postgres)**; the **Excel workbook stays** as the
way you configure programmes, load rosters, and take backups — it syncs in both directions.

```
browser pages ──► /api/registry (server, holds the Supabase key) ──► Supabase
                                         ▲
Event_Registry_Database.xlsx ◄── npm run xlsx:export / xlsx:import ──►
```

## Set up

1. **Supabase**: create a project → SQL Editor → run `supabase/schema.sql`.
2. **Keys**: Project Settings ▸ API → copy the URL and the **service_role** key. Put them in `.env` (local) or in
   Vercel/Render environment variables as `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Never put the key in `config.js`.
3. **Load the workbook**: put your workbook at `database/Event_Registry_Database.xlsx`, then
   `npm install` and `npm run xlsx:import -- database/Event_Registry_Database.xlsx --dry` (check), then without `--dry`.
   Re-running is safe (upserts); the activity log is only loaded into an empty table.
4. **Run**: `npm start` (Render/local) — or deploy to Vercel; `api/registry.js` is picked up automatically.

## Day to day

- **Add a programme**: add a row in Supabase ▸ Table Editor ▸ `programs`, or edit the Programs sheet and re-import.
- **Excel copy any time**: `npm run xlsx:export -- database/backup.xlsx` writes the same sheets and columns as before.
- Rosters: paste into the WorkerRoster sheet and re-import (or insert into `worker_roster`).
- Attendance-sheet photos go to the private Storage bucket `attendance-sheets/<ProgramID>/<SchoolID>/`.

## Notes

- `database/*.xlsx` is git-ignored: it contains names and phone numbers. Keep the GitHub repo private.
- `apps-script/Code.gs` is kept only for reference; the app no longer calls Apps Script.
- Offline queue, duplicate-school warning and per-programme settings behave as before. Retries are de-duplicated by a
  unique index on `(program_id, request_id)` instead of a 6-hour cache.
