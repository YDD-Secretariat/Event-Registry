// Pure cleaning/merging logic for the people repository (no database or Excel here, so it can be tested alone).
import { createHash } from 'node:crypto';

export const str = v => String(v == null ? '' : v).trim();
export const norm = s => str(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
export const nameKey = s => norm(s).split(' ').filter(Boolean).sort().join(' ');

export function titleName(raw) {
  const s = str(raw).replace(/\s+/g, ' ').replace(/^[^\p{L}]+|[^\p{L}.'’)]+$/gu, '');
  return s.split(' ').map(w => {
    const letters = w.replace(/[^\p{L}]/gu, '');
    const flat = letters && (letters === letters.toUpperCase() || letters === letters.toLowerCase());
    const base = flat ? w.toLowerCase() : w;                       // leave McDonald-style mixed case alone
    return base.replace(/(^|[\-'’])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }).join(' ');
}

export function cleanPhone(v) {
  let d = str(v).replace(/\D/g, '');
  if (!d) return { phone: '', issue: '' };
  if (d.startsWith('234') && d.length === 13) d = '0' + d.slice(3);
  if (d.length === 10 && /^[789]/.test(d)) d = '0' + d;           // Excel drops the leading zero
  return /^0\d{10}$/.test(d) ? { phone: d, issue: '' } : { phone: '', issue: `phone not valid: "${str(v)}"` };
}

export function canonGroup(raw) {
  const t = str(raw), m = /group\s*(\d+)/i.exec(t);
  if (m) return { value: 'Group ' + m[1], matched: true };
  if (/afss|student/i.test(t)) return { value: 'AFSS Student', matched: true };
  if (!t) return { value: '', matched: true };
  return { value: 'Others', matched: false };
}

export function cleanAge(raw) {
  const t = str(raw), m = /(\d+)\s*[-–]\s*(\d+)/.exec(t);
  if (/71\s*\+|^age\s*71/i.test(t)) return '71+';
  if (!m) return '';
  const lo = +m[1], hi = +m[2];
  if (hi <= 25) return '16-25'; if (lo >= 25 && hi <= 35) return '26-35'; if (lo >= 35 && hi <= 50) return '36-50'; if (lo >= 51 && hi <= 70) return '51-70';
  return '';
}

const idFor = (key, phone) => 'P-' + createHash('sha1').update(key + '|' + (phone || '')).digest('hex').slice(0, 8).toUpperCase();

// roster: [{programId,rosterId,name,station,phone,details}]
// registered: [{programId,regId,rosterRowId,name,station,phone,details,registeredAt}]
// programGroups: { PROGRAM_ID: ['Group 1', …] }
export function buildPeople(roster, registered, programGroups = {}) {
  const issues = [], odd = {}, buckets = new Map();
  // The old system once gave several walk-ins the same RegistrationID. Keep the first, give the rest fresh IDs so none are lost.
  const usedIds = new Set();
  registered = registered.map(r => {
    if (!usedIds.has(r.regId)) { usedIds.add(r.regId); return r; }
    const fresh = 'REG-' + createHash('sha1').update([r.regId, r.name, r.registeredAt].join('|')).digest('hex').slice(0, 8).toUpperCase();
    issues.push({ type: 'duplicate registration ID re-numbered', detail: `${str(r.name)}: ${r.regId} → ${fresh}` });
    usedIds.add(fresh); return { ...r, regId: fresh };
  });
  const cands = [
    ...roster.map(r => ({ ...r, src: 'roster' })),
    ...registered.map(r => ({ ...r, src: 'registered' }))
  ];

  for (const c of cands) {
    const name = titleName(c.name), key = nameKey(name);
    if (!key) { issues.push({ type: 'skipped', detail: `empty name (${c.src} ${c.rosterId || c.regId})` }); continue; }
    const ph = cleanPhone(c.phone); if (ph.issue) issues.push({ type: 'phone', detail: `${name}: ${ph.issue}` });
    const g = canonGroup(c.station); if (!g.matched) odd[str(c.station)] = (odd[str(c.station)] || 0) + 1;
    const isWalk = /walk-?in/i.test(str(c.details));
    const age = cleanAge(c.details);
    if (name.split(' ').length < 2) issues.push({ type: 'one-word name', detail: `${name} (${c.src})` });

    const list = buckets.get(key) || [];
    let p = list.find(x => !x.phone || !ph.phone || x.phone === ph.phone);
    if (p) {
      p.merged.push(`${c.src}: ${str(c.name)}`);
      if (name.split(' ').length > p.name.split(' ').length) p.name = name;
      p.phone = p.phone || ph.phone; p.age = p.age || age;
      if (g.value && (c.src === 'registered' || !p.group)) p.group = g.value;
      p.walkIn = p.walkIn || isWalk; p.place = p.place || (g.matched ? '' : titleName(c.station));
    } else {
      p = { key, name, phone: ph.phone, age, group: g.value, place: g.matched ? '' : titleName(c.station), walkIn: isWalk, merged: [`${c.src}: ${str(c.name)}`], id: '' };
      list.push(p);
    }
    c.person = p; c.groupRaw = str(c.station); buckets.set(key, list);
  }

  const people = [];
  for (const list of buckets.values()) {
    if (list.length > 1) issues.push({ type: 'same name, different phone', detail: list.map(p => `${p.name} (${p.phone || 'no phone'})`).join(' / ') });
    list.forEach(p => { p.id = idFor(p.key, p.phone);
      if (p.merged.length > 1) issues.push({ type: 'merged', detail: `${p.name} ← ${p.merged.join(' | ')}` });
      people.push(p); });
  }
  Object.entries(odd).forEach(([v, n]) => issues.push({ type: 'group mapped to Others', detail: `"${v || '(blank)'}" × ${n}` }));

  // one registration per person per programme: keep the earliest, flag the rest
  const seen = new Map(), links = [];
  cands.filter(c => c.src === 'registered' && c.person).forEach(r => {
    const p = r.person, k = r.programId + '|' + p.id;
    if (seen.has(k)) { issues.push({ type: 'registered twice', detail: `${p.name} in ${r.programId} (${seen.get(k)} and ${r.regId}) — second left unlinked` }); return; }
    seen.set(k, r.regId);
    const allowed = programGroups[r.programId] || [], own = canonGroup(r.station).value;
    links.push({ regId: r.regId, programId: r.programId, rosterRowId: p.id, personId: p.id, name: p.name, phone: p.phone, age: p.age,
      station: allowed.includes(own) ? own : (allowed.includes(p.group) ? p.group : 'Others') });
  });
  return { people, links, issues };
}
