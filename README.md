# Event Registry

One registration system for every programme. Data lives in **Supabase (Postgres)**; the **Excel workbook stays** as the
way you configure programmes, load rosters, and take backups — it syncs in both directions.

```
browser pages ──► /api/registry (server, holds the Supabase key) ──► Supabase
                                         ▲
Event_Registry_Database.xlsx ◄── npm run xlsx:export / xlsx:import ──►
```

## Set up

1. **Supabase**: create a project → SQL Editor → run `supabase/schema.sql`, then `supabase/people-migration.sql`.
2. **Keys**: Project Settings ▸ API → copy the project URL and the **secret** key. Put them in `.env` (local) or in Vercel
   environment variables as `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `ADMIN_PIN` (the PIN for the Manage programmes page).
3. **Load the data**: `npm install`, then
   - `npm run xlsx:import -- database/Event_Registry_Database.xlsx` (programmes, schools, activity)
   - `npm run people:import -- database/Event_Registry_Database.xlsx --dry` → read `database/people-cleanup-report.csv`, then run it again without `--dry`
   - `npm run schools:import -- database/school_list.xlsx PROGRAMME-ID` (the school dropdown list)
4. **Run**: `npm start` locally (uses `dev-server.js`), or deploy to Vercel (`api/registry.js` is the API).

## How registration works now

- **Workers, Members and Visitors** all use `check-in.html`: type a name or phone number → pick the person from the shared
  **people repository** → confirm phone, gender, group (visitors: location) → register. Not found? Add as new: the person is
  saved to the repository *and* to this event's registered list in one step. The same person can't register twice for one event
  (a name in a different order counts as the same person).
- **Schools** still use headcounts (they arrive as a group) and pick from the school directory.
- **Dashboard** (`dashboard.html`) and **Kitchen view** read one live summary: totals, gender split, groups, visitors by
  location, age groups, registrations by hour, schools arrived vs expected, latest registrations, CSV exports.

## Notes

- `database/*.xlsx` is git-ignored: it holds names and phone numbers. Keep the GitHub repo private.
- `npm run xlsx:export -- database/backup.xlsx` still writes the workbook; the people repository is not part of that export yet.
- The old count-based pages (bulk members, bulk workers, visitor headcount) are removed; their tables are kept untouched.
