// Keeps the Excel workbook and Supabase in step.
//   npm run xlsx:import -- database/Event_Registry_Database.xlsx   workbook  → Supabase (upsert; safe to repeat)
//   npm run xlsx:export -- database/backup.xlsx                    Supabase  → workbook (same sheets/columns as before)
// Add --dry to `import` to validate the workbook without writing anything.
import 'dotenv/config';
import ExcelJS from 'exceljs';
import { createClient } from '@supabase/supabase-js';

const [cmd, file, ...flags] = process.argv.slice(2);
const dry = flags.includes('--dry');
if (!['import', 'export'].includes(cmd) || !file) { console.error('Usage: node tools/xlsx-sync.mjs <import|export> <file.xlsx> [--dry]'); process.exit(1); }

const bool = v => v === true || String(v).toUpperCase() === 'TRUE';
const text = v => (v == null ? '' : (v instanceof Date ? v.toISOString() : typeof v === 'object' && v.result !== undefined ? String(v.result) : String(v)));
const int = v => { const n = parseInt(v, 10); return isNaN(n) || n < 0 ? 0 : n; };
const ts = v => { const d = v instanceof Date ? v : new Date(v); return isNaN(d) ? null : d.toISOString(); };
const json = v => { try { return v ? JSON.parse(v) : {}; } catch { return { Details: String(v) }; } };

// sheet → table, with column mapping in both directions.  [sheetHeader, dbColumn, toDb(v), fromDb(v)]
const id = v => text(v).trim(), plain = v => v, fmtTs = v => (v ? new Date(v) : '');
const TABLES = [
  ['Programs', 'programs', 'id', [
    ['ProgramID', 'id', id], ['Name', 'name', text], ['Tagline', 'tagline', text], ['Status', 'status', v => text(v) || 'Active'],
    ['Groups', 'groups', text], ['OtherGroup', 'other_group', text], ['VisitorsInMembers', 'visitors_in_members', bool],
    ['ModSchools', 'mod_schools', bool], ['ModMembers', 'mod_members', bool], ['ModVisitors', 'mod_visitors', bool],
    ['ModWorkersBulk', 'mod_workers_bulk', bool], ['ModIndividuals', 'mod_individuals', bool], ['ModUploads', 'mod_uploads', bool],
    ['MemberLabel', 'member_label', text], ['WorkerLabel', 'worker_label', text], ['SchoolLabel', 'school_label', text],
    ['StudentLabel', 'student_label', text], ['GroupLabel', 'group_label', text], ['StationHint', 'station_hint', text], ['Accent', 'accent', text]]],
  ['WorkerRoster', 'worker_roster', 'roster_id', [
    ['ProgramID', 'program_id', id], ['RosterID', 'roster_id', id], ['Full Name', 'full_name', text], ['Station', 'station', text],
    ['Phone Number', 'phone', text], ['Details', 'details', text]]],
  ['RegisteredPeople', 'registered_people', 'registration_id', [
    ['ProgramID', 'program_id', id], ['RegistrationID', 'registration_id', id], ['RosterRowId', 'roster_row_id', id], ['FullName', 'full_name', text],
    ['Station', 'station', text], ['Phone', 'phone', text], ['OtherDetails', 'other_details', json], ['RegisteredAt', 'registered_at', ts], ['SubmittedBy', 'submitted_by', text]]],
  ['Schools', 'schools', 'school_id', [
    ['ProgramID', 'program_id', id], ['SchoolID', 'school_id', id], ['SchoolName', 'school_name', text], ['NormalizedName', 'normalized_name', text],
    ['Location', 'location', text], ['CoordinatorName', 'coordinator_name', text], ['CoordinatorPhone', 'coordinator_phone', text],
    ['CoordinatorLocation', 'coordinator_location', text], ['Male', 'male', int], ['Female', 'female', int], ['Total', 'total', null], ['Station', 'station', text],
    ['Timestamp', 'created_at', ts], ['PhotoFolderUrl', 'photo_folder_url', text], ['PhotoCount', 'photo_count', int]]],
  ['BulkRegistrations', 'bulk_registrations', 'entry_id', [
    ['ProgramID', 'program_id', id], ['EntryID', 'entry_id', id], ['Group', 'grp', text], ['Category', 'category', text], ['Count', 'count', null], ['RegisteredAt', 'registered_at', ts],
    ['SubmittedBy', 'submitted_by', text], ['Male', 'male', int], ['Female', 'female', int], ['Station', 'station', text], ['RequestId', 'request_id', v => text(v) || null]]],
  ['WorkerBulk', 'worker_bulk', 'entry_id', [
    ['ProgramID', 'program_id', id], ['EntryID', 'entry_id', id], ['Male', 'male', int], ['Female', 'female', int], ['Total', 'total', null], ['RegisteredAt', 'registered_at', ts],
    ['SubmittedBy', 'submitted_by', text], ['Station', 'station', text], ['RequestId', 'request_id', v => text(v) || null]]],
  ['VisitorRegistrations', 'visitor_registrations', 'entry_id', [
    ['ProgramID', 'program_id', id], ['EntryID', 'entry_id', id], ['Category', 'category', text], ['Male', 'male', int], ['Female', 'female', int], ['Total', 'total', null],
    ['Notes', 'notes', text], ['Station', 'station', text], ['RegisteredAt', 'registered_at', ts], ['RequestId', 'request_id', v => text(v) || null]]]
];
const LOG = ['ActivityLog', 'activity_log', [['ProgramID', 'program_id', id], ['Timestamp', 'logged_at', ts], ['Station', 'station', text], ['Action', 'action', text], ['Details', 'details', text]]];

const sb = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const must = ({ error }, what) => { if (error) { console.error(`✗ ${what}: ${error.message}`); process.exit(1); } };

function sheetRows(ws, cols) {
  if (!ws) return [];
  const head = []; ws.getRow(1).eachCell({ includeEmpty: true }, (c, n) => { head[n] = text(c.value).trim(); });
  const out = [];
  ws.eachRow((row, r) => {
    if (r === 1) return;
    const o = {}; cols.forEach(([h, col, fn]) => { if (!fn) return; const i = head.indexOf(h); if (i > 0) o[col] = fn(row.getCell(i).value instanceof Object && row.getCell(i).value.result !== undefined ? row.getCell(i).value.result : row.getCell(i).value); });
    const first = cols[0][1];
    if (o[first]) out.push(o);   // skip blank/formula-only rows
  });
  return out;
}

async function doImport() {
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
  const data = {}; TABLES.forEach(([sheet, , , cols]) => { data[sheet] = sheetRows(wb.getWorksheet(sheet), cols); });
  data.ActivityLog = sheetRows(wb.getWorksheet(LOG[0]), LOG[2]);

  // Rows that point at a programme missing from the Programs sheet would break the foreign key. Add a closed stub instead.
  const known = new Set(data.Programs.map(p => p.id));
  const orphans = new Set();
  [...TABLES.slice(1).map(t => data[t[0]]), data.ActivityLog].forEach(rows => rows.forEach(r => { if (!known.has(r.program_id)) orphans.add(r.program_id); }));
  orphans.forEach(pid => { console.warn(`! ProgramID "${pid}" has data but no row in Programs — adding it as a Closed programme (edit it later).`);
    data.Programs.push({ id: pid, name: pid, tagline: '', status: 'Closed', groups: '', other_group: '' }); });

  console.log(Object.entries(data).map(([k, v]) => `${k}: ${v.length}`).join('  '));
  if (dry) return console.log('Dry run — nothing written.');

  const db = sb();
  for (const [sheet, table, key] of TABLES) {
    const rows = data[sheet]; if (!rows.length) continue;
    for (let i = 0; i < rows.length; i += 500) must(await db.from(table).upsert(rows.slice(i, i + 500), { onConflict: key }), sheet);
    console.log(`✓ ${sheet}: ${rows.length}`);
  }
  // Activity log has no natural key: only load it into an empty table so re-imports never duplicate it.
  const { count } = await db.from('activity_log').select('*', { count: 'exact', head: true });
  if (!count && data.ActivityLog.length) { must(await db.from('activity_log').insert(data.ActivityLog), 'ActivityLog'); console.log(`✓ ActivityLog: ${data.ActivityLog.length}`); }
  else if (count) console.log('• ActivityLog already has rows in Supabase — skipped.');
}

async function doExport() {
  const db = sb(), wb = new ExcelJS.Workbook();
  const sheets = [...TABLES.map(([s, t, , c]) => [s, t, c]), LOG];
  for (const [sheet, table, cols] of sheets) {
    const rows = []; for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from(table).select('*').range(from, from + 999); must({ error }, sheet);
      rows.push(...data); if (data.length < 1000) break;
    }
    const ws = wb.addWorksheet(sheet);
    ws.addRow(cols.map(c => c[0])).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }];
    rows.forEach(r => ws.addRow(cols.map(([, col]) => {
      const v = r[col]; if (v == null) return '';
      if (col === 'other_details') return JSON.stringify(v);
      if (/(_at|timestamp)$/.test(col) || col === 'created_at') return new Date(v);
      return v;
    })));
    console.log(`✓ ${sheet}: ${rows.length}`);
  }
  await wb.xlsx.writeFile(file); console.log('Saved', file);
}

await (cmd === 'import' ? doImport() : doExport());
