// /api/teacher-app.js — Teacher Communication App (Oct 2026)
//
// Teachers do NOT get the school's TeachBot login (schools keep that private).
// Instead the principal gives each teacher a personal link + a 4-digit PIN.
// The link opens only the teacher's own day (today's plan, homework check,
// submit my day) — never books, lessons or any other TeachBot screen.
//
// The teacher's login made here is signed with its OWN key (different from the
// school/teacher login), so no other TeachBot server file will accept it.
//
// POST { action, ... }
//
// Principal (School Admin login, x-dss-session):
//   list                                       → { teachers:[ {id,name,phone,link_code,has_pin,access,classes,active,locked,last_login_at} ] }
//   save     { id?, name, phone, access[], classes[{class_name,subject}], active?, erp_name? }  → { teacher }
//            erp_name = this teacher's name as written in the school timetable (for My timetable, Oct 2026)
//   set_pin  { id, pin? }                      → { pin }   pin left empty = a random one is made; shown ONCE
//   new_link { id }                            → { link_code }   old link stops working, phones are logged out
//   remove   { id }
//   get_settings / save_settings { deadline:'HH:MM' }   the school's Submit-my-day deadline (Step 3)
//                  save_settings { tomorrow_at:'HH:MM' } when teachers see tomorrow's portion (Oct 2026, default 2:30 PM)
//   live     { date? }                         Academic Control: stats, needs-attention list, every class+subject
//                                              (today's lessons, Done/Not done, homework, portion, behind) and each
//                                              teacher's day (submitted / late / missing, what she marked)
//                                              Step 4: also parent_update — the day's class work and homework
//                                              (waiting / approved). A teacher's submitted Done lessons become
//                                              class work 'waiting' in the Homework Planner (table homework_plan).
//
// Teacher (no login yet):
//   link_info { code }                         → { name, school_name }   for the PIN screen
//   login     { code, pin }                    → { token, teacher }      stays logged in 30 days
// Teacher (logged in, x-teacher-app header):
//   me                                         → { teacher }
//   my_day                                     → today's lessons from the Term Planner (+ up to 3 left from
//                                                earlier per subject), today's homework, the last school day's
//                                                homework to check, roll numbers, deadline, today's saved report
//   my_timetable                               → the teacher's own week from the timetable SENT to staff
//                                                (ERP: Send to staff) — { days, periods, week:{Mon:[…]}, sent_at }
//                                                needs the 'timetable' tick and erp_name (step7-staff-timetable.sql)
//   save_day { items, hw_checks, watch, submit? }  saves what she marked; Done/Not done ticks the Term Planner;
//            Nov 2026: send_defaulters:true (Save homework check) also sends the children who didn't do it,
//            with hw_checks[].reasons {roll:'not_done'|'half'|'notebook'}, to ERP's Homework Defaulters
//            (ERP schools only, through ERP's /api/defaulters with TEACHBOT_LINK_KEY). The office checks and sends.
//                                                submit:true stamps the time once (late if after the deadline)
// Tables (Step 2): teacher_day_reports, teacher_app_settings (step2-teacher-day.sql).
//
// WORK TO STAFF (Oct 2026, step9-staff-work.sql, table staff_work):
//   Teacher:   my_work                       → { pending:[…], done:[…last 60 days] }
//              work_done { id, note? }       → marks Done; the completed date/time is stamped HERE (server),
//                                              never sent by the phone. A teacher cannot undo Done.
//   Principal: work_teachers                 → active teachers to choose from
//              work_send { title, details?, due_date?, all?, teacher_ids[] }  issued date stamped here
//              work_list                     → instructions of the last 120 days + everything still pending
//              work_reopen { id, note? }     → sends one teacher's Done work back to Pending (principal only)
//              work_delete { batch_id }      → removes an instruction sent by mistake (all its teachers)
//
// Wrong PIN 5 times → locked for 15 minutes.
// Table: teacher_app (step1-teacher-app.sql). RLS on, no policies — only this file uses it.

const https = require('https');
const crypto = require('crypto');

module.exports.config = { api: { bodyParser: { sizeLimit: '1mb' } } };

const SB_HOST = 'pzxosqukijwpjdlfdfst.supabase.co';
const CLASSES = ['Pre KG', 'LKG', 'UKG', 'Class 1', 'Class 2', 'Class 3', 'Class 4', 'Class 5',
                 'Class 6', 'Class 7', 'Class 8', 'Class 9', 'Class 10', 'Class 11', 'Class 12'];
// Sections (Oct 2026): "LKG B" etc. are real classes too (see api/homework.js).
const okCls = function (c) {
  c = String(c || '');
  if (CLASSES.indexOf(c) !== -1) return true;
  const m = c.match(/^(.+) ([B-F])$/);
  return !!(m && CLASSES.indexOf(m[1]) !== -1);
};
const ACCESS_KEYS = ['today', 'tomorrow', 'hw_check', 'submit_day', 'notices', 'timetable', 'notebook_check'];   // notebook_check: office staff (Nov 2026)
// Nov 2026: homework defaulters go to ERP (same shared key as the homework link)
const HW_REASONS = ['not_done', 'half', 'notebook'];
// Nov 2026: ERP schools — the teacher app takes each class's children straight from ERP.
// Each child gets a short key (roll number, else first name) used in the homework check.
async function erpSchoolOf(school) {
  const er = await db('GET', '/rest/v1/schools?id=eq.' + enc(school.id) + '&select=has_erp,erp_school_id&limit=1');
  const es = ok(er) && er.data.length ? er.data[0] : null;
  return es && es.has_erp === true && es.erp_school_id ? String(es.erp_school_id) : '';
}
async function erpClassKids(erpId, cls) {
  const r = await postErpDefaulters({ action: 'class_list', school_id: erpId, class_name: cls });
  if (!(r.status === 200 && r.data && r.data.ok && Array.isArray(r.data.rows))) return null;
  const used = {};
  return r.data.rows.map(function (s) {
    let k = clip(s.roll, 10) || clip(String(s.name || '').split(/\s+/)[0], 10) || 'child';
    const base = k; let n = 2;
    while (used[k.toLowerCase()]) { k = clip(base, 8) + n; n++; }
    used[k.toLowerCase()] = 1;
    return { roll: k, name: s.name || '', id: s.id };
  });
}
function postErpDefaulters(row) {
  return new Promise(function (resolve) {
    const key = process.env.TEACHBOT_LINK_KEY || '';
    if (!key) return resolve({ status: 0, data: { error: 'TEACHBOT_LINK_KEY is not set in TeachBot\'s Vercel settings.' } });
    const data = JSON.stringify(row);
    const r = https.request({
      hostname: 'erp.digismartschool.com', path: '/api/defaulters', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-teachbot-key': key }
    }, function (res) {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { d += c; });
      res.on('end', function () {
        let j = null; try { j = d ? JSON.parse(d) : null; } catch (e) { j = { error: d.slice(0, 200) }; }
        resolve({ status: res.statusCode, data: j || {} });
      });
    });
    r.on('error', function (e) { resolve({ status: 0, data: { error: e.message } }); });
    r.setTimeout(20000, function () { r.destroy(new Error('ERP did not answer in 20 seconds')); });
    r.write(data); r.end();
  });
}
const timetableApi = require('./timetable.js');
const MAX_FAILS = 5;
const LOCK_MIN = 15;
const APP_DAYS = 30;

// Oct 2026: a slow database answer used to make Academic Control wait up to 5 minutes.
// Now each try gives up after 15 seconds, and a read (GET) is tried once more.
async function db(method, path, body) {
  let r = await db1(method, path, body);
  if (r.status === 0 && method === 'GET') r = await db1(method, path, body);
  return r;
}
function db1(method, path, body) {
  return new Promise(function (resolve) {
    const key = process.env.SUPABASE_SECRET_KEY || '';
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: SB_HOST, path: path, method: method,
      headers: { 'Content-Type': 'application/json', apikey: key, Authorization: 'Bearer ' + key, Prefer: 'return=representation' }
    };
    if (data) opts.headers['Content-Length'] = Buffer.byteLength(data);
    const r = https.request(opts, function (res) {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { d += c; });
      res.on('end', function () {
        try { resolve({ status: res.statusCode, data: d ? JSON.parse(d) : [] }); }
        catch (e) { resolve({ status: res.statusCode, data: d }); }
      });
    });
    r.on('error', function (e) { resolve({ status: 0, data: { message: e.message } }); });
    r.setTimeout(15000, function () { r.destroy(new Error('the database took too long to answer')); });
    if (data) r.write(data);
    r.end();
  });
}
const ok = function (r) { return r && r.status >= 200 && r.status < 300; };
const why = function (r) {
  if (!r) return 'no reply';
  const d = r.data;
  return 'status ' + r.status + ': ' + (typeof d === 'string' ? d : (d && (d.message || d.error)) || JSON.stringify(d));
};
const enc = encodeURIComponent;
const clip = function (s, n) { return String(s == null ? '' : s).trim().substring(0, n); };
const isDate = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); };
// India time
const istNowIso = function () { return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString(); };
const istToday = function () { return istNowIso().slice(0, 10); };
const istTime = function () { return istNowIso().slice(11, 16); };          // "15:05"
const istWeekday = function () { return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(istToday() + 'T00:00:00Z').getUTCDay()]; };
// "15:30" -> "3:30 PM" for messages people read (Oct 2026)
const t12 = function (s) { const p = String(s || '').split(':'), H = parseInt(p[0], 10); if (isNaN(H)) return String(s || ''); return ((H % 12) || 12) + ':' + (p[1] || '00') + ' ' + (H < 12 ? 'AM' : 'PM'); };
const addDays = function (d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
// The school's "Submit my day" deadline (principal's choice, default 3:30 PM)
// When teachers see TOMORROW's portion (principal's choice, default 2:30 PM) — Oct 2026.
// Read on its own so the deadline keeps working even before step8-tomorrow-portion.sql is run.
async function readTomorrowAt(school) {
  const r = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=tomorrow_at&limit=1');
  const d = ok(r) && r.data.length ? String(r.data[0].tomorrow_at || '') : '';
  return /^\d{2}:\d{2}$/.test(d) ? d : '14:30';
}
// Oct 2026: the time by which teachers must check the last school day's homework ('' = not set).
// Read on its own so nothing breaks before step9-homework-check-time.sql is run.
async function readHwCheckBy(school) {
  const r = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=hw_check_by&limit=1');
  const d = ok(r) && r.data.length ? String(r.data[0].hw_check_by || '') : '';
  return /^\d{2}:\d{2}$/.test(d) ? d : '';
}
async function readDeadline(school) {
  const r = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=deadline&limit=1');
  const d = ok(r) && r.data.length ? String(r.data[0].deadline || '') : '';
  return /^\d{2}:\d{2}$/.test(d) ? d : '15:30';
}

// ── School/teacher login (same check as auth.js / term-plan.js) ──
function verify(raw, secret) {
  if (!raw || !secret) return null;
  try {
    const parts = String(raw).split('.');
    if (parts.length !== 2) return null;
    const payload = Buffer.from(parts[0], 'base64').toString();
    const expect = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    const got = Buffer.from(parts[1], 'utf8'), want = Buffer.from(expect, 'utf8');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    const data = JSON.parse(payload);
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch (e) { return null; }
}
function sign(data, secret) {
  const payload = JSON.stringify(data);
  return Buffer.from(payload).toString('base64') + '.' + crypto.createHmac('sha256', secret).update(payload).digest('hex');
}
// The teacher-app key is different from the school login key on purpose:
// a teacher-app login can never be used on any other TeachBot server file.
function appSecret() {
  const s = process.env.SUPABASE_SECRET_KEY || '';
  return s ? crypto.createHash('sha256').update('teacher-app:' + s).digest('hex') : '';
}

async function findSchool(label) {
  const s = String(label || '').trim();
  if (!s) return null;
  let r = await db('GET', '/rest/v1/schools?school_code=eq.' + enc(s) + '&select=id,name,school_code,subscription_status,subscription_end&limit=1');
  if ((!ok(r) || !r.data.length) && /^[0-9a-fA-F-]{36}$/.test(s)) {
    r = await db('GET', '/rest/v1/schools?id=eq.' + enc(s) + '&select=id,name,school_code,subscription_status,subscription_end&limit=1');
  }
  return ok(r) && r.data.length ? r.data[0] : null;
}
function schoolClosed(s) {
  if (!s) return 'School not found.';
  if (s.subscription_status === 'suspended' || s.subscription_status === 'expired') return 'Your school\'s DigiSmart subscription has ended. Please tell your principal.';
  if (s.subscription_end) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const end = new Date(s.subscription_end); end.setHours(0, 0, 0, 0);
    if (end < today) return 'Your school\'s DigiSmart subscription has ended. Please tell your principal.';
  }
  return '';
}

function newLinkCode() {
  // 10 letters/digits, no look-alikes (0/O, 1/l/I)
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += abc[b[i] % abc.length];
  return s;
}
function hashPin(pin, salt) {
  return crypto.createHmac('sha256', appSecret()).update(salt + ':' + pin).digest('hex');
}
function sameHash(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8'), y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function cleanAccess(v) {
  const list = Array.isArray(v) ? ACCESS_KEYS.filter(function (k) { return v.indexOf(k) !== -1; }) : [];
  return list;
}
function cleanClasses(v) {
  if (!Array.isArray(v)) return [];
  const seen = {};
  return v.slice(0, 60).map(function (c) {
    return { class_name: clip(c && c.class_name, 20), subject: clip(c && c.subject, 40) };
  }).filter(function (c) {
    if (!okCls(c.class_name) || !c.subject) return false;
    const k = c.class_name + '|' + c.subject.toLowerCase();
    if (seen[k]) return false;
    seen[k] = 1; return true;
  });
}
function forPrincipal(t) {
  return {
    id: t.id, name: t.name, phone: t.phone || '', link_code: t.link_code,
    has_pin: !!t.pin_hash, access: t.access || [], classes: t.classes || [], active: t.active !== false,
    locked: !!(t.locked_until && new Date(t.locked_until) > new Date()),
    last_login_at: t.last_login_at || null, erp_name: t.erp_name || ''
  };
}
function forTeacher(t, school) {
  return { id: t.id, name: t.name, access: t.access || [], classes: t.classes || [],
           school_name: (school && school.name) || '' };
}
async function teacherOfSchool(id, school) {
  if (!id) return null;
  const r = await db('GET', '/rest/v1/teacher_app?id=eq.' + enc(id) + '&school_id=eq.' + enc(school.id) + '&select=*&limit=1');
  return ok(r) && r.data.length ? r.data[0] : null;
}
async function byCode(code) {
  const c = clip(code, 20);
  if (!/^[a-z0-9]{6,20}$/.test(c)) return null;
  const r = await db('GET', '/rest/v1/teacher_app?link_code=eq.' + enc(c) + '&select=*&limit=1');
  return ok(r) && r.data.length ? r.data[0] : null;
}

// Same wording the Homework Planner uses when it fills class work from the Term Planner.
function cwLine(x) {
  return [x.chapter, x.pages ? 'pp ' + x.pages : ''].filter(Boolean).join(', ') +
         (x.teach ? ' — ' + x.teach : '') + (x.class_act ? ' Class activity: ' + x.class_act : '');
}
// Lessons marked Done → one class-work entry per class + subject for the day (waiting for the principal).
// Entries this report made earlier are updated, or removed if no lesson of that subject is Done any more —
// but only while they are still waiting (never after the principal approved or they were sent).
// If the class already has class work for that subject and day (typed in the planner), nothing is added.
async function syncClassWork(school, t, day, items, report) {
  try {
    const mine = (report && report.cw_ids && typeof report.cw_ids === 'object') ? Object.assign({}, report.cw_ids) : {};
    // full term-plan rows for the Done lessons (items keep only chapter and teach)
    const planIds = items.filter(function (x) { return x.status === 'done'; }).map(function (x) { return x.plan_id; })
                         .filter(function (v, i, a) { return a.indexOf(v) === i; });
    const rowsOf = {};
    if (planIds.length) {
      const pr = await db('GET', '/rest/v1/term_plans?id=in.(' + planIds.map(enc).join(',') + ')&school_id=eq.' + enc(school.id) + '&select=id,rows');
      if (ok(pr)) pr.data.forEach(function (p) { rowsOf[p.id] = Array.isArray(p.rows) ? p.rows : []; });
    }
    const groups = {};
    items.forEach(function (x) {
      if (x.status !== 'done') return;
      const k = x.class_name + '|' + x.subject;
      const row = (rowsOf[x.plan_id] || [])[x.index] || {};
      const line = cwLine({ chapter: row.chapter || x.chapter, pages: row.pages || '', teach: row.teach || x.teach, class_act: row.class_act || '' });
      if (!line) return;
      groups[k] = groups[k] || { class_name: x.class_name, subject: x.subject, lines: [] };
      if (groups[k].lines.indexOf(line) === -1) groups[k].lines.push(line);
    });
    const er = await db('GET', '/rest/v1/homework_plan?school_id=eq.' + enc(school.id) + '&entry_type=eq.classwork&hw_date=eq.' + day +
                        '&select=id,class_name,subject,status,sent_at');
    if (!ok(er)) return { made: 0, error: 'Could not read class work: ' + why(er) };
    const existing = er.data;
    let made = 0;
    for (const k of Object.keys(groups)) {
      const g = groups[k], text = g.lines.join('\n').substring(0, 1000);
      const ownId = mine[k];
      const own = ownId ? existing.find(function (e) { return e.id === ownId; }) : null;
      if (own) {
        if (own.status === 'waiting' && !own.sent_at) {
          await db('PATCH', '/rest/v1/homework_plan?id=eq.' + enc(own.id) + '&school_id=eq.' + enc(school.id),
                   { homework: text, updated_at: new Date().toISOString() });
        }
        continue;
      }
      const other = existing.find(function (e) { return e.class_name === g.class_name && String(e.subject).toLowerCase() === String(g.subject).toLowerCase() && e.status !== 'returned'; });
      if (other) continue;                       // the class already has class work for this subject today
      const ins = await db('POST', '/rest/v1/homework_plan', {
        school_id: school.id, class_name: g.class_name, subject: g.subject, kind: 'Class work', homework: text,
        hw_date: day, status: 'waiting', entry_type: 'classwork', made_by: 'teacher', teacher_name: clip(t.name, 60),
        updated_at: new Date().toISOString()
      });
      if (!ok(ins)) return { made: made, error: 'Could not add class work: ' + why(ins) };
      mine[k] = ins.data[0].id; made++;
    }
    // subjects no longer Done: remove the entry this report made, if it is still only waiting
    for (const k of Object.keys(mine)) {
      if (groups[k]) continue;
      const own = existing.find(function (e) { return e.id === mine[k]; });
      if (own && own.status === 'waiting' && !own.sent_at) {
        await db('DELETE', '/rest/v1/homework_plan?id=eq.' + enc(own.id) + '&school_id=eq.' + enc(school.id));
      }
      if (!own || (own.status === 'waiting' && !own.sent_at)) delete mine[k];
    }
    const sv = await db('PATCH', '/rest/v1/teacher_day_reports?id=eq.' + enc(report.id), { cw_ids: mine });
    if (!ok(sv)) return { made: made, error: 'Class work was added, but could not be remembered (has step4-class-work.sql been run?): ' + why(sv) };
    return { made: made };
  } catch (e) { return { made: 0, error: 'Class work: ' + e.message }; }
}

// A teacher-app login is valid only while the link and PIN it was made with are unchanged.
async function readTeacher(raw) {
  const tok = verify(raw, appSecret());
  if (!tok || tok.role !== 'teacher_app' || !tok.tid) return { error: 'Please enter your PIN again.' };
  const r = await db('GET', '/rest/v1/teacher_app?id=eq.' + enc(tok.tid) + '&select=*&limit=1');
  if (!ok(r)) return { error: 'Could not check your login: ' + why(r) };
  const t = r.data[0];
  if (!t || t.active === false) return { error: 'Your teacher app was switched off. Please ask your principal.' };
  if (t.link_code !== tok.lc || String(t.pin_set_at || '') !== String(tok.ps || '')) return { error: 'Your link or PIN was changed. Please enter your new PIN.' };
  const school = await findSchool(t.school_id);
  const closed = schoolClosed(school);
  if (closed) return { error: closed };
  return { teacher: t, school: school };
}

// ── NOTEBOOK CHECK (Nov 2026, step10-notebook-check.sql, table notebook_checks) ──
// The principal (School Admin login) or an office staff member (Teacher App with the
// 'notebook_check' tick) picks a class + subject. The server picks N children at random
// (N = the school's choice, default 5), skipping children whose notebook for that subject
// was checked in the last 3 weeks. Each notebook: corrected / partly / not corrected / not brought.
// The subject teacher is found HERE from My Teachers (never sent by the phone).
//   nb_classes                          → classes with their subjects, teacher and how many checked this week
//   nb_pick  { class_name, subject }    → the class's children + the random pick
//   nb_save  { class_name, subject, rows:[{roll,name,result,note}] }
// Principal only: nb_report { month:'YYYY-MM' }, nb_delete { id }, nb_settings { per_week }
// Teacher (own score only): my_nb
const NB_RESULTS = ['corrected', 'partly', 'not_corrected', 'not_brought'];
const NB_NEED = ' (Has step10-notebook-check.sql been run in Supabase?)';
// Monday of the India-time week
function nbWeekStart(d) { const x = new Date(d + 'T00:00:00Z'); return addDays(d, -((x.getUTCDay() + 6) % 7)); }
function nbMonth(m) { return /^\d{4}-\d{2}$/.test(String(m || '')) ? m : istToday().slice(0, 7); }
function nbPrevMonth(m) { const y = +m.slice(0, 4), mo = +m.slice(5, 7); return mo === 1 ? (y - 1) + '-12' : y + '-' + String(mo - 1).padStart(2, '0'); }
function nbNextMonth(m) { const y = +m.slice(0, 4), mo = +m.slice(5, 7); return mo === 12 ? (y + 1) + '-01' : y + '-' + String(mo + 1).padStart(2, '0'); }
// Score: corrected = 1, partly = half, not corrected = 0; "not brought" is left out (not the teacher's fault)
function nbScore(rows) {
  const c = { corrected: 0, partly: 0, not_corrected: 0, not_brought: 0 };
  rows.forEach(function (r) { if (c[r.result] != null) c[r.result]++; });
  const seen = c.corrected + c.partly + c.not_corrected;
  return Object.assign(c, { seen: seen, pct: seen ? Math.round(100 * (c.corrected + c.partly / 2) / seen) : null });
}
async function readPerWeek(school) {
  const r = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=nb_per_week&limit=1');
  const n = ok(r) && r.data.length ? parseInt(r.data[0].nb_per_week, 10) : NaN;
  return n >= 1 && n <= 20 ? n : 5;
}
// Office staff: only the Notebook check tick, no classes of their own — not counted as a teacher
function isOfficeOnly(t) {
  const a = t.access || [];
  return a.indexOf('notebook_check') !== -1 && !['today', 'tomorrow', 'hw_check', 'submit_day'].some(function (k) { return a.indexOf(k) !== -1; });
}
// Who is asking: the principal, or office staff through the Teacher App
async function nbActor(req, body) {
  if (req.headers['x-teacher-app']) {
    const me = await readTeacher(req.headers['x-teacher-app']);
    if (me.error) return { status: 401, error: me.error };
    if ((me.teacher.access || []).indexOf('notebook_check') === -1) return { error: 'Your principal has not given you Notebook check.' };
    return { school: me.school, by: me.teacher.name, by_id: String(me.teacher.id), principal: false };
  }
  const w = verify(req.headers['x-dss-session'], process.env.SUPABASE_SECRET_KEY || '');
  if (!w || (w.role !== 'school_admin' && w.role !== 'super_admin')) return { status: 401, error: 'Please log in again.' };
  const school = await findSchool(w.role === 'super_admin' ? body.school_id : w.sid);
  if (!school) return { error: 'School not found for this login.' };
  return { school: school, by: 'Principal', by_id: null, principal: true };
}
// Every class + subject that a teacher in My Teachers takes, with that teacher
async function nbSubjects(school) {
  const r = await db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name,classes');
  if (!ok(r)) return { error: 'Could not load teachers: ' + why(r) };
  const map = {};
  r.data.forEach(function (t) {
    (Array.isArray(t.classes) ? t.classes : []).forEach(function (c) {
      if (!c || !okCls(c.class_name) || !c.subject) return;
      const k = c.class_name + '|' + String(c.subject).toLowerCase();
      if (!map[k]) map[k] = { class_name: c.class_name, subject: c.subject, teacher: t.name, teacher_id: String(t.id) };
    });
  });
  return { list: Object.keys(map).map(function (k) { return map[k]; }) };
}
// The class's children: from ERP for ERP schools, else from the Student Diary
async function nbKids(school, cls) {
  try {
    const erp = await erpSchoolOf(school);
    if (erp) { const k = await erpClassKids(erp, cls); if (k && k.length) return k.map(function (x) { return { roll: x.roll, name: x.name || '' }; }); }
  } catch (e) { /* fall back to the diary list */ }
  const labels = [String(school.id)];
  if (school.school_code) labels.push(String(school.school_code));
  const sr = await db('GET', '/rest/v1/diary_students?school_id=in.(' + labels.map(enc).join(',') + ')&class=eq.' + enc(cls) + '&select=roll_no,name');
  if (!ok(sr)) return [];
  return sr.data.map(function (s) { return { roll: String(s.roll_no), name: s.name || '' }; })
    .sort(function (a, b) { return (parseInt(a.roll, 10) || 0) - (parseInt(b.roll, 10) || 0); });
}
function nbShuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}

// ══ Nov 2026: TEACHER'S WEEKLY CHECKLIST — photo reading, scores, and the link to ERP ══
const TC_VALS = ['yes', 'no', 'blank', 'na'];
function claudeVision(photoB64, mediaType, prompt) {
  return new Promise(function (resolve) {
    const key = process.env.ANTHROPIC_API_KEY || '';
    if (!key) return resolve({ error: 'Photo reading is not set up (ANTHROPIC_API_KEY missing in Vercel).' });
    const data = JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 4000, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mediaType, data: photoB64 } }, { type: 'text', text: prompt }] }] });
    const r = https.request({ hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-api-key': key, 'anthropic-version': '2023-06-01' } }, function (res) {
      let d = ''; res.setEncoding('utf8');
      res.on('data', function (c) { d += c; });
      res.on('end', function () {
        let j = null; try { j = JSON.parse(d); } catch (e) { return resolve({ error: 'Photo reading failed (status ' + res.statusCode + ').' }); }
        if (res.statusCode !== 200) return resolve({ error: 'Photo reading failed: ' + ((j.error && j.error.message) || res.statusCode) });
        const text = ((j.content || []).find(function (c) { return c.type === 'text'; }) || {}).text || '';
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) return resolve({ error: 'The photo could not be read. Please take a clearer photo of the whole sheet.' });
        try { resolve({ json: JSON.parse(m[0]) }); } catch (e) { resolve({ error: 'The photo could not be read. Please take a clearer photo of the whole sheet.' }); }
      });
    });
    r.on('error', function (e) { resolve({ error: 'Photo reading failed: ' + e.message }); });
    r.setTimeout(55000, function () { r.destroy(new Error('took too long')); });
    r.write(data); r.end();
  });
}
const TC_PROMPT = 'This is a photo of a printed "Teacher\'s Weekly Checklist" from a school. At the top right is a code like "TCL·1a2b3c4d·2026-11-16" (teacher code and the week\'s Monday).\n'
  + 'The table has a row for each class on each day. Each row has a small grey code "R·<date>·<class>·<subject>" under the class name. '
  + 'The row has four boxes in this order: "Portion done as planned", "Yesterday\'s homework corrected", "Revision done", "Class test held". '
  + 'In each box the teacher wrote ✓ (done) or ✗ (not done), or left it empty. Some boxes are printed grey with "—" (does not apply).\n'
  + 'Under each day there is a "Complaints / remarks" line with a code "C·<date>"; copy any handwriting there (in English or Tamil as written).\n'
  + 'For each box answer: "yes" for ✓, "no" for ✗ (or a cross / "No"), "blank" if empty, "na" if printed "—". Look carefully; do not guess.\n'
  + 'Reply with ONLY this JSON:\n'
  + '{"code":"TCL·1a2b3c4d·2026-11-16","rows":[{"code":"R·2026-11-16·Class 3·Maths","portion":"yes","hw":"no","revision":"na","test":"na"}],'
  + '"complaints":[{"code":"C·2026-11-16","text":"handwriting, or empty"}],"unclear":"say here if anything was hard to read, else empty"}\n'
  + 'Include every row and every complaints line. Copy codes exactly as printed.';
function tcVal(v) { v = String(v || '').toLowerCase(); return TC_VALS.indexOf(v) !== -1 ? v : 'blank'; }
function tcRowCode(code) {
  const p = String(code || '').split(/\s*[·•|]\s*/).filter(Boolean);
  if ((p[0] || '').toUpperCase() !== 'R' || !/^\d{4}-\d{2}-\d{2}$/.test(p[1] || '')) return null;
  return { date: p[1], class_name: clip(p[2], 20), subject: clip(p.slice(3).join(' '), 40) };
}
function tcCleanRows(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, 80).map(function (r) {
    const c = r && r.code ? tcRowCode(r.code) : { date: String(r && r.date || ''), class_name: clip(r && r.class_name, 20), subject: clip(r && r.subject, 40) };
    if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c.date) || !c.class_name || !c.subject) return null;
    return { date: c.date, class_name: c.class_name, subject: c.subject, portion: tcVal(r.portion), hw: tcVal(r.hw), revision: tcVal(r.revision), test: tcVal(r.test) };
  }).filter(Boolean);
}
// Calls ERP's TeachBot door (homework sheet corrections, owner alerts)
function postErpLink(row) {
  return new Promise(function (resolve) {
    const key = process.env.TEACHBOT_LINK_KEY || '';
    if (!key) return resolve({ status: 0, data: { error: 'TEACHBOT_LINK_KEY is not set.' } });
    const data = JSON.stringify(row);
    const r = https.request({ hostname: 'erp.digismartschool.com', path: '/api/teachbot-link', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'x-teachbot-key': key } }, function (res) {
      let d = ''; res.setEncoding('utf8');
      res.on('data', function (c) { d += c; });
      res.on('end', function () { let j = null; try { j = d ? JSON.parse(d) : null; } catch (e) { j = { error: d.slice(0, 200) }; } resolve({ status: res.statusCode, data: j || {} }); });
    });
    r.on('error', function (e) { resolve({ status: 0, data: { error: e.message } }); });
    r.setTimeout(20000, function () { r.destroy(new Error('ERP did not answer in 20 seconds')); });
    r.write(data); r.end();
  });
}
// The school's Class Quiz results between two dates: [{cls, subject, date, pct}]
async function quizzesBetween(school, from, to) {
  const out = [];
  const folders = [String(school.school_code || ''), String(school.id || '')]
    .map(function (s) { return s.replace(/[^A-Za-z0-9_-]/g, '').substring(0, 64); }).filter(function (s, i, a) { return s && a.indexOf(s) === i; });
  for (const f of folders) {
    const lr = await db('POST', '/storage/v1/object/list/lesson-audio', { prefix: 'class-quiz/s-' + f + '/', limit: 300, sortBy: { column: 'name', order: 'desc' } });
    const names = ok(lr) && Array.isArray(lr.data) ? lr.data.map(function (x) { return x && x.name ? String(x.name) : ''; }).filter(function (n) { return /\.json$/.test(n); }) : [];
    const got = await Promise.all(names.slice(0, 300).map(function (n) { return db('GET', '/storage/v1/object/lesson-audio/class-quiz/s-' + f + '/' + enc(n)); }));
    got.forEach(function (g) {
      const q = ok(g) ? g.data : null;
      if (!q || !Array.isArray(q.results)) return;
      const day = String(q.ts || q.date || '').slice(0, 10);
      if (!day || day < from || day > to) return;
      let right = 0, seen = 0, rsum = 0, rn = 0;
      q.results.forEach(function (x) {
        if (x.cards && x.correct) Object.keys(x.cards).forEach(function (k) { seen++; if (x.cards[k] === x.correct) right++; });
        if (x.rating) { rsum += x.rating; rn++; }
      });
      const pct = seen ? Math.round(right * 100 / seen) : rn ? Math.round(((rsum / rn) - 1) * 50) : null;   // Most/Half/Few taps: 3→100, 2→50, 1→0
      if (pct != null) out.push({ cls: q.cls, subject: q.subject, date: day, pct: pct });
    });
  }
  return out;
}
// One school's teacher appraisal for a period (weeks whose Monday is in [from, to]) — principal and owner only
async function tcAppraisal(school, from, to) {
  const SKS = { maths: 'mathematics', math: 'mathematics', 'social science': 'social', sst: 'social', 'social studies': 'social', evs: 'evs' };
  const low = function (s) { return String(s || '').toLowerCase(); };
  const sk = function (x) { x = low(x).trim(); return SKS[x] || x; };
  const sameSub = function (a, b) { a = sk(a); b = sk(b); return a === b || (a.length >= 3 && b.length >= 3 && (a.indexOf(b) === 0 || b.indexOf(a) === 0)); };
  const sameCls = function (a, b) { return low(a).replace(/[^a-z0-9]/g, '') === low(b).replace(/[^a-z0-9]/g, ''); };
  const today = istToday();
  // complete weeks: the week's Saturday falls in the period and is already over (a week belongs to the month of its Saturday)
  const weeks = [];
  let m = addDays(from, -((new Date(from + 'T00:00:00Z').getUTCDay() + 6) % 7));   // the Monday of from's week
  for (; m <= to; m = addDays(m, 7)) { const sat = addDays(m, 5); if (sat >= from && sat <= to && sat <= today) weeks.push(m); }
  // weeks before the school's first saved checklist don't count (the school wasn't using it yet)
  const [first, firstApp] = await Promise.all([
    db('GET', '/rest/v1/teacher_weekly?school_id=eq.' + enc(school.id) + '&select=week_start&order=week_start.asc&limit=1'),
    db('GET', '/rest/v1/teacher_day_reports?school_id=eq.' + enc(school.id) + '&select=report_date&order=report_date.asc&limit=1')]);
  let firstWeek = ok(first) && first.data.length ? String(first.data[0].week_start).slice(0, 10) : '9999-12-31';
  if (ok(firstApp) && firstApp.data.length) {
    const fa = String(firstApp.data[0].report_date).slice(0, 10), fam = addDays(fa, -((new Date(fa + 'T00:00:00Z').getUTCDay() + 6) % 7));
    if (fam < firstWeek) firstWeek = fam;
  }
  for (let i = weeks.length - 1; i >= 0; i--) if (weeks[i] < firstWeek) weeks.splice(i, 1);
  const [tr, wr, nr] = await Promise.all([
    db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name,classes,access&order=name.asc'),
    weeks.length ? db('GET', '/rest/v1/teacher_weekly?school_id=eq.' + enc(school.id) + '&week_start=in.(' + weeks.join(',') + ')&select=*') : Promise.resolve({ status: 200, data: [] }),
    db('GET', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&check_date=gte.' + from + '&check_date=lte.' + to + '&select=teacher_app_id,result&limit=5000')
  ]);
  if (!ok(tr)) return { error: 'Could not load teachers: ' + why(tr) };
  if (!ok(wr)) return { error: 'Could not load the weekly checklists: ' + why(wr) + (wr.status === 404 ? ' (Has step13-teacher-weekly.sql been run in Supabase?)' : '') };
  const teachers = tr.data.filter(function (t) { return (t.classes || []).length && !isOfficeOnly(t); });
  // Nov 2026: schools whose teachers use the Teacher App — "Submit my day" gives the same checklist:
  // each lesson Done / Not done (a revision or class-test lesson counts as revision / test), yesterday's homework
  // corrected, and "children to watch" as the remark. Used for any week without a printed checklist.
  const appRows = {};   // teacher_id|week → { rows, complaints, days }
  const schoolDays = {};   // week → set of days anyone submitted
  if (weeks.length) {
    const dr = await db('GET', '/rest/v1/teacher_day_reports?school_id=eq.' + enc(school.id) + '&report_date=gte.' + weeks[0] + '&report_date=lte.' + addDays(weeks[weeks.length - 1], 5) +
      '&select=teacher_app_id,report_date,items,hw_checks,watch,submitted_at&limit=5000');
    const pr = await db('GET', '/rest/v1/term_plans?school_id=eq.' + enc(school.id) + '&select=id,class_name,subject,rows');
    const planBy = {}; if (ok(pr)) pr.data.forEach(function (p) { planBy[String(p.id)] = p; });
    const REV = ['revision', 'hwday', 'catchup', 'practice', 'worksheet'];
    (ok(dr) ? dr.data : []).forEach(function (d) {
      const day = String(d.report_date).slice(0, 10), wk = addDays(day, -((new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7));
      if (weeks.indexOf(wk) === -1) return;
      if (d.submitted_at) (schoolDays[wk] = schoolDays[wk] || {})[day] = 1;
      const k = String(d.teacher_app_id) + '|' + wk;
      const a = appRows[k] = appRows[k] || { rows: [], complaints: [], days: {} };
      if (d.submitted_at) a.days[day] = 1;
      (d.items || []).forEach(function (x) {
        const p = planBy[String(x.plan_id)], row = p && Array.isArray(p.rows) ? p.rows[x.index] : null;
        if (!p || !row) return;
        const v = x.status === 'done' ? 'yes' : x.status === 'not' ? 'no' : 'blank';
        const kind = row.type === 'test' ? 'test' : REV.indexOf(row.type) !== -1 ? 'revision' : 'portion';
        const r = { date: day, class_name: p.class_name, subject: p.subject, portion: 'na', hw: 'na', revision: 'na', test: 'na' };
        r[kind] = v; a.rows.push(r);
      });
      (d.hw_checks || []).forEach(function (h) {
        if (!h.corrected) return;
        a.rows.push({ date: day, class_name: h.class_name, subject: h.subject, portion: 'na', hw: h.corrected === 'yes' ? 'yes' : 'no', revision: 'na', test: 'na' });
      });
      if (String(d.watch || '').trim()) a.complaints.push({ date: day, text: clip(d.watch, 300) });
    });
  }
  // homework sheet: Corrected Yes / No (ERP)
  let corr = [], corrNote = '';
  try {
    const erp = await erpSchoolOf(school);
    if (erp) {
      const r = await postErpLink({ action: 'corrections', school_id: erp, from: from, to: to });
      if (r.status === 200 && r.data && r.data.ok) corr = r.data.rows || [];
      else corrNote = 'Homework sheet ticks could not be read from ERP: ' + ((r.data && r.data.error) || r.status);
    }
  } catch (e) { corrNote = 'Homework sheet ticks could not be read from ERP.'; }
  let quizzes = [];
  try { quizzes = await quizzesBetween(school, from, to); } catch (e) { /* scores still work without */ }
  const pct = function (a, b) { return b ? Math.round(a * 100 / b) : null; };
  const out = teachers.map(function (t) {
    const mine = function (cls, sub) { return (t.classes || []).some(function (c) { return sameCls(c.class_name, cls) && sameSub(c.subject, sub); }); };
    const own = { portion: [0, 0], hw: [0, 0], revision: [0, 0], test: [0, 0] };
    const wk = [], complaints = [];
    let weekPctSum = 0;
    const myCorrNo = {};
    corr.forEach(function (c) { if (mine(c.class, c.subject) && c.corrected === false) myCorrNo[c.checked_on + '|' + low(c.class) + '|' + sk(c.subject)] = 1; });
    let mismatch = 0, appMissed = 0;
    weeks.forEach(function (w) {
      let rec = wr.data.find(function (x) { return String(x.teacher_id) === String(t.id) && String(x.week_start).slice(0, 10) === w; });
      let via = 'sheet';
      if (!rec && appRows[String(t.id) + '|' + w] && Object.keys(appRows[String(t.id) + '|' + w].days).length) { rec = appRows[String(t.id) + '|' + w]; via = 'app'; }
      if (!rec) { wk.push({ week: w, handed: false, pct: 0 }); return; }
      let share = 1;   // a day not submitted in the Teacher App counts as not done (like a sheet not handed in)
      if (via === 'app') {
        const sd = Object.keys(schoolDays[w] || {}).length, md = Object.keys(rec.days).length;
        if (sd && md < sd) { appMissed += sd - md; share = md / sd; }
      }
      let yes = 0, all = 0;
      (rec.rows || []).forEach(function (r) {
        ['portion', 'hw', 'revision', 'test'].forEach(function (k) {
          if (r[k] === 'na') return;
          own[k][1]++; all++;
          if (r[k] === 'yes') { own[k][0]++; yes++; }
        });
        if (r.hw === 'yes' && myCorrNo[r.date + '|' + low(r.class_name) + '|' + sk(r.subject)]) mismatch++;
      });
      (rec.complaints || []).forEach(function (c) { if (c && String(c.text || '').trim()) complaints.push({ date: c.date, text: clip(c.text, 300) }); });
      const p0 = pct(yes, all), p = p0 == null ? null : Math.round(p0 * share);
      weekPctSum += p == null ? 0 : p;
      wk.push({ week: w, handed: true, pct: p, via: via });
    });
    const ownScore = weeks.length ? Math.round(weekPctSum / weeks.length) : null;
    const myC = corr.filter(function (c) { return mine(c.class, c.subject) && c.corrected != null; });
    const sheetPct = pct(myC.filter(function (c) { return c.corrected === true; }).length, myC.length);
    const nbRows = (ok(nr) ? nr.data : []).filter(function (r) { return String(r.teacher_app_id) === String(t.id); });
    const nb = nbScore(nbRows);
    const myQ = quizzes.filter(function (q) { return mine(q.cls, q.subject); });
    const quizPct = myQ.length ? Math.round(myQ.reduce(function (s, q) { return s + q.pct; }, 0) / myQ.length) : null;
    const ownHw = pct(own.hw[0], own.hw[1]), ownPortion = pct(own.portion[0], own.portion[1]);
    const flags = [];
    const missed = wk.filter(function (x) { return !x.handed; }).length;
    if (missed) flags.push('Checklist not handed in for ' + missed + ' week' + (missed > 1 ? 's' : '') + ' (counted as 0).');
    if (appMissed) flags.push('Did not submit her day in the Teacher App on ' + appMissed + ' school day' + (appMissed > 1 ? 's' : '') + '.');
    if (mismatch) flags.push('⚠️ Ticked "homework corrected" ' + mismatch + ' time' + (mismatch > 1 ? 's' : '') + ' when the homework sheet says NOT corrected.');
    if (ownHw != null && ownHw >= 80 && nb.pct != null && nb.pct < 60) flags.push('⚠️ Ticks say homework corrected (' + ownHw + '%) but the notebook check is only ' + nb.pct + '%.');
    if (ownPortion != null && ownPortion >= 80 && quizPct != null && quizPct < 40) flags.push('⚠️ Ticks say portions done (' + ownPortion + '%) but the children\'s class quiz average is only ' + quizPct + '%.');
    const parts = [ownScore, sheetPct, nb.pct, quizPct].filter(function (x) { return x != null; });
    const overall = parts.length ? Math.round(parts.reduce(function (s, x) { return s + x; }, 0) / parts.length) : null;
    return { id: String(t.id), name: t.name, overall: overall,
             rating: overall == null ? '' : overall >= 80 ? 'Good' : overall >= 60 ? 'Fair' : 'Needs attention',
             own: { score: ownScore, portion: ownPortion, hw: ownHw, revision: pct(own.revision[0], own.revision[1]), test: pct(own.test[0], own.test[1]) },
             weeks: wk, handed: weeks.length - missed, weeks_total: weeks.length,
             sheet: { pct: sheetPct, checked: myC.length, not_corrected: myC.filter(function (c) { return c.corrected === false; }).length },
             notebook: { pct: nb.pct, seen: nb.seen }, quiz: { pct: quizPct, count: myQ.length },
             mismatch: mismatch, flags: flags, complaints: complaints };
  });
  out.sort(function (a, b) { return (a.overall == null ? 999 : a.overall) - (b.overall == null ? 999 : b.overall) || String(a.name).localeCompare(String(b.name)); });
  return { from: from, to: to, weeks: weeks, teachers: out, note: corrNote };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-dss-session, x-teacher-app');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!process.env.SUPABASE_SECRET_KEY) return res.status(500).json({ error: 'SUPABASE_SECRET_KEY is not set in Vercel.' });

  const body = req.body || {};
  const action = String(body.action || '');
  // Oct 2026: keep-awake knock from /api/keep-warm (school hours) — reads and changes nothing
  if (action === 'ping') return res.json({ success: true, awake: true });

  try {
    // ───────────── Teacher side ─────────────
    if (action === 'link_info') {
      const t = await byCode(body.code);
      if (!t || t.active === false) return res.json({ error: 'This link is not working. Please ask your principal for your link.' });
      const school = await findSchool(t.school_id);
      return res.json({ success: true, name: t.name, school_name: (school && school.name) || '', has_pin: !!t.pin_hash });
    }

    if (action === 'login') {
      const t = await byCode(body.code);
      if (!t || t.active === false) return res.json({ error: 'This link is not working. Please ask your principal for your link.' });
      if (!t.pin_hash) return res.json({ error: 'Your PIN is not set yet. Please ask your principal.' });
      if (t.locked_until && new Date(t.locked_until) > new Date()) {
        const mins = Math.max(1, Math.ceil((new Date(t.locked_until) - new Date()) / 60000));
        return res.json({ error: 'Too many wrong PINs. Please try again in ' + mins + ' minute' + (mins > 1 ? 's' : '') + ', or ask your principal.' });
      }
      const pin = String(body.pin || '');
      if (!/^\d{4}$/.test(pin) || !sameHash(hashPin(pin, t.pin_salt || ''), t.pin_hash)) {
        const fails = (t.pin_fails || 0) + 1;
        const patch = { pin_fails: fails };
        if (fails >= MAX_FAILS) { patch.pin_fails = 0; patch.locked_until = new Date(Date.now() + LOCK_MIN * 60000).toISOString(); }
        await db('PATCH', '/rest/v1/teacher_app?id=eq.' + enc(t.id), patch);
        const left = MAX_FAILS - fails;
        return res.json({ error: fails >= MAX_FAILS
          ? 'Too many wrong PINs. Locked for ' + LOCK_MIN + ' minutes.'
          : 'Wrong PIN. ' + left + ' tr' + (left > 1 ? 'ies' : 'y') + ' left.' });
      }
      const school = await findSchool(t.school_id);
      const closed = schoolClosed(school);
      if (closed) return res.json({ error: closed });
      await db('PATCH', '/rest/v1/teacher_app?id=eq.' + enc(t.id), { pin_fails: 0, locked_until: null, last_login_at: new Date().toISOString() });
      const token = sign({ role: 'teacher_app', tid: t.id, lc: t.link_code, ps: String(t.pin_set_at || ''),
                           exp: Date.now() + APP_DAYS * 24 * 3600 * 1000 }, appSecret());
      return res.json({ success: true, token: token, teacher: forTeacher(t, school) });
    }

    if (action === 'me') {
      const me = await readTeacher(req.headers['x-teacher-app']);
      if (me.error) return res.status(401).json({ error: me.error });
      return res.json({ success: true, teacher: forTeacher(me.teacher, me.school) });
    }

    // ── MY TIMETABLE (Oct 2026): the teacher's own periods from the copy sent to staff ──
    if (action === 'my_timetable') {
      const me = await readTeacher(req.headers['x-teacher-app']);
      if (me.error) return res.status(401).json({ error: me.error });
      const t = me.teacher;
      if ((t.access || []).indexOf('timetable') === -1) return res.json({ error: 'Your principal has not switched on My timetable for you.' });
      const who = clip(t.erp_name, 120).toLowerCase();
      if (!who) return res.json({ success: true, unlinked: true });
      const TT = await timetableApi.getStaffTimetable(me.school.id);
      if (TT.error) return res.json({ error: TT.error });
      if (!TT.sent_at) return res.json({ success: true, not_sent: true });
      const week = {};
      (TT.days || []).forEach(function (d) {
        const row = (TT.grid || {})[d] || {};
        week[d] = Object.keys(row).map(Number).sort(function (a, b) { return a - b; }).map(function (p) {
          const cells = row[String(p)] || {};
          const classes = Object.keys(cells).filter(function (c) { return clip(cells[c].teacher, 120).toLowerCase() === who; });
          if (!classes.length) return null;
          const c0 = cells[classes[0]], per = (TT.periods || [])[p] || {};
          return { p: p, label: per.label || ('Period ' + (p + 1)), start: per.start || '', end: per.end || '',
                   classes: classes, subject: c0.subject || '', ai: classes.some(function (c) { return cells[c].ai; }),
                   common: classes.length > 1 || classes.some(function (c) { return cells[c].common; }) };
        }).filter(Boolean);
      });
      return res.json({ success: true, days: TT.days || [], periods: TT.periods || [], week: week,
                        sent_at: TT.sent_at, academic_year: TT.academic_year || '', today: istWeekday() });
    }

    // ── MY DAY (Step 2): what to teach today, yesterday's homework, submit my day ──
    if (action === 'my_day' || action === 'save_day') {
      const me = await readTeacher(req.headers['x-teacher-app']);
      if (me.error) return res.status(401).json({ error: me.error });
      const t = me.teacher, school = me.school;
      const access = t.access || [];
      const mine = (Array.isArray(t.classes) ? t.classes : []).filter(function (c) { return c && c.class_name && c.subject; });
      const isMine = function (cls, sub) {
        return mine.some(function (c) { return c.class_name === cls && String(c.subject).toLowerCase() === String(sub || '').toLowerCase(); });
      };
      const today = istToday();
      const deadline = await readDeadline(school);
      // Oct 2026: homework in the Homework Planner may say "Maths" while the class list says "Mathematics"
      const HSK = { maths: 'mathematics', math: 'mathematics', 'social science': 'social', sst: 'social', 'social studies': 'social' };
      const hsk = function (x) { x = String(x || '').toLowerCase().trim(); return HSK[x] || x; };
      const isMineHw = function (cls, sub) { return mine.some(function (c) { return c.class_name === cls && hsk(c.subject) === hsk(sub); }); };
      let nextDay = '';

      // the school's labels (diary students are saved under the id or the code)
      const labels = [String(school.id)];
      if (school.school_code) labels.push(String(school.school_code));

      // term plans of her classes
      const myClasses = mine.map(function (c) { return c.class_name; }).filter(function (c, i, a) { return a.indexOf(c) === i; });
      let plans = [];
      if (myClasses.length) {
        const pr = await db('GET', '/rest/v1/term_plans?school_id=eq.' + enc(school.id) + '&class_name=in.(' +
          myClasses.map(function (c) { return '"' + c.replace(/"/g, '') + '"'; }).map(enc).join(',') +
          ')&status=neq.returned&select=id,class_name,subject,term,status,rows&order=updated_at.desc');
        if (!ok(pr)) return res.json({ error: 'Could not read the lesson plans: ' + why(pr) });
        // Oct 2026: Reading / Writing Practice plans stay in the Term Planner and Homework Planner only —
        // the principal allots those periods herself, so they never reach a teacher's My Day / Tomorrow
        plans = pr.data.filter(function (p) { return isMine(p.class_name, p.subject) && !/(Reading|Writing) Practice$/i.test(String(p.subject || '')); });
      }

      const repR = await db('GET', '/rest/v1/teacher_day_reports?teacher_app_id=eq.' + enc(t.id) + '&report_date=eq.' + today + '&select=*&limit=1');
      if (!ok(repR)) return res.json({ error: 'Could not read today\'s report: ' + why(repR) + (repR.status === 404 ? ' (Has step2-teacher-day.sql been run in Supabase?)' : '') });
      const report = repR.data[0] || null;

      if (action === 'save_day') {
        if (access.indexOf('today') === -1 && access.indexOf('submit_day') === -1 && access.indexOf('hw_check') === -1) {
          return res.json({ error: 'Your principal has not given you anything to mark.' });
        }
        // items: [{ plan_id, index, status:'done'|'not'|'', reason, hw }]
        const byId = {};
        plans.forEach(function (p) { byId[p.id] = p; });
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 60).map(function (x) {
          const p = byId[x && x.plan_id];
          const i = parseInt(x && x.index, 10);
          if (!p || !Array.isArray(p.rows) || !(i >= 0 && i < p.rows.length)) return null;
          const st = x.status === 'done' || x.status === 'not' ? x.status : '';
          return { plan_id: p.id, index: i, class_name: p.class_name, subject: p.subject,
                   chapter: clip(p.rows[i].chapter, 160), teach: clip(p.rows[i].teach, 300),
                   date: p.rows[i].date || '', status: st, reason: st === 'not' ? clip(x.reason, 160) : '',
                   hw: clip(x.hw, 300) };
        }).filter(Boolean);
        // tick / untick the term plan rows she marked
        const touched = {};
        items.forEach(function (x) {
          if (!x.status) return;
          const p = byId[x.plan_id];
          const want = x.status === 'done';
          if (!!p.rows[x.index].done !== want) { p.rows[x.index].done = want; touched[p.id] = p; }
        });
        for (const id of Object.keys(touched)) {
          const w = await db('PATCH', '/rest/v1/term_plans?id=eq.' + enc(id) + '&school_id=eq.' + enc(school.id),
                             { rows: touched[id].rows, updated_at: new Date().toISOString() });
          if (!ok(w)) return res.json({ error: 'Could not tick the lesson plan: ' + why(w) });
        }
        // hw_checks: [{ hw_id, class_name, subject, homework, hw_date, corrected:'yes'|'some'|'no', missing:[roll] }]
        const checks = (Array.isArray(body.hw_checks) ? body.hw_checks : []).slice(0, 40).map(function (c) {
          if (!c || !isMine(clip(c.class_name, 20), clip(c.subject, 40))) return null;
          return { hw_id: clip(c.hw_id, 60), class_name: clip(c.class_name, 20), subject: clip(c.subject, 40),
                   homework: clip(c.homework, 300), hw_date: isDate(c.hw_date) ? c.hw_date : '',
                   corrected: ['yes', 'some', 'no'].indexOf(c.corrected) !== -1 ? c.corrected : '',
                   missing: (Array.isArray(c.missing) ? c.missing : []).slice(0, 80).map(function (m) { return clip(m, 10); }) };
        }).filter(Boolean);
        // Nov 2026: why each child didn't do it (only for children in the missing list)
        (Array.isArray(body.hw_checks) ? body.hw_checks : []).forEach(function (c) {
          const k = c && checks.find(function (x) { return x.hw_id === clip(c.hw_id, 60); });
          if (!k) return;
          const given = c.reasons && typeof c.reasons === 'object' ? c.reasons : {};
          k.reasons = {};
          k.missing.forEach(function (roll) { k.reasons[roll] = HW_REASONS.indexOf(given[roll]) !== -1 ? given[roll] : 'not_done'; });
        });
        // Oct 2026: when each check was marked (India time "HH:MM"), so the principal sees late checks
        const before = {};
        ((report && report.hw_checks) || []).forEach(function (o) { before[o.hw_id] = o; });
        checks.forEach(function (k) {
          const o = before[k.hw_id];
          if (!k.corrected) return;
          k.at = o && o.corrected === k.corrected && o.at ? o.at : istTime();
        });
        const fields = { items: items, hw_checks: checks, watch: clip(body.watch, 600), teacher_name: t.name,
                         updated_at: new Date().toISOString() };
        // Nov 2026: Submit my day step 2 — "Did you give today's homework?" (step11-homework-given.sql)
        if (Array.isArray(body.hw_given)) {
          fields.hw_given = body.hw_given.slice(0, 40).map(function (g) {
            if (!g || !isMineHw(clip(g.class_name, 20), clip(g.subject, 40))) return null;
            return { hw_id: clip(g.hw_id, 60), class_name: clip(g.class_name, 20), subject: clip(g.subject, 40),
                     given: g.given === 'yes' || g.given === 'no' ? g.given : '' };
          }).filter(function (g) { return g && g.given; });
        }
        if (body.submit) {
          if (access.indexOf('submit_day') === -1) return res.json({ error: 'Your principal has not switched on Submit my day for you.' });
          if (!report || !report.submitted_at) {
            fields.submitted_at = new Date().toISOString();
            fields.late = istTime() > deadline;
          }
        }
        let w, givenWarn = '';
        const writeDay = async function () {
          if (report) return db('PATCH', '/rest/v1/teacher_day_reports?id=eq.' + enc(report.id), fields);
          return db('POST', '/rest/v1/teacher_day_reports', Object.assign({ school_id: school.id, teacher_app_id: t.id, report_date: today }, fields));
        };
        w = await writeDay();
        // if step11-homework-given.sql is not run yet, the day still saves — only "homework given" is skipped
        if (!ok(w) && fields.hw_given && /hw_given/.test(why(w))) {
          delete fields.hw_given; givenWarn = 'Homework given was not saved (step11-homework-given.sql is not run in Supabase).';
          w = await writeDay();
        }
        if (!ok(w)) return res.json({ error: 'Could not save: ' + why(w) });
        const saved = w.data[0];
        // ── Step 4: on Submit / Update, the lessons marked Done become today's CLASS WORK for parents.
        // They go into the Homework Planner as 'waiting', so the principal approves them (Academic Control
        // → Today's parent update, or the Homework Planner) and the usual 4 PM send takes them to the
        // Student Diary and the ERP parent app — the same way as class work typed in the planner.
        let cw = { made: 0, error: '' };
        // Nov 2026: class work for parents now comes from the Lesson Plan (Homework Planner → Fill this week),
        // so a teacher's submit no longer makes class work entries. syncClassWork is kept but not called.
        // if (body.submit) cw = await syncClassWork(school, t, today, items, saved);
        // ── Nov 2026: Save homework check → children who didn't do it go to ERP's Homework Defaulters ──
        let df;
        if (body.send_defaulters) {
          df = { sent: 0, not_found: [], errors: [], erp: false };
          const erpId = await erpSchoolOf(school);
          const es = { erp_school_id: erpId };
          if (erpId) {
            df.erp = true;
            const fromErp = {};   // class → { key → ERP child }
            const names = {};
            const sr = await db('GET', '/rest/v1/diary_students?school_id=in.(' + labels.map(enc).join(',') + ')&select=class,roll_no,name');
            if (ok(sr)) sr.data.forEach(function (x) { names[x.class + '|' + String(x.roll_no)] = x.name || ''; });
            for (const c of checks) {
              if (!c.corrected || !c.hw_date) continue;
              // "Yes, all" sends an empty list, which clears any names she marked earlier for this homework
              if (c.corrected !== 'yes' && c.missing.length && !fromErp[c.class_name]) {
                const ek = await erpClassKids(erpId, c.class_name);
                fromErp[c.class_name] = {};
                (ek || []).forEach(function (x) { fromErp[c.class_name][x.roll] = x; });
              }
              const kids = c.corrected === 'yes' ? [] : c.missing.map(function (roll) {
                const e = (fromErp[c.class_name] || {})[roll];
                return { id: e ? e.id : '', roll: e ? '' : roll, name: e ? e.name : (names[c.class_name + '|' + roll] || ''),
                         reason: (c.reasons || {})[roll] || 'not_done' };
              });
              const r = await postErpDefaulters({ action: 'hw_check', school_id: es.erp_school_id, class_name: c.class_name,
                subject: c.subject, homework: c.homework, hw_date: c.hw_date, staff_name: t.name, kids: kids });
              if (r.status === 200 && r.data && r.data.ok) {
                df.sent += r.data.saved || 0;
                (r.data.not_found || []).forEach(function (n) { df.not_found.push(c.class_name + ': ' + n); });
              } else df.errors.push(c.class_name + ' ' + c.subject + ': ' + ((r.data && r.data.error) || ('ERP status ' + r.status)));
            }
          }
        }
        return res.json({ success: true, submitted_at: saved.submitted_at || null, late: !!saved.late,
                          class_work_made: cw.made, class_work_error: cw.error || undefined, defaulters: df,
                          warning: givenWarn || undefined });
      }

      // ── my_day: build the screen ──
      const out = { today: today, weekday: istWeekday(), deadline: deadline, now: istTime(), hw_check_by: await readHwCheckBy(school),
                    access: access, classes: mine, items: [], earlier: [], hw_today: [], hw_check: [],
                    students: {}, report: report ? { items: report.items || [], hw_checks: report.hw_checks || [],
                    watch: report.watch || '', submitted_at: report.submitted_at || null, late: !!report.late,
                    hw_given: report.hw_given || [] } : null };

      if (access.indexOf('today') !== -1 || access.indexOf('submit_day') !== -1) {
        plans.forEach(function (p) {
          const rows = Array.isArray(p.rows) ? p.rows : [];
          const late = [];
          rows.forEach(function (row, i) {
            if (!row) return;
            const card = { plan_id: p.id, index: i, class_name: p.class_name, subject: p.subject, date: row.date || '',
                           chapter: row.chapter || '', pages: row.pages || '', teach: row.teach || '',
                           class_act: row.class_act || '', home_act: row.home_act || '', ground_act: row.ground_act || '', homework: row.homework || '', type: row.type || '', workbook: row.workbook || '', period: row.period || '', room: row.room || '',
                           done: !!row.done };
            if (row.date === today) out.items.push(card);
            else if (row.date && row.date < today && !row.done) late.push(card);
          });
          // the oldest few lessons still not taught come along as "left from earlier"
          late.slice(0, 3).forEach(function (c) { out.earlier.push(c); });
        });
      }

      // ── TOMORROW's portion (Oct 2026): her lessons on the next school day in the Term Planner
      // (Sundays and holidays are already skipped there). Shown only from the school's time (default 2:30 PM),
      // so teachers can prepare. The server holds it back before that time — not just the screen.
      if (access.indexOf('tomorrow') !== -1) {
        const at = await readTomorrowAt(school);
        let next = '';
        plans.forEach(function (p) {
          (Array.isArray(p.rows) ? p.rows : []).forEach(function (row) {
            if (row && isDate(row.date) && row.date > today && (!next || row.date < next)) next = row.date;
          });
        });
        const open = istTime() >= at;
        nextDay = open ? next : '';
        const tm = { at: at, open: open, date: next, items: [] };
        if (open && next) {
          plans.forEach(function (p) {
            (Array.isArray(p.rows) ? p.rows : []).forEach(function (row, i) {
              if (!row || row.date !== next) return;
              tm.items.push({ plan_id: p.id, index: i, class_name: p.class_name, subject: p.subject, date: row.date,
                              chapter: row.chapter || '', pages: row.pages || '', teach: row.teach || '',
                              class_act: row.class_act || '', ground_act: row.ground_act || '', homework: row.homework || '',
                              home_act: row.home_act || '', type: row.type || '', workbook: row.workbook || '',
                              period: row.period || '', room: row.room || '' });
            });
          });
        }
        out.tomorrow = tm;
      }

      // homework of her classes: today (to give) and the last school day before today (to check)
      if (myClasses.length) {
        const from = addDays(today, -7);
        const hr = await db('GET', '/rest/v1/homework_plan?school_id=eq.' + enc(school.id) +
          '&entry_type=eq.homework&status=neq.returned&hw_date=gte.' + from + '&hw_date=lte.' + (nextDay > today ? nextDay : today) +
          '&select=id,class_name,subject,homework,hw_date,status&order=hw_date.asc');
        if (ok(hr)) {
          const mineHw = hr.data.filter(function (h) { return isMineHw(h.class_name, h.subject); });
          out.hw_today = mineHw.filter(function (h) { return h.hw_date === today; });
          // Oct 2026: the Homework Planner is the one place homework is edited — the Tomorrow card shows it too
          if (nextDay && out.tomorrow) out.tomorrow.hw = mineHw.filter(function (h) { return h.hw_date === nextDay; });
          if (access.indexOf('hw_check') !== -1) {
            const before = mineHw.filter(function (h) { return h.hw_date < today && h.status === 'added'; });
            const last = before.reduce(function (m, h) { return h.hw_date > m ? h.hw_date : m; }, '');
            out.hw_check = before.filter(function (h) { return h.hw_date === last; });
          }
        } else out.hw_error = 'Could not read homework: ' + why(hr);
      }

      // roll numbers (and names) of the classes she must check
      // Nov 2026: ERP schools take the class list straight from ERP (no My Students needed)
      const erpIdForKids = out.hw_check.length ? await erpSchoolOf(school) : '';
      if (erpIdForKids) {
        const cls = out.hw_check.map(function (h) { return h.class_name; }).filter(function (c, i, a) { return a.indexOf(c) === i; });
        for (const c of cls) {
          const ek = await erpClassKids(erpIdForKids, c);
          if (ek && ek.length) out.students[c] = ek.map(function (x) { return { roll: x.roll, name: x.name }; });
        }
      }
      if (out.hw_check.length) {
        const cls = out.hw_check.map(function (h) { return h.class_name; }).filter(function (c, i, a) { return a.indexOf(c) === i; });
        const sr = await db('GET', '/rest/v1/diary_students?school_id=in.(' + labels.map(enc).join(',') + ')&select=class,roll_no,name&order=roll_no.asc');
        if (ok(sr)) {
          cls.forEach(function (c) {
            if (out.students[c]) return;   // already have ERP's list
            out.students[c] = sr.data.filter(function (s) { return s.class === c; })
              .map(function (s) { return { roll: String(s.roll_no), name: s.name || '' }; })
              .sort(function (a, b) { return (parseInt(a.roll, 10) || 0) - (parseInt(b.roll, 10) || 0); });
          });
        }
      }
      return res.json(Object.assign({ success: true, teacher: forTeacher(t, school) }, out));
    }

    // ── WORK TO STAFF (Oct 2026): instructions from the principal, teacher presses Done ──
    if (action === 'my_work' || action === 'work_done') {
      const me = await readTeacher(req.headers['x-teacher-app']);
      if (me.error) return res.status(401).json({ error: me.error });
      const t = me.teacher, school = me.school;
      const NEED = ' (Has step9-staff-work.sql been run in Supabase?)';
      if (action === 'work_done') {
        const id = clip(body.id, 60);
        if (!id) return res.json({ error: 'Which work? Please try again.' });
        const r = await db('GET', '/rest/v1/staff_work?id=eq.' + enc(id) + '&school_id=eq.' + enc(school.id) +
          '&teacher_app_id=eq.' + enc(t.id) + '&select=id,status&limit=1');
        if (!ok(r)) return res.json({ error: 'Could not find this work: ' + why(r) + (r.status === 404 ? NEED : '') });
        const row = r.data[0];
        if (!row) return res.json({ error: 'This work is not yours or was removed by the principal.' });
        if (row.status === 'done') return res.json({ error: 'This work is already marked Done.' });
        // Completed date and time: always the server's clock, never the phone's.
        const w = await db('PATCH', '/rest/v1/staff_work?id=eq.' + enc(id) + '&teacher_app_id=eq.' + enc(t.id) + '&status=eq.pending',
          { status: 'done', done_at: new Date().toISOString(), done_note: clip(body.note, 300) || null });
        if (!ok(w)) return res.json({ error: 'Could not mark it Done: ' + why(w) });
        if (!w.data || !w.data[0]) return res.json({ error: 'This work is already marked Done.' });
      }
      const since = new Date(Date.now() - 60 * 86400000).toISOString();
      const [pr, dr] = await Promise.all([
        db('GET', '/rest/v1/staff_work?school_id=eq.' + enc(school.id) + '&teacher_app_id=eq.' + enc(t.id) +
          '&status=eq.pending&select=id,title,details,issued_at,due_date,reopened_at,reopen_note&order=issued_at.asc&limit=200'),
        db('GET', '/rest/v1/staff_work?school_id=eq.' + enc(school.id) + '&teacher_app_id=eq.' + enc(t.id) +
          '&status=eq.done&done_at=gte.' + enc(since) + '&select=id,title,details,issued_at,due_date,done_at,done_note&order=done_at.desc&limit=100')
      ]);
      if (!ok(pr)) return res.json({ error: 'Could not load your work: ' + why(pr) + (pr.status === 404 ? NEED : '') });
      if (!ok(dr)) return res.json({ error: 'Could not load your finished work: ' + why(dr) });
      return res.json({ success: true, today: istToday(), pending: pr.data, done: dr.data });
    }

    // ── NOTEBOOK CHECK (Nov 2026) — teacher's own score ──
    if (action === 'my_nb') {
      const me = await readTeacher(req.headers['x-teacher-app']);
      if (me.error) return res.status(401).json({ error: me.error });
      const t = me.teacher, school = me.school;
      const m = istToday().slice(0, 7), pm = nbPrevMonth(m);
      const r = await db('GET', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&teacher_app_id=eq.' + enc(t.id) +
        '&check_date=gte.' + pm + '-01&select=check_date,class_name,subject,roll,result,note&order=check_date.desc&limit=500');
      if (!ok(r)) return res.json({ error: 'Could not load your notebook check: ' + why(r) + (r.status === 404 ? NB_NEED : '') });
      const thisM = r.data.filter(function (x) { return String(x.check_date).slice(0, 7) === m; });
      const lastM = r.data.filter(function (x) { return String(x.check_date).slice(0, 7) === pm; });
      return res.json({ success: true, month: m, this_month: nbScore(thisM), last_month: nbScore(lastM), recent: r.data.slice(0, 20) });
    }

    // ── NOTEBOOK CHECK (Nov 2026) — principal or office staff ──
    if (action === 'nb_classes' || action === 'nb_pick' || action === 'nb_save' ||
        action === 'nb_report' || action === 'nb_delete' || action === 'nb_settings') {
      const a = await nbActor(req, body);
      if (a.error) return a.status ? res.status(a.status).json({ error: a.error }) : res.json({ error: a.error });
      const school = a.school, today = istToday(), ws = nbWeekStart(today);
      if (!a.principal && (action === 'nb_report' || action === 'nb_delete' || action === 'nb_settings')) {
        return res.json({ error: 'Only the principal can see scores or change this.' });
      }
      if (action === 'nb_settings') {
        const n = parseInt(body.per_week, 10);
        if (!(n >= 1 && n <= 20)) return res.json({ error: 'Choose a number from 1 to 20.' });
        const now = new Date().toISOString();
        const e = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=school_id&limit=1');
        if (!ok(e)) return res.json({ error: 'Could not read the settings: ' + why(e) });
        const w = e.data.length
          ? await db('PATCH', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id), { nb_per_week: n, updated_at: now })
          : await db('POST', '/rest/v1/teacher_app_settings', { school_id: school.id, deadline: await readDeadline(school), nb_per_week: n, updated_at: now });
        if (!ok(w)) return res.json({ error: 'Could not save: ' + why(w) + (/nb_per_week/.test(why(w)) ? NB_NEED : '') });
        return res.json({ success: true, per_week: n });
      }
      if (action === 'nb_delete') {
        const id = clip(body.id, 60);
        if (!id) return res.json({ error: 'Which check? Please try again.' });
        const w = await db('DELETE', '/rest/v1/notebook_checks?id=eq.' + enc(id) + '&school_id=eq.' + enc(school.id));
        if (!ok(w)) return res.json({ error: 'Could not remove it: ' + why(w) });
        return res.json({ success: true });
      }
      if (action === 'nb_report') {
        const m = nbMonth(body.month), pm = nbPrevMonth(m);
        const r = await db('GET', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&check_date=gte.' + pm + '-01&check_date=lt.' + nbNextMonth(m) +
          '-01&select=id,check_date,class_name,subject,teacher_app_id,teacher_name,roll,child_name,result,note,checked_by&order=check_date.desc&limit=5000');
        if (!ok(r)) return res.json({ error: 'Could not load the notebook checks: ' + why(r) + (r.status === 404 ? NB_NEED : '') });
        const by = {};
        r.data.forEach(function (x) {
          const k = x.teacher_app_id || ('name:' + (x.teacher_name || ''));
          by[k] = by[k] || { teacher_id: x.teacher_app_id || '', teacher: x.teacher_name || 'No teacher set', rows: [], prev: [] };
          (String(x.check_date).slice(0, 7) === m ? by[k].rows : by[k].prev).push(x);
        });
        const teachers = Object.keys(by).map(function (k) {
          const t = by[k];
          return { teacher_id: t.teacher_id, teacher: t.teacher, this_month: nbScore(t.rows), last_month: nbScore(t.prev), rows: t.rows };
        }).filter(function (t) { return t.rows.length || t.last_month.seen || t.last_month.not_brought; })
          .sort(function (x, y) { const a1 = x.this_month.pct == null ? 101 : x.this_month.pct, b1 = y.this_month.pct == null ? 101 : y.this_month.pct; return a1 - b1 || (x.teacher < y.teacher ? -1 : 1); });
        return res.json({ success: true, month: m, prev_month: pm, today: today, per_week: await readPerWeek(school), teachers: teachers });
      }
      const sj = await nbSubjects(school);
      if (sj.error) return res.json({ error: sj.error });
      if (action === 'nb_classes') {
        const r = await db('GET', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&check_date=gte.' + ws + '&select=class_name,subject,roll&limit=5000');
        if (!ok(r)) return res.json({ error: 'Could not load this week\'s checks: ' + why(r) + (r.status === 404 ? NB_NEED : '') });
        const classes = {};
        sj.list.forEach(function (s) {
          const n = {};
          r.data.forEach(function (x) { if (x.class_name === s.class_name && String(x.subject).toLowerCase() === String(s.subject).toLowerCase()) n[x.roll] = 1; });
          (classes[s.class_name] = classes[s.class_name] || []).push({ subject: s.subject, teacher: s.teacher, done_week: Object.keys(n).length });
        });
        const out = Object.keys(classes).sort(function (x, y) {
          const p = function (c) { const i = CLASSES.indexOf(c); if (i >= 0) return i; const mm = String(c).match(/^(.+) ([B-F])$/); return mm ? CLASSES.indexOf(mm[1]) + 0.1 * (mm[2].charCodeAt(0) - 64) : 99; };
          return p(x) - p(y);
        }).map(function (c) { return { class_name: c, subjects: classes[c].sort(function (x, y) { return x.subject < y.subject ? -1 : 1; }) }; });
        return res.json({ success: true, today: today, week_start: ws, per_week: await readPerWeek(school), principal: a.principal, classes: out });
      }
      const cls = clip(body.class_name, 20), sub = clip(body.subject, 40);
      const subj = sj.list.find(function (s) { return s.class_name === cls && String(s.subject).toLowerCase() === sub.toLowerCase(); });
      if (!okCls(cls) || !subj) return res.json({ error: 'This class and subject is not given to any teacher in My Teachers.' });
      if (action === 'nb_pick') {
        const [kids, rr] = await Promise.all([
          nbKids(school, cls),
          db('GET', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&class_name=eq.' + enc(cls) + '&subject=eq.' + enc(subj.subject) +
            '&check_date=gte.' + addDays(today, -21) + '&select=roll,check_date&order=check_date.desc&limit=1000')
        ]);
        if (!ok(rr)) return res.json({ error: 'Could not load earlier checks: ' + why(rr) + (rr.status === 404 ? NB_NEED : '') });
        const per = await readPerWeek(school);
        const last = {};
        rr.data.forEach(function (x) { if (!last[x.roll]) last[x.roll] = String(x.check_date); });
        const todayRolls = Object.keys(last).filter(function (k) { return last[k] === today; });
        // not checked in 3 weeks first, then the ones checked longest ago
        const fresh = nbShuffle(kids.filter(function (k) { return !last[k.roll]; }));
        const old = kids.filter(function (k) { return last[k.roll] && last[k.roll] !== today; })
          .sort(function (x, y) { return last[x.roll] < last[y.roll] ? -1 : 1; });
        const pick = fresh.concat(old).slice(0, per).map(function (k) { return k.roll; });
        return res.json({ success: true, class_name: cls, subject: subj.subject, teacher: subj.teacher, per_week: per,
                          kids: kids, pick: pick, checked_today: todayRolls });
      }
      if (action === 'nb_save') {
        const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 40).map(function (x) {
          return { roll: clip(x && x.roll, 10), child_name: clip(x && x.name, 80), result: String(x && x.result || ''), note: clip(x && x.note, 200) };
        }).filter(function (x) { return x.roll && NB_RESULTS.indexOf(x.result) !== -1; });
        if (!rows.length) return res.json({ error: 'Mark at least one notebook before saving.' });
        const seen = {};
        const uniq = rows.filter(function (x) { const k = x.roll.toLowerCase(); if (seen[k]) return false; seen[k] = 1; return true; });
        // checking the same child again today replaces the earlier mark
        const del = await db('DELETE', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&check_date=eq.' + today +
          '&class_name=eq.' + enc(cls) + '&subject=eq.' + enc(subj.subject) + '&roll=in.(' + uniq.map(function (x) { return '"' + x.roll.replace(/"/g, '') + '"'; }).map(enc).join(',') + ')');
        if (!ok(del)) return res.json({ error: 'Could not save: ' + why(del) + (del.status === 404 ? NB_NEED : '') });
        const ins = await db('POST', '/rest/v1/notebook_checks', uniq.map(function (x) {
          return { school_id: String(school.id), check_date: today, class_name: cls, subject: subj.subject,
                   teacher_app_id: subj.teacher_id, teacher_name: subj.teacher, roll: x.roll, child_name: x.child_name || null,
                   result: x.result, note: x.note || null, checked_by: clip(a.by, 80), checked_by_id: a.by_id };
        }));
        if (!ok(ins)) return res.json({ error: 'Could not save: ' + why(ins) + (ins.status === 404 ? NB_NEED : '') });
        return res.json({ success: true, saved: uniq.length, score: nbScore(uniq) });
      }
    }

    // ── TEACHER'S WEEKLY CHECKLIST (Nov 2026) — principal or office staff (Notebook check tick) ──
    if (action === 'tc_teachers' || action === 'tc_read' || action === 'tc_save') {
      const a = await nbActor(req, body);
      if (a.error) return a.status ? res.status(a.status).json({ error: a.error }) : res.json({ error: a.error });
      const school = a.school;
      const isDate = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); };
      const mondayOf = function (d) { return addDays(d, -((new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7)); };
      const tr = await db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name,classes,access&order=name.asc');
      if (!ok(tr)) return res.json({ error: 'Could not load teachers: ' + why(tr) });
      const teachers = tr.data.filter(function (t) { return (t.classes || []).length && !isOfficeOnly(t); });
      const NEED = ' (Has step13-teacher-weekly.sql been run in Supabase?)';
      if (action === 'tc_teachers') {
        const week = isDate(body.week) ? mondayOf(body.week) : mondayOf(istToday());
        const wr = await db('GET', '/rest/v1/teacher_weekly?school_id=eq.' + enc(school.id) + '&week_start=eq.' + week + '&select=teacher_id,saved_at,saved_by');
        if (!ok(wr)) return res.json({ error: 'Could not load: ' + why(wr) + (wr.status === 404 ? NEED : '') });
        // teachers who submit their day in the Teacher App need no sheet
        const ar = await db('GET', '/rest/v1/teacher_day_reports?school_id=eq.' + enc(school.id) + '&report_date=gte.' + week + '&report_date=lte.' + addDays(week, 5) + '&submitted_at=not.is.null&select=teacher_app_id,report_date');
        const appDays = {}; if (ok(ar)) ar.data.forEach(function (x) { const k = String(x.teacher_app_id); (appDays[k] = appDays[k] || {})[String(x.report_date).slice(0, 10)] = 1; });
        return res.json({ success: true, week: week, teachers: teachers.map(function (t) {
          const s = wr.data.find(function (x) { return String(x.teacher_id) === String(t.id); });
          return { id: String(t.id), name: t.name, saved_at: s ? s.saved_at : null, saved_by: s ? s.saved_by : '',
                   app_days: Object.keys(appDays[String(t.id)] || {}).length };
        }) });
      }
      if (action === 'tc_read') {
        const photo = String(body.photo || '').replace(/^data:image\/\w+;base64,/, '');
        const mt = /^image\/(jpeg|png|webp)$/.test(String(body.media_type || '')) ? body.media_type : 'image/jpeg';
        if (photo.length < 1000) return res.json({ error: 'Please choose a photo of the checklist.' });
        if (photo.length > 6000000) return res.json({ error: 'The photo is too big. Please try again.' });
        const v = await claudeVision(photo, mt, TC_PROMPT);
        if (v.error) return res.json({ error: v.error });
        const j = v.json || {};
        const p = String(j.code || '').split(/\s*[·•|]\s*/).filter(Boolean);
        const short = String(p[1] || '').toLowerCase().replace(/[^0-9a-f]/g, '');
        const t = short ? teachers.find(function (x) { return String(x.id).toLowerCase().indexOf(short) === 0; }) : null;
        const week = isDate(p[2]) ? mondayOf(p[2]) : '';
        const rows = tcCleanRows(j.rows);
        const complaints = (Array.isArray(j.complaints) ? j.complaints : []).slice(0, 12).map(function (c) {
          const q = String(c && c.code || '').split(/\s*[·•|]\s*/);
          return { date: isDate(q[1]) ? q[1] : '', text: clip(c && c.text, 400) };
        }).filter(function (c) { return c.date; });
        if (!rows.length) return res.json({ error: 'No rows of a Teacher\'s Weekly Checklist were found in this photo. Please take it again — the whole sheet, flat, in good light.' });
        return res.json({ success: true, teacher_id: t ? String(t.id) : '', teacher_name: t ? t.name : '', week: week || mondayOf(rows[0].date),
          rows: rows, complaints: complaints, unclear: clip(j.unclear, 300),
          teachers: teachers.map(function (x) { return { id: String(x.id), name: x.name }; }) });
      }
      // tc_save
      const t = teachers.find(function (x) { return String(x.id) === String(body.teacher_id || ''); });
      if (!t) return res.json({ error: 'Choose the teacher this sheet belongs to.' });
      if (!isDate(body.week)) return res.json({ error: 'The week is missing.' });
      const week = mondayOf(body.week);
      const rows = tcCleanRows(body.rows);
      const complaints = (Array.isArray(body.complaints) ? body.complaints : []).slice(0, 12)
        .map(function (c) { return { date: isDate(c && c.date) ? c.date : '', text: clip(c && c.text, 400) }; }).filter(function (c) { return c.date; });
      // a checklist can be two pages (two photos): rows from another page of the same week are kept,
      // the same day + class + subject is replaced by the newest photo
      const old = await db('GET', '/rest/v1/teacher_weekly?school_id=eq.' + enc(school.id) + '&teacher_id=eq.' + enc(String(t.id)) + '&week_start=eq.' + week + '&select=rows,complaints&limit=1');
      if (ok(old) && old.data.length) {
        const key = function (r) { return r.date + '|' + String(r.class_name).toLowerCase() + '|' + String(r.subject).toLowerCase(); };
        const have = {}; rows.forEach(function (r) { have[key(r)] = 1; });
        (old.data[0].rows || []).forEach(function (r) { if (!have[key(r)]) rows.push(r); });
        const cd = {}; complaints.forEach(function (x) { cd[x.date] = 1; });
        (old.data[0].complaints || []).forEach(function (x) { if (!cd[x.date]) complaints.push(x); });
        rows.sort(function (x, y) { return x.date < y.date ? -1 : x.date > y.date ? 1 : 0; });
      }
      const fields = { teacher_name: t.name, rows: rows, complaints: complaints, saved_by: a.by, saved_at: new Date().toISOString() };
      // a sheet uploaded again for the same teacher + week replaces the earlier one
      let w = await db('PATCH', '/rest/v1/teacher_weekly?school_id=eq.' + enc(school.id) + '&teacher_id=eq.' + enc(String(t.id)) + '&week_start=eq.' + week, fields);
      if (ok(w) && !w.data.length) w = await db('POST', '/rest/v1/teacher_weekly', Object.assign({ school_id: String(school.id), teacher_id: String(t.id), week_start: week }, fields));
      if (!ok(w)) return res.json({ error: 'Could not save: ' + why(w) + (w.status === 404 ? NEED : '') });
      return res.json({ success: true, saved: rows.length, teacher_name: t.name, week: week });
    }

    // ───────────── Principal side ─────────────
    const who = verify(req.headers['x-dss-session'], process.env.SUPABASE_SECRET_KEY || '');
    if (!who || (who.role !== 'school_admin' && who.role !== 'super_admin')) {
      return res.status(401).json({ error: 'Only the principal (School Admin login) can do this. Please log in again.' });
    }
    const school = await findSchool(who.role === 'super_admin' ? body.school_id : who.sid);
    if (!school) return res.json({ error: 'School not found for this login.' });

    // ── ONE LOGIN FOR ERP (Nov 2026) ──
    // The School Office (ERP) card asks for a short pass. ERP's /api/teachbot-login checks it with the
    // same shared secret as the homework link (TEACHBOT_LINK_KEY) and opens ERP as this school's owner.
    // The pass names only the ERP school and lasts 2 minutes. Only the principal (School Admin login) gets one.
    if (action === 'erp_pass') {
      const key = process.env.TEACHBOT_LINK_KEY || '';
      if (!key) return res.json({ error: 'TEACHBOT_LINK_KEY is not set in TeachBot\'s Vercel settings.' });
      const erpId = await erpSchoolOf(school);
      if (!erpId) return res.json({ error: 'This school does not have DigiSmart ERP switched on.', no_erp: true });
      const payload = Buffer.from(JSON.stringify({ erp: erpId, exp: Date.now() + 120000, n: crypto.randomBytes(9).toString('hex') })).toString('base64url');
      const sig = crypto.createHmac('sha256', key).update('tb-login.' + payload).digest('base64url');
      return res.json({ success: true, url: 'https://erp.digismartschool.com/teachbot-login.html#pass=' + payload + '.' + sig });
    }

    // ── DIGISMART GROW (Dec 2026) ── same pass as erp_pass (Grow lives in the ERP system);
    // "&app=grow" only tells ERP's teachbot-login.html to send the sign-in on to grow.digismartschool.com.
    if (action === 'grow_pass') {
      const key = process.env.TEACHBOT_LINK_KEY || '';
      if (!key) return res.json({ error: 'TEACHBOT_LINK_KEY is not set in TeachBot\'s Vercel settings.' });
      const erpId = await erpSchoolOf(school);
      if (!erpId) return res.json({ error: 'This school is not linked to DigiSmart Grow.', no_grow: true });
      const payload = Buffer.from(JSON.stringify({ erp: erpId, exp: Date.now() + 120000, n: crypto.randomBytes(9).toString('hex') })).toString('base64url');
      const sig = crypto.createHmac('sha256', key).update('tb-login.' + payload).digest('base64url');
      return res.json({ success: true, url: 'https://erp.digismartschool.com/teachbot-login.html#pass=' + payload + '.' + sig + '&app=grow' });
    }

    // ── ONE LOGIN FOR GLOBAL LANGUAGE MASTER (Nov 2026) ──
    // Same idea as erp_pass: a 2-minute pass naming only the school's GLM code, signed with GLM_LINK_KEY
    // (the same value in TeachBot's and GLM's Vercel settings). GLM's /api/auth (teachbot_pass) checks it.
    if (action === 'glm_pass') {
      const key = process.env.GLM_LINK_KEY || '';
      if (!key) return res.json({ error: 'GLM_LINK_KEY is not set in TeachBot\'s Vercel settings.' });
      const gr = await db('GET', '/rest/v1/schools?id=eq.' + enc(school.id) + '&select=has_glm,glm_code&limit=1');
      const gs = ok(gr) && gr.data.length ? gr.data[0] : null;
      if (!gs || gs.has_glm !== true || !gs.glm_code) return res.json({ error: 'This school does not have Global Language Master switched on.', no_glm: true });
      const payload = Buffer.from(JSON.stringify({ glm: String(gs.glm_code), exp: Date.now() + 120000, n: crypto.randomBytes(9).toString('hex') })).toString('base64url');
      const sig = crypto.createHmac('sha256', key).update('glm-login.' + payload).digest('base64url');
      return res.json({ success: true, url: 'https://learn.digismartschool.com/index.html#tbpass=' + payload + '.' + sig });
    }

    // ── WORK TO STAFF (Oct 2026) — principal side ──
    if (action === 'work_teachers') {
      const r = await db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name&order=name.asc');
      if (!ok(r)) return res.json({ error: 'Could not load teachers: ' + why(r) });
      return res.json({ success: true, school_name: school.name || '', today: istToday(), teachers: r.data });
    }
    if (action === 'work_send') {
      const title = clip(body.title, 200);
      if (!title) return res.json({ error: 'Please type the instruction.' });
      const due = isDate(body.due_date) ? body.due_date : null;
      if (body.due_date && !due) return res.json({ error: 'The finish-by date is not a proper date.' });
      if (due && due < istToday()) return res.json({ error: 'The finish-by date is already over. Please choose today or a later date.' });
      const tr = await db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name');
      if (!ok(tr)) return res.json({ error: 'Could not load teachers: ' + why(tr) });
      const want = Array.isArray(body.teacher_ids) ? body.teacher_ids.map(String) : [];
      const chosen = body.all === true ? tr.data : tr.data.filter(function (x) { return want.indexOf(String(x.id)) !== -1; });
      if (!chosen.length) return res.json({ error: 'Choose at least one teacher (or All teachers).' });
      const batch = crypto.randomUUID();
      const issued = new Date().toISOString();   // issued date: server clock only
      const rows = chosen.map(function (x) {
        return { school_id: String(school.id), batch_id: batch, teacher_app_id: String(x.id), teacher_name: x.name,
                 title: title, details: clip(body.details, 1000) || null, due_date: due, issued_at: issued, status: 'pending' };
      });
      const w = await db('POST', '/rest/v1/staff_work', rows);
      if (!ok(w)) return res.json({ error: 'Could not send the work: ' + why(w) + (w.status === 404 ? ' (Has step9-staff-work.sql been run in Supabase?)' : '') });
      return res.json({ success: true, batch_id: batch, sent_to: chosen.length });
    }
    if (action === 'work_list') {
      const since = new Date(Date.now() - 120 * 86400000).toISOString();
      const sel = '&select=id,batch_id,teacher_app_id,teacher_name,title,details,issued_at,due_date,status,done_at,done_note,reopened_at,reopen_note,reopen_count';
      const [ar, pr] = await Promise.all([
        db('GET', '/rest/v1/staff_work?school_id=eq.' + enc(school.id) + '&issued_at=gte.' + enc(since) + sel + '&order=issued_at.desc&limit=2000'),
        db('GET', '/rest/v1/staff_work?school_id=eq.' + enc(school.id) + '&status=eq.pending&issued_at=lt.' + enc(since) + sel + '&order=issued_at.desc&limit=1000')
      ]);
      if (!ok(ar)) return res.json({ error: 'Could not load the work list: ' + why(ar) + (ar.status === 404 ? ' (Has step9-staff-work.sql been run in Supabase?)' : '') });
      return res.json({ success: true, today: istToday(), rows: ar.data.concat(ok(pr) ? pr.data : []) });
    }
    if (action === 'work_reopen') {
      const id = clip(body.id, 60);
      const w = await db('PATCH', '/rest/v1/staff_work?id=eq.' + enc(id) + '&school_id=eq.' + enc(school.id) + '&status=eq.done',
        { status: 'pending', done_at: null, done_note: null, reopened_at: new Date().toISOString(), reopen_note: clip(body.note, 300) || null });
      if (!ok(w)) return res.json({ error: 'Could not send it back: ' + why(w) });
      if (!w.data || !w.data[0]) return res.json({ error: 'This work is not marked Done, so there is nothing to send back.' });
      // count how many times it was sent back
      await db('PATCH', '/rest/v1/staff_work?id=eq.' + enc(id) + '&school_id=eq.' + enc(school.id),
        { reopen_count: (parseInt(w.data[0].reopen_count, 10) || 0) + 1 });
      return res.json({ success: true });
    }
    if (action === 'work_delete') {
      const b = clip(body.batch_id, 60);
      if (!b) return res.json({ error: 'Which instruction? Please try again.' });
      const w = await db('DELETE', '/rest/v1/staff_work?batch_id=eq.' + enc(b) + '&school_id=eq.' + enc(school.id));
      if (!ok(w)) return res.json({ error: 'Could not remove it: ' + why(w) });
      return res.json({ success: true, removed: (w.data || []).length });
    }

    // ── Nov 2026: teachers' appraisal (weekly checklist + homework sheet + notebook check + class quiz) — principal only ──
    if (action === 'tc_scores') {
      const isD = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); };
      const to = isD(body.to) ? body.to : istToday();
      const from = isD(body.from) ? body.from : to.slice(0, 8) + '01';
      const r = await tcAppraisal(school, from, to);
      if (r.error) return res.json({ error: r.error });
      return res.json(Object.assign({ success: true }, r));
    }

    // ── Nov 2026: Daily Check Sheet — each class's roll numbers (ERP, else the Student Diary) ──
    if (action === 'class_rolls') {
      const list = (Array.isArray(body.classes) ? body.classes : []).map(function (x) { return clip(x, 30); }).filter(Boolean).slice(0, 40);
      const out = {}, names = {};   // names: in the same order — the sheet numbers children 1, 2, 3… (Nov 2026)
      await Promise.all(list.map(function (cls) {
        return nbKids(school, cls).then(function (k) { out[cls] = (k || []).map(function (x) { return String(x.roll); }); names[cls] = (k || []).map(function (x) { return String(x.name || x.roll || ''); }); })
          .catch(function () { out[cls] = []; names[cls] = []; });
      }));
      return res.json({ success: true, rolls: out, names: names, school_name: school.name || '' });
    }

    if (action === 'list') {
      const r = await db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&select=*&order=name.asc');
      if (!ok(r)) return res.json({ error: 'Could not load teachers: ' + why(r) + (r.status === 404 ? ' (Has step1-teacher-app.sql been run in Supabase?)' : '') });
      return res.json({ success: true, teachers: r.data.map(forPrincipal) });
    }

    if (action === 'save') {
      const name = clip(body.name, 80);
      if (!name) return res.json({ error: 'Please type the teacher\'s name.' });
      const access = cleanAccess(body.access);
      if (!access.length) return res.json({ error: 'Tick at least one thing this teacher can see.' });
      const fields = { name: name, phone: clip(body.phone, 20), access: access, classes: cleanClasses(body.classes),
                       updated_at: new Date().toISOString() };
      if (Object.prototype.hasOwnProperty.call(body, 'active')) fields.active = !!body.active;
      if (Object.prototype.hasOwnProperty.call(body, 'erp_name')) fields.erp_name = clip(body.erp_name, 120);
      if (body.id) {
        const t = await teacherOfSchool(body.id, school);
        if (!t) return res.json({ error: 'Teacher not found in your school.' });
        const r = await db('PATCH', '/rest/v1/teacher_app?id=eq.' + enc(t.id) + '&school_id=eq.' + enc(school.id), fields);
        if (!ok(r)) return res.json({ error: 'Could not save: ' + why(r) + (/erp_name/.test(why(r)) ? ' (Please run step7-staff-timetable.sql in Supabase.)' : '') });
        return res.json({ success: true, teacher: forPrincipal(r.data[0]) });
      }
      fields.school_id = school.id;
      fields.link_code = newLinkCode();
      const r = await db('POST', '/rest/v1/teacher_app', fields);
      if (!ok(r)) return res.json({ error: 'Could not add the teacher: ' + why(r) + (/erp_name/.test(why(r)) ? ' (Please run step7-staff-timetable.sql in Supabase.)' : '') });
      return res.json({ success: true, teacher: forPrincipal(r.data[0]) });
    }

    if (action === 'set_pin') {
      const t = await teacherOfSchool(body.id, school);
      if (!t) return res.json({ error: 'Teacher not found in your school.' });
      let pin = String(body.pin || '').trim();
      if (pin && !/^\d{4}$/.test(pin)) return res.json({ error: 'The PIN must be exactly 4 digits.' });
      if (!pin) pin = String(crypto.randomInt(0, 10000)).padStart(4, '0');
      const salt = crypto.randomBytes(12).toString('hex');
      const r = await db('PATCH', '/rest/v1/teacher_app?id=eq.' + enc(t.id) + '&school_id=eq.' + enc(school.id), {
        pin_hash: hashPin(pin, salt), pin_salt: salt, pin_set_at: new Date().toISOString(),
        pin_fails: 0, locked_until: null, updated_at: new Date().toISOString()
      });
      if (!ok(r)) return res.json({ error: 'Could not save the PIN: ' + why(r) });
      return res.json({ success: true, pin: pin });
    }

    if (action === 'new_link') {
      const t = await teacherOfSchool(body.id, school);
      if (!t) return res.json({ error: 'Teacher not found in your school.' });
      const code = newLinkCode();
      const r = await db('PATCH', '/rest/v1/teacher_app?id=eq.' + enc(t.id) + '&school_id=eq.' + enc(school.id), { link_code: code, updated_at: new Date().toISOString() });
      if (!ok(r)) return res.json({ error: 'Could not make a new link: ' + why(r) });
      return res.json({ success: true, link_code: code });
    }

    if (action === 'remove') {
      const t = await teacherOfSchool(body.id, school);
      if (!t) return res.json({ error: 'Teacher not found in your school.' });
      const r = await db('DELETE', '/rest/v1/teacher_app?id=eq.' + enc(t.id) + '&school_id=eq.' + enc(school.id));
      if (!ok(r)) return res.json({ error: 'Could not remove: ' + why(r) });
      return res.json({ success: true });
    }

    // ── ACADEMIC CONTROL (Step 3): the principal's Live School screen ──
    if (action === 'get_settings') {
      return res.json({ success: true, deadline: await readDeadline(school), tomorrow_at: await readTomorrowAt(school), hw_check_by: await readHwCheckBy(school) });
    }
    // Oct 2026: save only the "check yesterday's homework by" time ('' switches it off)
    if (action === 'save_settings' && Object.prototype.hasOwnProperty.call(body, 'hw_check_by') && !body.deadline) {
      const hb = String(body.hw_check_by || '');
      if (hb && (!/^\d{2}:\d{2}$/.test(hb) || hb < '07:00' || hb > '18:00')) return res.json({ error: 'Choose a time between 7:00 AM and 6:00 PM.' });
      const now = new Date().toISOString();
      const e = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=school_id&limit=1');
      if (!ok(e)) return res.json({ error: 'Could not read the settings: ' + why(e) });
      const w = e.data.length
        ? await db('PATCH', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id), { hw_check_by: hb || null, updated_at: now })
        : await db('POST', '/rest/v1/teacher_app_settings', { school_id: school.id, deadline: await readDeadline(school), hw_check_by: hb || null, updated_at: now });
      if (!ok(w)) return res.json({ error: 'Could not save the time: ' + why(w) + (/hw_check_by/.test(why(w)) ? ' (Please run step9-homework-check-time.sql in Supabase.)' : '') });
      return res.json({ success: true, hw_check_by: hb });
    }
    // Oct 2026: save only the "tomorrow's portion" time
    if (action === 'save_settings' && Object.prototype.hasOwnProperty.call(body, 'tomorrow_at') && !body.deadline) {
      const ta = String(body.tomorrow_at || '');
      if (!/^\d{2}:\d{2}$/.test(ta) || ta < '06:00' || ta > '22:00') return res.json({ error: 'Choose a time between 6:00 AM and 10:00 PM.' });
      const sqlHint = ' (Please run step8-tomorrow-portion.sql in Supabase.)';
      const now = new Date().toISOString();
      const e = await db('GET', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id) + '&select=school_id&limit=1');
      if (!ok(e)) return res.json({ error: 'Could not read the settings: ' + why(e) });
      const w = e.data.length
        ? await db('PATCH', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id), { tomorrow_at: ta, updated_at: now })
        : await db('POST', '/rest/v1/teacher_app_settings', { school_id: school.id, deadline: await readDeadline(school), tomorrow_at: ta, updated_at: now });
      if (!ok(w)) return res.json({ error: 'Could not save the time: ' + why(w) + (/tomorrow_at/.test(why(w)) ? sqlHint : '') });
      return res.json({ success: true, tomorrow_at: ta });
    }
    if (action === 'save_settings') {
      const dl = String(body.deadline || '');
      if (!/^\d{2}:\d{2}$/.test(dl) || dl < '10:00' || dl > '21:00') return res.json({ error: 'Choose a deadline between 10:00 AM and 9:00 PM.' });
      const r = await db('POST', '/rest/v1/teacher_app_settings?on_conflict=school_id',
                         { school_id: school.id, deadline: dl, updated_at: new Date().toISOString() });
      // (POST with on_conflict needs "merge-duplicates"; fall back to PATCH if the row exists)
      if (!ok(r)) {
        const p = await db('PATCH', '/rest/v1/teacher_app_settings?school_id=eq.' + enc(school.id), { deadline: dl, updated_at: new Date().toISOString() });
        if (!ok(p) || !p.data.length) return res.json({ error: 'Could not save the deadline: ' + why(r) + (r.status === 404 ? ' (Has step2-teacher-day.sql been run in Supabase?)' : '') });
      }
      return res.json({ success: true, deadline: dl });
    }

    if (action === 'live') {
      const day = isDate(body.date) ? body.date : istToday();
      const isToday = day === istToday();
      // Nov 2026 (speed): every read below starts at the same time instead of one after another.
      // The answers are the same; only the waiting is shorter.
      const nmonth = day.slice(0, 7);
      const early = {
        deadline: readDeadline(school), hwCheckBy: readHwCheckBy(school), tomorrowAt: readTomorrowAt(school),
        wt: db('GET', '/rest/v1/homework_plan?school_id=eq.' + enc(school.id) + '&hw_date=eq.' + day +
          '&entry_type=in.(homework,classwork)&status=in.(waiting,added)&select=id,entry_type,class_name,subject,homework,status,sent_at,teacher_name&order=class_name.asc'),
        pr2: db('GET', '/rest/v1/homework_plan?school_id=eq.' + enc(school.id) + '&entry_type=eq.homework&status=eq.added&hw_date=gte.' +
          addDays(day, -7) + '&hw_date=lt.' + day + '&select=id,class_name,subject,hw_date'),
        nr: Promise.resolve(db('GET', '/rest/v1/notebook_checks?school_id=eq.' + enc(school.id) + '&result=eq.not_corrected&check_date=gte.' + nmonth +
          '-01&check_date=lte.' + day + '&select=teacher_name,class_name,subject,roll,check_date&order=check_date.desc&limit=2000')).catch(function () { return { status: 0, data: [] }; })
      };
      const five = Promise.all([
        db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name,classes,access'),
        db('GET', '/rest/v1/term_plans?school_id=eq.' + enc(school.id) + '&status=neq.returned&select=id,class_name,subject,term,status,teacher_name,rows'),
        db('GET', '/rest/v1/homework_plan?school_id=eq.' + enc(school.id) + '&entry_type=eq.homework&status=neq.returned&hw_date=eq.' + day + '&select=id,class_name,subject,homework,status'),
        db('GET', '/rest/v1/teacher_day_reports?school_id=eq.' + enc(school.id) + '&report_date=eq.' + day + '&select=*'),
        db('GET', '/rest/v1/teacher_day_reports?school_id=eq.' + enc(school.id) + '&report_date=gte.' + addDays(day, -7) +
                  '&report_date=lte.' + day + '&select=teacher_name,report_date,hw_checks')
      ]);
      const deadline = await early.deadline;
      const pastDeadline = !isToday || istTime() > deadline;

      const wt = await early.wt;
      const [tr, pr, hr, rr, wr] = await five;
      for (const x of [tr, pr, hr, rr, wr]) {
        if (!ok(x)) return res.json({ error: 'Could not load: ' + why(x) + (x.status === 404 ? ' (Have the step 1 and step 2 SQL files been run in Supabase?)' : '') });
      }
      const teachers = tr.data, plans = pr.data, hwToday = hr.data, reports = rr.data, week = wr.data;
      const low = function (s) { return String(s || '').toLowerCase(); };
      const teacherFor = function (cls, sub) {
        const t = teachers.find(function (t) { return (t.classes || []).some(function (c) { return c.class_name === cls && low(c.subject) === low(sub); }); });
        return t ? t.name : '';
      };
      const reportOf = {};
      reports.forEach(function (r) { reportOf[r.teacher_app_id] = r; });
      // what each lesson was marked as today: "planId|index" → item
      const marked = {};
      reports.forEach(function (r) { (r.items || []).forEach(function (x) { if (x.status) marked[x.plan_id + '|' + x.index] = Object.assign({ teacher: r.teacher_name }, x); }); });

      // ── one entry per class + subject that has a term plan ──
      const subjects = [];
      plans.forEach(function (p) {
        const rows = Array.isArray(p.rows) ? p.rows : [];
        const total = rows.length, done = rows.filter(function (x) { return x && x.done; }).length;
        const dueBy = rows.filter(function (x) { return x && x.date && x.date <= day; }).length;
        const behind = rows.filter(function (x) { return x && x.date && x.date < day && !x.done; }).length;
        const todays = [];
        rows.forEach(function (x, i) {
          if (x && x.date === day) {
            const m = marked[p.id + '|' + i];
            todays.push({ chapter: x.chapter || '', teach: x.teach || '', activity: x.class_act || '',
                          state: m ? m.status : (x.done ? 'done' : ''), reason: m ? (m.reason || '') : '',
                          // Oct 2026: for the new Academic Control page (period-by-period view)
                          period: x.period || '', pages: x.pages || '', type: x.type || '', room: x.room || '', homework: x.homework || '' });
          }
        });
        subjects.push({ class_name: p.class_name, subject: p.subject, term: p.term, plan_status: p.status,
                        teacher: teacherFor(p.class_name, p.subject) || p.teacher_name || '',
                        total: total, done: done, due: dueBy, behind: behind, today: todays,
                        hw: hwToday.filter(function (h) { return h.class_name === p.class_name && low(h.subject) === low(p.subject); })
                                   .map(function (h) { return { text: h.homework, status: h.status }; }) });
      });
      subjects.forEach(function (s) {
        const notToday = s.today.some(function (x) { return x.state === 'not'; });
        s.level = s.behind >= 3 ? 'bad' : (s.behind >= 1 || notToday) ? 'slow' : 'ok';
        // Nov 2026: Reading / Writing Practice periods are allotted by the principal and never reach a teacher's
        // My Day, so nobody ticks them — never count them as behind, and leave them out of the lesson counts
        if (/(Reading|Writing) Practice$/i.test(String(s.subject || ''))) { s.practice = true; s.behind = 0; s.level = 'ok'; }
      });

      // ── needs attention ──
      const flags = [];
      // 1. teachers who have not submitted after the deadline
      teachers.forEach(function (t) {
        if ((t.access || []).indexOf('submit_day') === -1) return;
        const r = reportOf[t.id];
        if (!(r && r.submitted_at) && pastDeadline) {
          flags.push({ level: 'bad', kind: 'Not submitted', title: t.name + ' has not submitted ' + (isToday ? 'today' : 'that day'),
                       detail: 'Deadline was ' + t12(deadline) + '. Parents of those classes are waiting for the day\'s update.' });
        } else if (r && r.late) {
          flags.push({ level: 'slow', kind: 'Late', title: t.name + ' submitted after the deadline',
                       detail: 'Submitted at ' + t12(new Date(new Date(r.submitted_at).getTime() + 5.5 * 3600e3).toISOString().slice(11, 16)) + ' (deadline ' + t12(deadline) + ').' });
        }
      });
      // 2. classes behind the term plan
      subjects.filter(function (s) { return s.behind >= 3; }).sort(function (a, b) { return b.behind - a.behind; }).forEach(function (s) {
        flags.push({ level: 'bad', kind: 'Behind', title: s.class_name + ' ' + s.subject + ' is ' + s.behind + ' lessons behind the Lesson Planner',
                     detail: (s.teacher ? s.teacher + ' · ' : '') + s.done + ' of ' + s.total + ' lessons done. Consider an extra period or merging two lessons.' });
      });
      // 3. lessons marked Not done today
      Object.keys(marked).forEach(function (k) {
        const m = marked[k];
        if (m.status !== 'not') return;
        flags.push({ level: 'slow', kind: 'Not done', title: m.class_name + ' ' + m.subject + ' — ' + (m.chapter || 'lesson') + ' marked Not done',
                     detail: (m.teacher ? m.teacher + ': ' : '') + (m.reason || 'no reason given') + '. It stays on the teacher\'s Today screen until it is done.' });
      });
      // 4. homework not corrected (from the checks saved on this day)
      reports.forEach(function (r) {
        (r.hw_checks || []).forEach(function (c) {
          if (c.corrected === 'no' || c.corrected === 'some') {
            flags.push({ level: c.corrected === 'no' ? 'bad' : 'slow', kind: 'Homework',
                         title: c.class_name + ' ' + c.subject + ' — homework ' + (c.corrected === 'no' ? 'not corrected' : 'only partly corrected'),
                         detail: (r.teacher_name || '') + (c.homework ? ' · "' + c.homework.slice(0, 80) + '"' : '') });
          }
        });
      });
      // 5. children who missed homework 3 or more times in the last 7 days
      const miss = {};
      week.forEach(function (r) {
        (r.hw_checks || []).forEach(function (c) {
          (c.missing || []).forEach(function (roll) {
            const k = c.class_name + '|' + roll;
            miss[k] = miss[k] || { class_name: c.class_name, roll: roll, n: 0, subjects: {} };
            miss[k].n++; miss[k].subjects[c.subject] = 1;
          });
        });
      });
      Object.keys(miss).map(function (k) { return miss[k]; }).filter(function (m) { return m.n >= 3; })
        .sort(function (a, b) { return b.n - a.n; }).forEach(function (m) {
          flags.push({ level: 'slow', kind: 'Students', title: m.class_name + ' roll ' + m.roll + ' missed homework ' + m.n + ' times this week',
                       detail: 'Subjects: ' + Object.keys(m.subjects).join(', ') + '. Consider telling the parent.' });
        });
      // 6. children to watch
      reports.forEach(function (r) {
        if (r.watch) flags.push({ level: 'info', kind: 'Watch', title: 'Children to watch — ' + (r.teacher_name || ''), detail: r.watch });
      });
      const order = { bad: 0, slow: 1, info: 2 };
      flags.sort(function (a, b) { return order[a.level] - order[b.level]; });

      // ── teachers' day ──
      // Nov 2026: office staff (Notebook check only) are not teachers here
      const tday = teachers.filter(function (t) { return !isOfficeOnly(t); }).map(function (t) {
        const r = reportOf[t.id];
        const items = r ? (r.items || []) : [];
        return { id: t.id, name: t.name, submitted_at: r && r.submitted_at ? r.submitted_at : null, late: !!(r && r.late),
                 done: items.filter(function (x) { return x.status === 'done'; }).length,
                 not: items.filter(function (x) { return x.status === 'not'; }).length,
                 items: items, hw_checks: r ? (r.hw_checks || []) : [], watch: r ? (r.watch || '') : '',
                 state: r && r.submitted_at ? (r.late ? 'late' : 'ok') : (pastDeadline ? 'missing' : 'waiting'),
                 // Nov 2026: for the Teachers cards — her classes, what she answered for "homework given",
                 // and today's approved homework of her classes (what she should have given)
                 access: t.access || [], classes: t.classes || [], hw_given: r ? (r.hw_given || []) : [],
                 hw_give: hwToday.filter(function (h) {
                   const HG = { maths: 'mathematics', math: 'mathematics', 'social science': 'social', sst: 'social', 'social studies': 'social' };
                   const hg = function (x) { x = low(x).trim(); return HG[x] || x; };
                   return h.status === 'added' && (t.classes || []).some(function (c) { return c.class_name === h.class_name && hg(c.subject) === hg(h.subject); });
                 }).map(function (h) { return { id: h.id, class_name: h.class_name, subject: h.subject }; }) };
      });

      // ── Oct 2026: homework check — the last school day's homework each teacher must check today ──
      const hwCheckBy = await early.hwCheckBy;
      const pastCheck = !!hwCheckBy && (!isToday || istTime() >= hwCheckBy);
      const HK = { maths: 'mathematics', math: 'mathematics', 'social science': 'social', sst: 'social', 'social studies': 'social' };
      const hk = function (x) { x = low(x).trim(); return HK[x] || x; };
      const pr2 = await early.pr2;
      const prevHw = ok(pr2) ? pr2.data : [];
      tday.forEach(function (td) {
        const t = teachers.find(function (x) { return x.id === td.id; }) || {};
        if ((t.access || []).indexOf('hw_check') === -1) return;
        const mineHw = prevHw.filter(function (h) { return (t.classes || []).some(function (c) { return c.class_name === h.class_name && hk(c.subject) === hk(h.subject); }); });
        const last = mineHw.reduce(function (m, h) { return h.hw_date > m ? h.hw_date : m; }, '');
        const due = mineHw.filter(function (h) { return h.hw_date === last; });
        const done = td.hw_checks.filter(function (c) { return c.corrected; });
        const isDone = function (h) { return done.some(function (c) { return c.hw_id === h.id || (c.class_name === h.class_name && hk(c.subject) === hk(h.subject)); }); };
        const missing = due.filter(function (h) { return !isDone(h); });
        const times = done.map(function (c) { return c.at || ''; }).filter(Boolean).sort();
        const lateOnes = hwCheckBy ? done.filter(function (c) { return c.at && c.at > hwCheckBy; }) : [];
        td.hw_due = due.length; td.hw_checked = due.length - missing.length;
        td.hw_first_at = times[0] || ''; td.hw_last_at = times[times.length - 1] || '';
        td.hw_missing = missing.map(function (h) { return h.class_name + ' ' + h.subject; });
        td.hw_late = lateOnes.length > 0;
        if (pastCheck && missing.length) {
          flags.push({ level: 'bad', kind: 'HW not checked', title: td.name + ' has not checked ' + (missing.length > 1 ? missing.length + ' homework' : 'the homework') + ' from ' + (function (d) { const x = new Date(d + 'T00:00:00Z'); return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][x.getUTCDay()] + ' ' + x.getUTCDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][x.getUTCMonth()]; })(last),
                       detail: td.hw_missing.join(', ') + '. Check time was ' + t12(hwCheckBy) + '.' });
        } else if (lateOnes.length) {
          flags.push({ level: 'slow', kind: 'HW checked late', title: td.name + ' checked homework late',
                       detail: lateOnes.map(function (c) { return c.class_name + ' ' + c.subject + ' at ' + t12(c.at); }).join(', ') + ' (check time ' + t12(hwCheckBy) + ').' });
        }
      });
      const lessonsToday = subjects.reduce(function (n, s) { return s.practice ? n : n + s.today.length; }, 0);
      const lessonsDone = subjects.reduce(function (n, s) { return s.practice ? n : n + s.today.filter(function (x) { return x.state === 'done'; }).length; }, 0);
      const submitTeachers = teachers.filter(function (t) { return (t.access || []).indexOf('submit_day') !== -1; });
      // Step 4: today's parent update — class work and homework waiting for the principal, and what is already approved
      const parentUpdate = ok(wt) ? wt.data.map(function (x) {
        return { id: x.id, type: x.entry_type, class_name: x.class_name, subject: x.subject, text: x.homework,
                 status: x.status, sent: !!x.sent_at, teacher: x.teacher_name || '' };
      }) : [];
      const waitingN = parentUpdate.filter(function (x) { return x.status === 'waiting'; }).length;
      // Nov 2026: Notebook check — a teacher with 2 or more notebooks found Not corrected this month
      try {
        const nr = await early.nr;
        if (ok(nr)) {
          const nb = {};
          nr.data.forEach(function (x) { const k = x.teacher_name || 'No teacher set'; (nb[k] = nb[k] || []).push(x); });
          Object.keys(nb).forEach(function (k) {
            if (nb[k].length < 2) return;
            flags.push({ level: 'bad', kind: 'Notebooks', title: k + ': ' + nb[k].length + ' notebooks found not corrected this month',
              detail: nb[k].slice(0, 6).map(function (x) { return x.class_name + ' ' + x.subject + ' · roll ' + x.roll + ' (' + x.check_date.slice(8, 10) + '/' + x.check_date.slice(5, 7) + ')'; }).join('\n') +
                (nb[k].length > 6 ? '\n…and ' + (nb[k].length - 6) + ' more. See the Notebook check tab.' : '') });
          });
        }
      } catch (e) { /* Notebook check not set up yet: nothing to add */ }
      if (waitingN) flags.push({ level: 'slow', kind: 'Approve', title: waitingN + ' class work / homework waiting for your approval',
        detail: 'Approve them in "Today\'s parent update" below so parents get them at 4 PM.' });
      flags.sort(function (a, b) { return order[a.level] - order[b.level]; });
      return res.json({ success: true, date: day, is_today: isToday, deadline: deadline, past_deadline: pastDeadline,
        tomorrow_at: await early.tomorrowAt, hw_check_by: hwCheckBy,
        parent_update: parentUpdate, parent_update_error: ok(wt) ? '' : 'Could not read class work: ' + why(wt),
        stats: { lessons_today: lessonsToday, lessons_done: lessonsDone, homework_today: hwToday.length,
                 submitted: submitTeachers.filter(function (t) { return reportOf[t.id] && reportOf[t.id].submitted_at; }).length,
                 teachers: submitTeachers.length,
                 needs_action: flags.filter(function (f) { return f.level === 'bad'; }).length },
        flags: flags, subjects: subjects, teachers: tday });
    }

    // ── LESSON STAGE (Oct 2026) — for Academic Control's "Lesson stage" tab ──
    // Where each class + subject is inside its lesson, without the principal reading the Term Plan.
    // Nothing extra for teachers: the stage comes from the Term Planner's period types and the
    // Done ticks teachers already give in My Day:
    //   teach / teachbot / read → Taking lesson · classwork → Class work · activity → Activities ·
    //   hwday / practice / worksheet / catchup / revision → Revision + class work · test → Class test ·
    //   every period of the lesson done → Completed
    // Proof (step 3): the Class Quiz saved in Class Insights for that lesson (answer cards = % right,
    // otherwise the Most / Half / Few tap). Read from storage, nothing new is saved here.
    //   stages { date? } → { subjects:[ { class_name, subject, teacher, typed, total, done, behind, level,
    //                        cur:{ n, chapter, stage, stages, activities, quiz, teach, pages },
    //                        plan:{ n, chapter, stage, date }, lessons:[ { n, chapter, stage, quiz } ] } ] }
    if (action === 'stages') {
      const day = isDate(body.date) ? body.date : istToday();
      const [tr, pr] = await Promise.all([
        db('GET', '/rest/v1/teacher_app?school_id=eq.' + enc(school.id) + '&active=eq.true&select=id,name,classes'),
        db('GET', '/rest/v1/term_plans?school_id=eq.' + enc(school.id) + '&status=neq.returned&select=id,class_name,subject,term,status,teacher_name,rows&order=updated_at.desc')
      ]);
      if (!ok(tr) || !ok(pr)) return res.json({ error: 'Could not load the lesson plans: ' + why(ok(tr) ? pr : tr) });
      const low = function (s) { return String(s || '').toLowerCase(); };
      const SKS = { maths: 'mathematics', math: 'mathematics', 'social science': 'social', sst: 'social', 'social studies': 'social', evs: 'evs' };
      const sk = function (x) { x = low(x).trim(); return SKS[x] || x; };
      const sameSub = function (a, b) { a = sk(a); b = sk(b); return a === b || (a.length >= 3 && b.length >= 3 && (a.indexOf(b) === 0 || b.indexOf(a) === 0)); };
      const sameCls = function (a, b) { return low(a).replace(/[^a-z0-9]/g, '') === low(b).replace(/[^a-z0-9]/g, ''); };
      const teacherFor = function (cls, sub) {
        const t = tr.data.find(function (t) { return (t.classes || []).some(function (c) { return c.class_name === cls && low(c.subject) === low(sub); }); });
        return t ? t.name : '';
      };

      // ── the school's Class Quiz records (newest first) ──
      const quizzes = [];
      const folders = [String(school.school_code || ''), String(school.id || '')]
        .map(function (s) { return s.replace(/[^A-Za-z0-9_-]/g, '').substring(0, 64); })
        .filter(function (s, i, a) { return s && a.indexOf(s) === i; });
      for (const f of folders) {
        const lr = await db('POST', '/storage/v1/object/list/lesson-audio',
                            { prefix: 'class-quiz/s-' + f + '/', limit: 80, sortBy: { column: 'name', order: 'desc' } });
        const names = ok(lr) && Array.isArray(lr.data) ? lr.data.map(function (x) { return x && x.name ? String(x.name) : ''; })
          .filter(function (n) { return /\.json$/.test(n); }).slice(0, 80) : [];
        const got = await Promise.all(names.map(function (n) {
          return db('GET', '/storage/v1/object/lesson-audio/class-quiz/s-' + f + '/' + enc(n));
        }));
        got.forEach(function (g) { if (ok(g) && g.data && Array.isArray(g.data.results)) quizzes.push(g.data); });
      }
      quizzes.sort(function (a, b) { return String(b.ts || '') < String(a.ts || '') ? -1 : 1; });
      // does a quiz's topic belong to this chapter? (book titles are written differently in each place)
      const STOP = ['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for', 'is', 'chapter', 'lesson', 'unit', 'part', 'term'];
      const words = function (s) { return low(s).replace(/[^a-z0-9஀-௿ऀ-ॿ ]/g, ' ').split(/\s+/).filter(function (w) { return w.length > 1 && STOP.indexOf(w) === -1 && !/^\d+$/.test(w); }); };
      const sameChap = function (topic, chapter) {
        const a = words(topic), b = words(chapter);
        if (!a.length || !b.length) return false;
        const hit = b.filter(function (w) { return a.indexOf(w) !== -1; }).length;
        return hit / Math.min(a.length, b.length) >= 0.6;
      };
      const quizFor = function (cls, sub, chapter) {
        const q = quizzes.find(function (r) { return sameCls(r.cls, cls) && sameSub(r.subject, sub) && sameChap(r.topic, chapter); });
        if (!q) return null;
        let right = 0, seen = 0, rsum = 0, rn = 0;
        (q.results || []).forEach(function (x) {
          if (x.cards && x.correct) Object.keys(x.cards).forEach(function (k) { seen++; if (x.cards[k] === x.correct) right++; });
          if (x.rating) { rsum += x.rating; rn++; }
        });
        const avg = rn ? rsum / rn : 0;
        return { date: String(q.ts || '').slice(0, 10), topic: clip(q.topic, 140),
                 pct: seen ? Math.round(right * 100 / seen) : null, cards: seen,
                 rating: avg >= 2.5 ? 'most' : avg >= 1.75 ? 'half' : avg ? 'few' : '',
                 questions: (q.results || []).slice(0, 3).map(function (x) { return { q: clip(x.q, 220), a: clip(x.a, 220) }; }) };
      };

      const STAGE_OF = { teach: 'lesson', teachbot: 'lesson', read: 'lesson', classwork: 'classwork', activity: 'activity',
                         hwday: 'revision', practice: 'revision', worksheet: 'revision', catchup: 'revision', revision: 'revision', test: 'test' };
      const ORDER = ['lesson', 'classwork', 'activity', 'revision', 'test', 'completed'];
      const out = [];
      const seenPlan = {};
      pr.data.forEach(function (p) {
        if (/(Reading|Writing) Practice$|Spoken English|Handwriting/i.test(String(p.subject || ''))) return;
        const key = p.class_name + '|' + low(p.subject) + '|' + low(p.term);
        if (seenPlan[key]) return;            // newest plan of a class + subject + term only
        seenPlan[key] = 1;
        const all = Array.isArray(p.rows) ? p.rows : [];
        const typed = all.some(function (r) { return r && r.type && STAGE_OF[r.type]; });
        // rows that belong to a lesson stage, grouped by chapter in plan order
        const chaps = [];
        let last = null;
        all.forEach(function (r) {
          if (!r) return;
          if (r.type === 'speaking' || r.type === 'writing') return;
          const stage = STAGE_OF[r.type] || (typed ? '' : 'lesson');
          if (!stage) return;
          const name = String(r.chapter || '').trim();
          if (name && (!last || low(last.chapter) !== low(name))) {
            last = chaps.find(function (c) { return low(c.chapter) === low(name); }) || null;
            if (!last) { last = { chapter: name, rows: [] }; chaps.push(last); }
          }
          if (!last) { last = { chapter: 'Lesson', rows: [] }; chaps.push(last); }
          last.rows.push({ stage: stage, date: r.date || '', done: !!r.done, type: r.type || '', teach: r.teach || '', pages: r.pages || '',
                           class_act: r.class_act || '', home_act: r.home_act || '', ground_act: r.ground_act || '' });
        });
        if (!chaps.length) return;
        const rowsAll = [];
        chaps.forEach(function (c, ci) { c.rows.forEach(function (r) { rowsAll.push(Object.assign({ ci: ci }, r)); }); });
        const total = rowsAll.length, done = rowsAll.filter(function (r) { return r.done; }).length;
        const behind = rowsAll.filter(function (r) { return r.date && r.date < day && !r.done; }).length;

        // a lesson's stage as the class really is: the first period not done AFTER the last one done
        // (a period left undone before that was skipped — e.g. an activity — and shows as missed)
        const actualOf = function (c) {
          let lastDone = -1;
          c.rows.forEach(function (r, i) { if (r.done) lastDone = i; });
          if (lastDone === -1) return c.rows[0].date && c.rows[0].date <= day ? c.rows[0].stage : 'notstarted';
          const next = c.rows.find(function (r, i) { return i > lastDone && !r.done; });
          return next ? next.stage : 'completed';
        };
        const stagesOf = function (c) {
          const s = {};
          ['lesson', 'classwork', 'activity', 'revision', 'test'].forEach(function (k) {
            const rs = c.rows.filter(function (r) { return r.stage === k; });
            s[k] = { n: rs.length, done: rs.filter(function (r) { return r.done; }).length,
                     overdue: rs.filter(function (r) { return !r.done && r.date && r.date < day; }).length };
          });
          return s;
        };
        // the class's current lesson
        // (the lesson of the first period not done after the last period done anywhere in the plan)
        let gLast = -1;
        rowsAll.forEach(function (r, i) { if (r.done) gLast = i; });
        const gNext = rowsAll.find(function (r, i) { return i > gLast && !r.done; });
        const curI = gLast === -1 ? 0 : gNext ? gNext.ci : rowsAll[gLast].ci;
        // where the Term Plan says the class should be today
        let planRow = null;
        rowsAll.forEach(function (r) { if (r.date && r.date <= day && (!planRow || r.date >= planRow.date)) planRow = r; });
        let plan = null;
        if (planRow) {
          const pc = chaps[planRow.ci];
          const chapRows = rowsAll.filter(function (r) { return r.ci === planRow.ci; });
          const finished = planRow === chapRows[chapRows.length - 1] && planRow.date < day;
          plan = { n: planRow.ci + 1, chapter: pc.chapter, stage: finished ? 'completed' : planRow.stage, date: planRow.date };
        }
        const c = chaps[curI];
        // activities of the current lesson (planned activity periods + home activities given with other periods)
        const acts = [];
        c.rows.forEach(function (r) {
          if (r.stage === 'activity') acts.push({ kind: 'class', text: clip(r.class_act || r.teach || 'Class activity', 300), date: r.date, done: r.done });
          if (r.home_act) acts.push({ kind: 'home', text: clip(r.home_act, 300), date: r.date, done: r.done });
          if (r.ground_act) acts.push({ kind: 'ground', text: clip(r.ground_act, 300), date: r.date, done: r.done });
        });
        const teach = c.rows.filter(function (r) { return r.stage === 'lesson' && r.teach; }).map(function (r) { return r.teach; }).join(' ');
        const pages = c.rows.filter(function (r) { return r.pages; }).map(function (r) { return String(r.pages).trim(); })
          .filter(function (x, i, a) { return a.indexOf(x) === i; });
        out.push({
          class_name: p.class_name, subject: p.subject, term: p.term || '', plan_status: p.status || '',
          teacher: teacherFor(p.class_name, p.subject) || p.teacher_name || '', typed: typed,
          total: total, done: done, behind: behind, level: behind >= 3 ? 'bad' : behind >= 1 ? 'slow' : 'ok',
          cur: { n: curI + 1, chapter: c.chapter, stage: actualOf(c), stages: stagesOf(c), activities: acts.slice(0, 8),
                 quiz: quizFor(p.class_name, p.subject, c.chapter), teach: clip(teach, 900),
                 pages: pages.length ? clip(pages[0] + (pages.length > 1 ? ' – ' + pages[pages.length - 1] : ''), 60) : '' },
          plan: plan,
          lessons: chaps.map(function (x, i) {
            const q = quizFor(p.class_name, p.subject, x.chapter);
            return { n: i + 1, chapter: x.chapter, stage: actualOf(x),
                     quiz: q ? { date: q.date, pct: q.pct, rating: q.rating } : null };
          })
        });
      });
      return res.json({ success: true, date: day, quizzes_read: quizzes.length, order: ORDER, subjects: out });
    }

    return res.json({ error: 'Unknown action: ' + action });
  } catch (e) {
    return res.status(500).json({ error: 'Server error: ' + (e && e.message ? e.message : String(e)) });
  }
};
