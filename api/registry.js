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

/* ------------------------------------------------- people repository + check-in */
const CATEGORIES = ['Worker', 'Member', 'Visitor'];
const digits = v => String(v == null ? '' : v).replace(/\D/g, '');
const nameKey = v => norm(v).split(' ').filter(Boolean).sort().join(' ');
const mapPerson = r => ({ personId: r.person_id, fullName: r.full_name, phone: r.phone, gender: r.gender,
  ageGroup: r.age_group, homeGroup: r.home_group, location: r.location });

// Type-ahead: finds people by any part of the name (any order) or by phone digits. Marks who is already in for this programme.
async function searchPeople(req, prog) {
  const q = norm(req.q), compact = q.replace(/ /g, '');
  if (compact.length < 2) return { people: [] };
  let query = sb().from('people').select('*').limit(60);
  if (/^\d+$/.test(compact)) { if (compact.length < 4) return { people: [] }; query = query.like('phone', `%${compact}%`); }
  else q.split(' ').forEach(t => { query = query.like('name_key', `%${t}%`); });
  const { data, error } = await query; check({ error });
  const starts = r => (norm(r.full_name).startsWith(q) ? 0 : 1);
  const top = data.sort((a, b) => starts(a) - starts(b) || a.full_name.localeCompare(b.full_name)).slice(0, 15);
  const done = {};
  if (top.length) {
    const reg = await sb().from('registered_people').select('person_id,category').eq('program_id', prog.id).in('person_id', top.map(p => p.person_id));
    check(reg); reg.data.forEach(r => { done[r.person_id] = r.category; });
  }
  return { people: top.map(p => ({ ...mapPerson(p), alreadyRegistered: !!done[p.person_id], registeredAs: done[p.person_id] || '' })) };
}

// One registration path for workers, members and visitors.
async function registerPerson(req, prog) {
  const category = str(req.category);
  if (!CATEGORIES.includes(category)) return { success: false, error: 'Unknown registration type.' };
  const name = str(req.name).replace(/\s+/g, ' '), phone = digits(req.phone), gender = str(req.gender);
  const age = str(req.ageGroup), group = str(req.group), location = str(req.location);
  if (name.split(' ').length < 2) return { success: false, error: 'Enter the first name and surname.' };
  if (phone.length < 10) return { success: false, error: 'Enter a valid phone number.' };
  if (!['Male', 'Female'].includes(gender)) return { success: false, error: 'Choose Male or Female.' };
  if (category === 'Visitor') { if (location.length < 2) return { success: false, error: 'Enter the visitor’s location.' }; }
  else if (!prog.groups.includes(group)) return { success: false, error: `Choose a valid ${prog.labels.group.toLowerCase()}.` };

  // 1) find (or create) the person in the shared repository
  let person = null;
  if (req.personId) {
    const { data, error } = await sb().from('people').select('*').eq('person_id', str(req.personId)).maybeSingle(); check({ error });
    if (!data) return { success: false, error: 'That person is no longer in the list. Search again.' };
    person = data;
  } else {
    const { data, error } = await sb().from('people').select('*').eq('name_key', nameKey(name)); check({ error });
    person = data.find(p => !p.phone || p.phone === phone) || null;       // same name written in a different order = same person
  }
  const fresh = { phone, gender, age_group: age, updated_at: new Date().toISOString() };
  if (category === 'Visitor') fresh.location = location; else fresh.home_group = group;
  if (person) {
    const patch = {}; Object.entries(fresh).forEach(([k, v]) => { if (v) patch[k] = v; });
    const up = await sb().from('people').update(patch).eq('person_id', person.person_id); check(up);
  } else {
    person = { person_id: newId('P-'), full_name: name, name_key: nameKey(name), phone: '', gender: '', age_group: '', home_group: '', location: '',
      source: 'Registered at ' + prog.id };
    const ins = await sb().from('people').insert({ ...person, ...fresh }); check(ins);
  }

  // 2) register them for this programme
  const { error } = await sb().from('registered_people').insert({ registration_id: newId('REG-'), program_id: prog.id, roster_row_id: person.person_id,
    person_id: person.person_id, category, full_name: person.full_name, station: category === 'Visitor' ? '' : group, phone, gender, age_group: age,
    location: category === 'Visitor' ? location : '', other_details: {}, submitted_by: str(req.station || req.submittedBy), request_id: req.clientRequestId || null });
  if (error && error.code === '23505') {
    // Postgres may report either unique index first, so check the request id ourselves: a retry of the same submission is a success.
    if (req.clientRequestId) {
      const prior = await sb().from('registered_people').select('registration_id').eq('program_id', prog.id).eq('request_id', req.clientRequestId).maybeSingle(); check(prior);
      if (prior.data) return { success: true, alreadyProcessed: true, fullName: person.full_name };
    }
    return { success: false, duplicate: true, fullName: person.full_name, error: `${person.full_name} is already registered for this programme.` };
  }
  check({ error });
  await log(prog, req.station, 'REGISTER_' + category.toUpperCase(), `${person.full_name} (${person.person_id})`);
  return { success: true, fullName: person.full_name, personId: person.person_id };
}

// Full attendee list for the CSV export (no phone numbers).
async function getAttendees(r, prog) {
  const rows = (await all('registered_people', prog.id)).sort(byTimeDesc('registered_at'));
  return { attendees: rows.map(p => ({ name: p.full_name, category: p.category, group: p.station, location: p.location, gender: p.gender,
    ageGroup: p.age_group, desk: p.submitted_by, at: p.registered_at })) };
}

async function getRecentPeople(req, prog) {
  const limit = Math.min(num(req.limit) || 8, 50);
  let q = sb().from('registered_people').select('*').eq('program_id', prog.id).order('registered_at', { ascending: false }).limit(limit);
  if (CATEGORIES.includes(req.category)) q = q.eq('category', req.category);
  const { data, error } = await q; check({ error });
  return { recent: data.map(r => ({ name: r.full_name, category: r.category, group: r.station, location: r.location, gender: r.gender,
    station: r.submitted_by, at: r.registered_at })) };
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
const gTally = () => ({ male: 0, female: 0, unknown: 0, total: 0 });
function gAdd(g, gender) { if (gender === 'Male') g.male++; else if (gender === 'Female') g.female++; else g.unknown++; g.total++; }
const sortedCounts = o => Object.entries(o).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

async function buildSummary(prog) {
  const [ppl, schools, dir] = await Promise.all([all('registered_people', prog.id), all('schools', prog.id), all('school_directory', prog.id)]);
  const rep = await sb().from('people').select('*', { count: 'exact', head: true }); check(rep);

  const cat = { Worker: gTally(), Member: gTally(), Visitor: gTally() }, everyone = gTally();
  const blank = name => ({ name, Worker: 0, Member: 0, ...gTally() });
  const groupMap = {}; prog.groups.forEach(g => { groupMap[g] = blank(g); });
  const loc = {}, age = {}, desk = {}, hours = {};
  ppl.forEach(p => {
    const c = CATEGORIES.includes(p.category) ? p.category : 'Worker';
    gAdd(cat[c], p.gender); gAdd(everyone, p.gender);
    if (c === 'Visitor') { const l = str(p.location) || 'Not given'; loc[l] = (loc[l] || 0) + 1; }
    else { const g = str(p.station) || 'Others'; const row = groupMap[g] || (groupMap[g] = blank(g)); row[c]++; gAdd(row, p.gender); }
    if (str(p.age_group)) age[p.age_group] = (age[p.age_group] || 0) + 1;
    const d = str(p.submitted_by) || 'Unspecified'; desk[d] = (desk[d] || 0) + 1;
    const h = (new Date(p.registered_at).getUTCHours() + 1) % 24; hours[h] = (hours[h] || 0) + 1;     // Nigeria = UTC+1, no daylight saving
  });
  const hrs = Object.keys(hours).map(Number), timeline = [];
  if (hrs.length) for (let h = Math.min(...hrs); h <= Math.max(...hrs); h++) timeline.push({ hour: h, count: hours[h] || 0 });

  const male = schools.reduce((n, s) => n + s.male, 0), female = schools.reduce((n, s) => n + s.female, 0);
  const arrived = new Set(schools.map(s => s.normalized_name || norm(s.school_name)));
  const pending = dir.filter(d => !arrived.has(d.normalized_name));
  return {
    program: { id: prog.id, name: prog.name },
    grandTotal: male + female + everyone.total,
    students: { male, female, total: male + female, schools: schools.length },
    categories: cat, people: everyone,
    groups: Object.values(groupMap),
    visitorsByLocation: sortedCounts(loc), ageGroups: sortedCounts(age), desks: sortedCounts(desk), timeline,
    recent: ppl.sort(byTimeDesc('registered_at')).slice(0, 12).map(p => ({ name: p.full_name, category: p.category,
      detail: p.category === 'Visitor' ? p.location : p.station, at: p.registered_at })),
    schools: schools.map(s => ({ name: s.school_name, location: s.location, coordinator: s.coordinator_name, phone: s.coordinator_phone,
      male: s.male, female: s.female, total: s.total, station: s.station, photos: s.photo_count, at: s.created_at })).sort((a, b) => b.total - a.total),
    directory: { listed: dir.length, arrived: dir.length - pending.length, expectedStudents: dir.reduce((n, d) => n + d.expected_count, 0),
      pending: pending.map(d => ({ name: d.school_name, expected: d.expected_count })).sort((a, b) => a.name.localeCompare(b.name)) },
    repository: rep.count || 0, updatedAt: new Date().toISOString()
  };
}
const getDashboard = (r, prog) => buildSummary(prog);
async function getKitchenSummary(r, prog) {
  const d = await buildSummary(prog);
  return { grandTotal: d.grandTotal, studentTotal: d.students.total, memberTotal: d.categories.Member.total, workerTotal: d.categories.Worker.total,
    visitorTotal: d.categories.Visitor.total, groups: d.groups.map(g => ({ name: g.name, total: g.total })),
    schools: d.schools.map(s => ({ name: s.name, total: s.total })).sort((a, b) => a.name.localeCompare(b.name)), updatedAt: d.updatedAt };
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
const READ = { getProgram: (r, p) => ({ program: p }), getStats, getSchools, getSchoolDirectory, getRecent, searchPeople, getRecentPeople, getAttendees,
  getDashboard, getKitchenSummary };
const WRITE = { registerSchool, registerPerson, uploadPhoto };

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
