// Loads a school list (Excel) into Supabase as the school directory for one programme.
//   npm run schools:import -- database/school_retreat_list.xlsx COUPLES-CONFERENCE-2026 [--dry]
// Reads the first sheet; the school name is the column headed "NAME OF SCHOOL" and the count the one headed "NUMBER OF STUDENT".
import 'dotenv/config';
import ExcelJS from 'exceljs';
import { createClient } from '@supabase/supabase-js';

const [file, programId, ...flags] = process.argv.slice(2);
if (!file || !programId) { console.error('Usage: node tools/schools-import.mjs <file.xlsx> <PROGRAM-ID> [--dry]'); process.exit(1); }
const dry = flags.includes('--dry');
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const lev = (a, b) => { let p = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) { let d = p[0]; p[0] = i; for (let j = 1; j <= b.length; j++) { const t = p[j]; p[j] = Math.min(p[j] + 1, p[j - 1] + 1, d + (a[i - 1] === b[j - 1] ? 0 : 1)); d = t; } } return p[b.length]; };

const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
const ws = wb.worksheets[0];
const head = []; ws.getRow(1).eachCell({ includeEmpty: true }, (c, n) => { head[n] = String(c.value ?? '').trim().toLowerCase(); });
const nameCol = head.findIndex(h => h && h.includes('school')), cntCol = head.findIndex(h => h && h.includes('student'));
if (nameCol < 1) { console.error('Could not find a "NAME OF SCHOOL" column.'); process.exit(1); }

const merged = new Map(), skipped = [], notes = [];
ws.eachRow((row, r) => {
  if (r === 1) return;
  const raw = String(row.getCell(nameCol).value ?? '').replace(/\s+/g, ' ').trim();
  const cnt = parseInt(row.getCell(cntCol).value, 10) || 0;
  const key = norm(raw);
  if (!raw || raw.length < 4 || /^(total|secertariat|secretariat|secretaries|groups and)/i.test(raw)) { if (raw) skipped.push(`row ${r}: "${raw}"`); return; }
  if (merged.has(key)) { merged.get(key).expected_count += cnt; notes.push(`merged duplicate "${raw}" (row ${r})`); }
  else merged.set(key, { program_id: programId, school_name: raw, normalized_name: key, expected_count: cnt });
});
const rows = [...merged.values()];
const keys = rows.map(r => r.normalized_name);
for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++)
  if (1 - lev(keys[i], keys[j]) / Math.max(keys[i].length, keys[j].length) >= 0.85) notes.push(`similar names — check: "${rows[i].school_name}" / "${rows[j].school_name}"`);

console.log(`${rows.length} schools ready for ${programId}`);
skipped.forEach(s => console.log('  skipped', s)); notes.forEach(n => console.log('  note:', n));
if (dry) { console.log('Dry run — nothing written.'); process.exit(0); }

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const { error } = await db.from('school_directory').upsert(rows, { onConflict: 'program_id,normalized_name' });
if (error) { console.error('✗', error.message); process.exit(1); }
console.log('✓ Loaded into school_directory');
