// Event Registry — API (Supabase). Same actions/response shapes as the old Apps Script,
// so the pages keep working. Runs on Vercel (/api/registry) or via server.js (Render/local).
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const DUPLICATE_THRESHOLD = 80;
const BUCKET = 'attendance-sheets';
let _sb;
const sb = () => {
  if (_sb) return _sb;
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('Server is missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.');
  return (_sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }));
};

/* ---------------------------------------------------------------- helpers */
const num = v => { const n = parseInt(v, 10); return isNaN(n) || n < 0 ? 0 : n; };
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const newId = p => p + randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();
const str = v => String(v == null ? '' : v).trim();
const byTimeDesc = f => (a, b) => new Date(b[f] || 0) - new Date(a[f] || 0);

function check({ error }) { if (error) throw new Error(error.message); }
const isDup = (error, idx) => error && error.code === '23505' && String(error.message).includes(idx);

// Supabase returns max 1000 rows per request — page through so big events are never truncated.
async function all(table, programId, order) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb().from(table).select('*').eq('program_id', programId).range(from, from + 999);
    if (order) q = q.order(order, { ascending: true });
    const { data, error } = await q; check({ error });
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function log(prog, station, action, details) {
  try { await sb().from('activity_log').insert({ program_id: prog.id, station: station || '', action, details }); } catch (_) {}
}

/* -------------------------------------------- row mappers (DB → client keys) */
const mapSchool = r => ({ SchoolID: r.school_id, SchoolName: r.school_name, NormalizedName: r.normalized_name, Location: r.location,
  CoordinatorName: r.coordinator_name, CoordinatorPhone: r.coordinator_phone, CoordinatorLocation: r.coordinator_location,
  Male: r.male, Female: r.female, Total: r.total, Station: r.station, Timestamp: r.created_at,
  PhotoFolderUrl: r.photo_folder_url, PhotoCount: r.photo_count });
const mapBulk = r => ({ EntryID: r.entry_id, Group: r.grp, Category: r.category, Count: r.count, RegisteredAt: r.registered_at,
  SubmittedBy: r.submitted_by, Male: r.male, Female: r.female, Station: r.station });
const mapWBulk = r => ({ EntryID: r.entry_id, Male: r.male, Female: r.female, Total: r.total, Count: r.total,
  RegisteredAt: r.registered_at, SubmittedBy: r.submitted_by, Station: r.station });
const mapVisitor = r => ({ EntryID: r.entry_id, Category: r.category, Male: r.male, Female: r.female, Total: r.total,
  Notes: r.notes, Station: r.station, RegisteredAt: r.registered_at });

/* ------------------------------------------------------------- programmes */
function programFromRow(r) {
  const groups = str(r.groups).split(',').map(g => g.trim()).filter(Boolean);
  const other = str(r.other_group);
  if (other && !groups.includes(other)) groups.push(other);
  return {
    id: r.id, name: r.name || r.id, tagline: r.tagline || '', status: r.status || 'Active',
    groups, otherGroup: other, visitorsInMembers: !!r.visitors_in_members,
    modules: { schools: !!r.mod_schools, members: !!r.mod_members, visitors: !!r.mod_visitors,
      workersBulk: !!r.mod_workers_bulk, individuals: !!r.mod_individuals, uploads: !!r.mod_uploads },
    labels: { member: r.member_label || 'Members', worker: r.worker_label || 'Workers', school: r.school_label || 'School',
      student: r.student_label || 'Students', group: r.group_label || 'Group', stationHint: r.station_hint || 'e.g. Desk 3' },
    accent: r.accent || '#4f46e5'
  };
}
async function loadProgram(id) {
  if (!id) return null;
  const { data, error } = await sb().from('programs').select('*').eq('id', id).maybeSingle(); check({ error });
  return data ? programFromRow(data) : null;
}
async function getPrograms() {
  const { data, error } = await sb().from('programs').select('*').order('id'); check({ error });
  return { programs: data.map(programFromRow).map(p => ({ id: p.id, name: p.name, tagline: p.tagline, status: p.status, accent: p.accent })) };
}

/* ---------------------------------------------------------------- schools */
function levenshtein(a, b) {
  if (a === b) return 0; if (!a.length) return b.length; if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]; prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j], cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + cost); diag = tmp;
    }
  }
  return prev[b.length];
}
function similarity(a, b) {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return 0; if (na === nb) return 100;
  return Math.round((1 - levenshtein(na, nb) / Math.max(na.length, nb.length)) * 100);
}

async function registerSchool(req, prog) {
  const name = str(req.schoolName), male = num(req.male), female = num(req.female);
  if (name.length < 2) return { success: false, error: `Enter the ${prog.labels.school.toLowerCase()} name.` };
  if (male + female <= 0) return { success: false, error: 'Enter at least one male or female headcount.' };
  if (!req.confirmedNotDuplicate && !req.fromQueue) {
    const matches = (await all('schools', prog.id)).map(s => ({ schoolName: s.school_name, similarity: similarity(name, s.school_name),
      coordinatorName: s.coordinator_name, coordinatorPhone: s.coordinator_phone, male: s.male, female: s.female, total: s.total, station: s.station }))
      .filter(m => m.similarity >= DUPLICATE_THRESHOLD).sort((a, b) => b.similarity - a.similarity).slice(0, 5);
    if (matches.length) return { success: false, duplicate: true, needsConfirmation: true, matches };
  }
  const school_id = newId('SCH-');
  const { error } = await sb().from('schools').insert({ school_id, program_id: prog.id, school_name: name, normalized_name: norm(name),
    location: str(req.location), coordinator_name: str(req.coordinatorName), coordinator_phone: str(req.coordinatorPhone),
    coordinator_location: str(req.coordinatorLocation), male, female, station: str(req.station), request_id: req.clientRequestId || null });
  if (isDup(error, 'schools_request_uq')) return { success: true, alreadyProcessed: true };
  check({ error });
  await log(prog, req.station, 'REGISTER_SCHOOL', `${name} (${male + female})`);
  return { success: true, schoolId: school_id, schoolName: name, total: male + female };
}
async function getSchoolDirectory(r, prog) {
  const [dir, regd] = await Promise.all([all('school_directory', prog.id, 'school_name'), all('schools', prog.id)]);
  const done = new Set(regd.map(x => x.normalized_name || norm(x.school_name)));
  return { schools: dir.map(d => ({ name: d.school_name, registered: done.has(d.normalized_name) })) };
}
const getSchools = async (r, prog) => ({ schools: (await all('schools', prog.id)).map(mapSchool) });
async function getRecent(req, prog) {
  const limit = num(req.limit) || 8;
  return { recent: (await all('schools', prog.id)).map(mapSchool).sort(byTimeDesc('Timestamp')).slice(0, limit) };
}
async function getStats(r, prog) {
  const s = await all('schools', prog.id);
  const totalMale = s.reduce((n, x) => n + x.male, 0), totalFemale = s.reduce((n, x) => n + x.female, 0);
  return { totalStudents: totalMale + totalFemale, totalSchools: s.length, totalMale, totalFemale };
}

/* ---------------------------------------------------------- members (bulk) */
async function insertEntry(table, row, idx, prog, req, action, details, total) {
  const { error } = await sb().from(table).insert(row);
  if (isDup(error, idx)) return { success: true, alreadyProcessed: true };
  check({ error });
  await log(prog, req.station, action, details);
  return { success: true, total };
}

async function registerBulkMembers(req, prog) {
  const group = str(req.group);
  if (!prog.groups.includes(group)) return { success: false, error: `Choose a valid ${prog.labels.group.toLowerCase()}.` };
  const male = num(req.male), female = num(req.female);
  if (male + female <= 0) return { success: false, error: 'Enter at least one male or female count.' };
  return insertEntry('bulk_registrations', { entry_id: newId('BLK-'), program_id: prog.id, grp: group, category: 'Members', male, female,
    station: str(req.station), submitted_by: str(req.submittedBy), request_id: req.clientRequestId || null },
    'bulk_request_uq', prog, req, 'REGISTER_BULK', `${group} M${male} F${female}`, male + female);
}
async function getRecentBulk(req, prog) {
  const limit = num(req.limit) || 8;
  return { recent: (await all('bulk_registrations', prog.id)).map(mapBulk).sort(byTimeDesc('RegisteredAt')).slice(0, limit) };
}

async function memberBreakdown(prog) {
  const map = {}, order = prog.groups.slice();
  const add = g => { if (!map[g]) { map[g] = { name: g, male: 0, female: 0, total: 0 }; if (!order.includes(g)) order.push(g); } return map[g]; };
  order.forEach(add);
  (await all('bulk_registrations', prog.id)).forEach(r => { const g = add(r.grp); g.male += r.male; g.female += r.female; });
  if (prog.visitorsInMembers) {
    const g = add(prog.otherGroup || 'Others');
    (await all('visitor_registrations', prog.id)).forEach(r => { g.male += r.male; g.female += r.female; });
  }
  const groups = order.map(n => { map[n].total = map[n].male + map[n].female; return map[n]; });
  const male = groups.reduce((n, g) => n + g.male, 0), female = groups.reduce((n, g) => n + g.female, 0);
  return { groups, male, female, total: male + female };
}
async function getBulkStats(r, prog) {
  const m = await memberBreakdown(prog);
  return { totalMembers: m.total, totalMale: m.male, totalFemale: m.female,
    groups: m.groups.map(g => ({ group: g.name, male: g.male, female: g.female, count: g.total })) };
}

/* ---------------------------------------------------------------- visitors */
async function registerVisitor(req, prog) {
  const male = num(req.male), female = num(req.female);
  if (male + female <= 0) return { success: false, error: 'Enter at least one male or female visitor.' };
  return insertEntry('visitor_registrations', { entry_id: newId('VIS-'), program_id: prog.id, category: str(req.category) || 'Visitors', male, female,
    notes: str(req.notes), station: str(req.station), request_id: req.clientRequestId || null },
    'visitors_request_uq', prog, req, 'REGISTER_VISITOR', `M${male} F${female}`, male + female);
}
async function getRecentVisitors(req, prog) {
  const limit = num(req.limit) || 8;
  return { recent: (await all('visitor_registrations', prog.id)).map(mapVisitor).sort(byTimeDesc('RegisteredAt')).slice(0, limit) };
}
async function getVisitorStats(r, prog) {
  const v = (await all('visitor_registrations', prog.id)).map(mapVisitor).sort(byTimeDesc('RegisteredAt'));
  const totalMale = v.reduce((n, x) => n + x.Male, 0), totalFemale = v.reduce((n, x) => n + x.Female, 0);
  return { totalVisitors: totalMale + totalFemale, totalMale, totalFemale, visitors: v };
}

/* --------------------------------------------------- workers: bulk + individual */
async function registerBulkWorkers(req, prog) {
  if (!req.confirmedExcludesIndividuals) return { success: false, error: 'Confirm that this count excludes people registered individually.' };
  const male = num(req.male), female = num(req.female);
  if (male + female <= 0) return { success: false, error: 'Enter at least one male or female count.' };
  return insertEntry('worker_bulk', { entry_id: newId('WBK-'), program_id: prog.id, male, female, station: str(req.station),
    submitted_by: str(req.submittedBy), request_id: req.clientRequestId || null },
    'wbulk_request_uq', prog, req, 'REGISTER_WORKER_BULK', `M${male} F${female}`, male + female);
}
async function getRecentWorkerBulk(req, prog) {
  const limit = num(req.limit) || 8;
  return { recent: (await all('worker_bulk', prog.id)).map(mapWBulk).sort(byTimeDesc('RegisteredAt')).slice(0, limit) };
}
async function workerSummary(prog) {
  const bulk = await all('worker_bulk', prog.id);
  const { count, error } = await sb().from('registered_people').select('*', { count: 'exact', head: true }).eq('program_id', prog.id); check({ error });
  const bulkMale = bulk.reduce((n, r) => n + r.male, 0), bulkFemale = bulk.reduce((n, r) => n + r.female, 0);
  const bulkTotal = bulkMale + bulkFemale;
  return { bulkMale, bulkFemale, bulkTotal, individualTotal: count || 0, total: bulkTotal + (count || 0) };
}
async function getWorkerStats(r, prog) {
  const w = await workerSummary(prog), by = {};
  (await all('registered_people', prog.id)).forEach(p => { const s = p.station || 'Unspecified'; by[s] = (by[s] || 0) + 1; });
  return { totalRegisteredWorkers: w.total, workersMinisters: w,
    byStation: Object.keys(by).sort().map(station => ({ station, count: by[station] })) };
}

async function searchWorkers(req, prog) {
  const q = norm(req.q);
  if (q.length < 2) return { workers: [] };
  const [roster, people] = await Promise.all([all('worker_roster', prog.id, 'sort_order'), all('registered_people', prog.id)]);
  const done = new Set(people.map(p => p.roster_row_id));
  const tokens = q.split(' ');
  const hits = roster.filter(r => { const n = norm(r.full_name); return n && tokens.every(t => n.includes(t)); })
    .sort((a, b) => (norm(a.full_name).startsWith(q) ? 0 : 1) - (norm(b.full_name).startsWith(q) ? 0 : 1) || a.full_name.localeCompare(b.full_name))
    .slice(0, 20);
  return { workers: hits.map(r => ({ rowId: r.roster_id, fullName: r.full_name, station: r.station || '', phone: r.phone || '',
    otherDetails: r.details ? { Details: r.details } : {}, alreadyRegistered: done.has(r.roster_id) })) };
}

async function registerWorker(req, prog) {
  const group = str(req.group), phone = str(req.phone).replace(/\D/g, '');
  if (!prog.groups.includes(group)) return { success: false, error: `Choose a valid ${prog.labels.group.toLowerCase()}.` };
  if (phone.length < 10) return { success: false, error: 'Enter a valid phone number.' };
  const { data: row, error: e1 } = await sb().from('worker_roster').select('*').eq('program_id', prog.id).eq('roster_id', str(req.rowId)).maybeSingle(); check({ error: e1 });
  if (!row) return { success: false, error: 'That person is not on this programme’s roster.' };
  const details = { Details: row.details || '' }; if (row.station) details.RosterStation = row.station;
  const { error } = await sb().from('registered_people').insert({ registration_id: newId('REG-'), program_id: prog.id, roster_row_id: row.roster_id,
    full_name: row.full_name, station: group, phone, other_details: details, submitted_by: str(req.submittedBy), request_id: req.clientRequestId || null });
  if (isDup(error, 'registered_people_request_uq')) return { success: true, alreadyProcessed: true, fullName: row.full_name };
  if (isDup(error, 'registered_people_roster_uq')) return { success: false, duplicate: true, fullName: row.full_name, error: `${row.full_name} was already registered.` };
  check({ error });
  await log(prog, req.submittedBy, 'REGISTER_INDIVIDUAL', `${row.full_name} (${row.roster_id})`);
  return { success: true, fullName: row.full_name };
}

async function registerWalkIn(req, prog) {
  const name = str(req.name), group = str(req.group), phone = str(req.phone).replace(/\D/g, '');
  if (name.length < 2) return { success: false, error: 'Enter a full name.' };
  if (phone.length < 10) return { success: false, error: 'Enter a valid phone number.' };
  if (!prog.groups.includes(group)) return { success: false, error: `Choose a valid ${prog.labels.group.toLowerCase()}.` };
  const people = await all('registered_people', prog.id);
  if (people.some(p => norm(p.full_name) === norm(name) && String(p.phone) === phone))
    return { success: false, duplicate: true, fullName: name, error: `${name} was already registered.` };
  const wid = newId('WALKIN-');
  const { error } = await sb().from('registered_people').insert({ registration_id: newId('REG-'), program_id: prog.id, roster_row_id: wid,
    full_name: name, station: group, phone, other_details: { Details: 'Walk-in' }, submitted_by: str(req.submittedBy), request_id: req.clientRequestId || null });
  if (isDup(error, 'registered_people_request_uq')) return { success: true, alreadyProcessed: true, fullName: name };
  check({ error });
  await log(prog, req.submittedBy, 'REGISTER_WALKIN', `${name} (${wid})`);
  return { success: true, fullName: name };
}

/* ----------------------------------------------------------------- uploads */
async function uploadPhoto(req, prog) {
  let { data: school, error: e1 } = await sb().from('schools').select('*').eq('program_id', prog.id).eq('school_id', str(req.schoolId)).maybeSingle();
  check({ error: e1 });
  if (!school) {
    ({ data: school, error: e1 } = await sb().from('schools').select('*').eq('program_id', prog.id).eq('school_name', str(req.schoolName)).limit(1).maybeSingle());
    check({ error: e1 });
  }
  if (!school) return { success: false, error: `Register the ${prog.labels.school.toLowerCase()} before uploading its sheets.` };
  let data = String(req.base64Data || ''); const comma = data.indexOf(',');
  if (data.startsWith('data:') && comma > 0) data = data.slice(comma + 1);
  if (!data) return { success: false, error: 'No image data received.' };
  const safe = str(req.fileName || 'sheet.jpg').replace(/[^\w.\-]/g, '_').slice(-60);
  const folder = `${prog.id}/${school.school_id}`;
  const { error } = await sb().storage.from(BUCKET).upload(`${folder}/${Date.now()}-${safe}`, Buffer.from(data, 'base64'),
    { contentType: req.mimeType || 'image/jpeg', upsert: false });
  check({ error });
  const photo_count = school.photo_count + 1;
  const up = await sb().from('schools').update({ photo_count, photo_folder_url: `${BUCKET}/${folder}` }).eq('school_id', school.school_id); check(up);
  await log(prog, req.station, 'UPLOAD_PHOTO', `${school.school_name} #${photo_count}`);
  return { success: true, photoCount: photo_count };
}

/* ------------------------------------------------------------ live summary */
async function getKitchenSummary(req, prog) {
  const [st, m, w, v, schools] = await Promise.all([getStats(req, prog), memberBreakdown(prog), workerSummary(prog), getVisitorStats(req, prog), all('schools', prog.id)]);
  const extra = prog.visitorsInMembers ? { t: 0, m: 0, f: 0 } : { t: v.totalVisitors, m: v.totalMale, f: v.totalFemale };
  return {
    grandTotal: st.totalStudents + m.total + w.total + extra.t,
    studentTotal: st.totalStudents, memberTotal: m.total, groupTotal: m.total, visitorTotal: v.totalVisitors, workerTotal: w.total,
    totalMale: st.totalMale + m.male + w.bulkMale + extra.m, totalFemale: st.totalFemale + m.female + w.bulkFemale + extra.f,
    groups: m.groups, workers: w,
    schools: schools.sort((a, b) => a.school_name.localeCompare(b.school_name)).map(s => ({ name: s.school_name, total: s.total }))
  };
}

/* ------------------------------------------------------------------- admin */
import { timingSafeEqual } from 'node:crypto';
function pinOk(pin) {
  const want = process.env.ADMIN_PIN; if (!want) throw new Error('Admin is disabled: set ADMIN_PIN on the server.');
  const a = Buffer.from(String(pin || '')), b = Buffer.from(want);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('Wrong admin PIN.');
}
const PROG_COLS = ['id','name','tagline','status','groups','other_group','visitors_in_members','mod_schools','mod_members','mod_visitors',
  'mod_workers_bulk','mod_individuals','mod_uploads','member_label','worker_label','school_label','student_label','group_label','station_hint','accent'];
async function adminListPrograms(req) {
  pinOk(req.adminPin);
  const { data, error } = await sb().from('programs').select('*').order('id'); check({ error });
  return { success: true, programs: data };
}
async function adminSaveProgram(req) {
  pinOk(req.adminPin);
  const src = req.program || {}, row = {};
  PROG_COLS.forEach(c => { if (src[c] !== undefined) row[c] = typeof src[c] === 'boolean' ? src[c] : str(src[c]); });
  if (!/^[A-Za-z0-9_-]{3,60}$/.test(row.id || '')) return { success: false, error: 'Programme ID: 3–60 letters, numbers, - or _ (no spaces).' };
  if (!row.name) return { success: false, error: 'Enter a programme name.' };
  if (!['Active', 'Closed'].includes(row.status)) row.status = 'Active';
  if (!/^#[0-9a-fA-F]{6}$/.test(row.accent || '')) row.accent = '#4f46e5';
  const { error } = await sb().from('programs').upsert(row, { onConflict: 'id' }); check({ error });
  return { success: true, id: row.id };
}

/* ----------------------------------------------------------------- routing */
const READ = { getProgram: (r, p) => ({ program: p }), getStats, getSchools, getSchoolDirectory, getRecent, getBulkStats, getRecentBulk,
  getWorkerStats, getRecentWorkerBulk, getVisitorStats, getRecentVisitors, getKitchenSummary, searchWorkers };
const WRITE = { registerSchool, registerBulkMembers, registerBulkWorkersMinisters: registerBulkWorkers, registerVisitor, registerWorker, registerWalkIn, uploadPhoto };

export async function route(req) {
  const action = String(req.action || '');
  if (action === 'getPrograms') return getPrograms();
  if (action === 'adminListPrograms') return adminListPrograms(req);
  if (action === 'adminSaveProgram') return adminSaveProgram(req);
  const isWrite = !!WRITE[action], fn = isWrite ? WRITE[action] : READ[action];
  if (!fn) return { success: false, error: 'Unknown action: ' + action };
  const prog = await loadProgram(req.programId);
  if (!prog) return { success: false, error: 'Unknown programme: ' + (req.programId || '(none)') };
  if (isWrite && prog.status === 'Closed') return { success: false, error: 'This programme is closed for registration.' };
  return fn(req, prog);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    let input = req.method === 'POST' ? req.body : req.query;
    if (typeof input === 'string') input = JSON.parse(input || '{}');
    res.status(200).json(await route(input || {}));
  } catch (err) {
    res.status(200).json({ success: false, error: String((err && err.message) || err) });
  }
}
