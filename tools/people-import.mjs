// Cleans WorkerRoster + RegisteredPeople from the workbook into ONE people repository in Supabase,
// and links the people already registered at events to it.
//   npm run people:import -- database/Event_Registry_Database.xlsx --dry     (preview + report, writes nothing to Supabase)
//   npm run people:import -- database/Event_Registry_Database.xlsx           (does it; safe to repeat)
import 'dotenv/config';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import { createClient } from '@supabase/supabase-js';
import { buildPeople, nameKey, str } from './people-clean.mjs';

const [file, ...flags] = process.argv.slice(2);
if (!file) { console.error('Usage: node tools/people-import.mjs <workbook.xlsx> [--dry]'); process.exit(1); }
const dry = flags.includes('--dry');

const cell = v => (v && typeof v === 'object' && v.result !== undefined ? v.result : v instanceof Date ? v.toISOString() : v);
function rows(ws) {
  if (!ws) return [];
  const head = []; ws.getRow(1).eachCell({ includeEmpty: true }, (c, n) => { head[n] = str(cell(c.value)); });
  const out = [];
  ws.eachRow((row, r) => { if (r === 1) return; const o = {}; head.forEach((h, i) => { if (h) o[h] = cell(row.getCell(i).value); }); if (o.ProgramID) out.push(o); });
  return out;
}
const detailsOf = v => { const t = str(v); try { const j = JSON.parse(t); return str(j.Details || j.details || ''); } catch { return t; } };

const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
const programGroups = {}; rows(wb.getWorksheet('Programs')).forEach(p => { programGroups[p.ProgramID] = str(p.Groups).split(',').map(s => s.trim()).filter(Boolean); });
const roster = rows(wb.getWorksheet('WorkerRoster')).map(r => ({ programId: r.ProgramID, rosterId: r.RosterID, name: r['Full Name'], station: r.Station, phone: r['Phone Number'], details: r.Details }));
const registered = rows(wb.getWorksheet('RegisteredPeople')).map(r => ({ programId: r.ProgramID, regId: str(r.RegistrationID), rosterRowId: r.RosterRowId,
  name: r.FullName, station: r.Station, phone: r.Phone, details: detailsOf(r.OtherDetails), registeredAt: r.RegisteredAt }));

const { people, links, issues } = buildPeople(roster, registered, programGroups);
const byType = {}; issues.forEach(i => { byType[i.type] = (byType[i.type] || 0) + 1; });
console.log(`Read ${roster.length} roster rows + ${registered.length} registered rows → ${people.length} unique people, ${links.length} event registrations linked.`);
Object.entries(byType).forEach(([t, n]) => console.log(`  ${t}: ${n}`));

const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
fs.mkdirSync('database', { recursive: true });
fs.writeFileSync('database/people-cleanup-report.csv', 'Type,Detail\n' + issues.map(i => q(i.type) + ',' + q(i.detail)).join('\n'));
console.log('Report written: database/people-cleanup-report.csv (open it to review merges and problems)');
if (dry) { console.log('Dry run — nothing written to Supabase.'); process.exit(0); }

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const must = ({ error }, what) => { if (error) { console.error(`✗ ${what}: ${error.message}`); process.exit(1); } };

// Re-runs: reuse anyone already in the repository (same name, compatible phone) instead of adding them twice.
const existing = []; for (let from = 0; ; from += 1000) {
  const { data, error } = await db.from('people').select('person_id,name_key,phone').range(from, from + 999); must({ error }, 'read people');
  existing.push(...data); if (data.length < 1000) break;
}
const idMap = new Map(), fresh = [];
people.forEach(p => {
  const hit = existing.find(e => e.name_key === nameKey(p.name) && (!e.phone || !p.phone || e.phone === p.phone));
  if (hit) idMap.set(p.id, hit.person_id);
  else { idMap.set(p.id, p.id); fresh.push({ person_id: p.id, full_name: p.name, name_key: nameKey(p.name), phone: p.phone, gender: '', age_group: p.age,
    home_group: p.group, location: p.place || '', source: p.walkIn ? 'Imported (walk-in)' : 'Imported from workbook' }); }
});
for (let i = 0; i < fresh.length; i += 500) must(await db.from('people').upsert(fresh.slice(i, i + 500), { onConflict: 'person_id', ignoreDuplicates: true }), 'people');
console.log(`✓ people: ${fresh.length} added, ${people.length - fresh.length} already there`);

const reg = links.map(l => ({ registration_id: l.regId, program_id: l.programId, roster_row_id: idMap.get(l.personId), person_id: idMap.get(l.personId),
  full_name: l.name, station: l.station, phone: l.phone, age_group: l.age, category: 'Worker' }));
for (let i = 0; i < reg.length; i += 200) must(await db.from('registered_people').upsert(reg.slice(i, i + 200), { onConflict: 'registration_id' }), 'registered_people');
console.log(`✓ registered_people: ${reg.length} linked to the repository (type set to Worker — change in Supabase if some were members)`);
