// Mock trial: 100 made-up FIs on a throw-away local database. Nothing here touches the live app.
//   npx wrangler d1 execute bmtc-roster --local --file=schema.sql && node test/trial.mjs
// The "truth" (who is where) is made up first, then written into a sheet the way planners write it.
// The app reads that sheet, and what each FI sees / receives is compared with the truth.
import { getPlatformProxy } from 'wrangler';
import { runSync } from '../src/sync.js';
import { queueReminders, queueTimingCheck } from '../src/reminder.js';
import { handleApi } from '../src/api.js';
import { ensureSecrets, drainOutbox, sgDate, addDays, sha256 } from '../src/common.js';

const { env: penv, dispose } = await getPlatformProxy();
const env = { ...penv, APP_URL: 'https://app.test', TELEGRAM_BOT_TOKEN: 'test' };
const db = env.DB;
const sql = (s, ...a) => db.prepare(s).bind(...a).all().then((r) => r.results);
let checks = 0; const bad = new Map();
const ok = (cond, area, detail = '') => { checks++; if (!cond) { if (!bad.has(area)) bad.set(area, []); bad.get(area).push(detail); } };
let seed = +(process.env.SEED || 20261229); // same numbers every run
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const SL = ['AM', 'MID1', 'MID2', 'PM'];

// ---------- 100 FIs (names chosen to be awkward: look-alikes, two words, apostrophes, names ending in am / pm) ----------
const NAMES = `Faiz Faizal Fazli Faz Amin Amir Amirul Aminah Adam Azam Hisham Sham Islam Liam Imran Irwan Irfan Hafiz Hafizuddin Haziq Haziqah Zul Zulkifli Zulhilmi Dan Danial Danish Dani Ahmad Ahmed Aiman Azim Azizi Aziz Arif Ariffin Eric Erica Keith Kelvin Kevin Calvin Shaf Shafiq Shafiqah Syafiq Wesley Wes Vikenesh Vignesh Ravi Raj Rajesh Siva Kumar Suresh Prakash Tim Tom Thomas Ben Benjamin Jon Jonathan Marcus Mark Ryan Bryan Sean Shaun Nazim Nizam Nasir Noor Omar Umar Yusof Yusri Zaki Zaini Zainal Ziv Ian`.split(' ')
  .concat(['Han Hui', 'Jia Wei', 'Jia Hao', 'Kah Sheng', 'Yong Yi', 'Li Xiang', 'Nur Ain', "Nur'aini", 'Abdul Rahman', 'Abdul Rahim', 'Siti-Aisyah', 'Mohd Ali', 'Leon', 'Leo', 'Pam', 'Ram', 'Ramli']);
if (NAMES.length !== 100 || new Set(NAMES).size !== 100) throw new Error('need 100 names, have ' + NAMES.length);
const P = NAMES.map((name, i) => ({ id: `u${i}`, name, core: i >= 10 && i < 17, admin: i < 2 }));
const byName = new Map(P.map((p) => [p.name, p]));
for (const t of ['outbox', 'sessions', 'pins', 'changes', 'assignments', 'day_notes', 'remarks', 'companies', 'sheet_tabs', 'unmatched_names', 'push_subscriptions', 'invite_codes', 'login_codes', 'contacts', 'instructors', 'sync_log', 'secrets', 'settings'])
  await db.prepare(`delete from ${t}`).run();
await ensureSecrets(db);
await db.prepare("insert into settings(key, value) values ('team_code', 'TRIAL')").run();
await db.batch(P.map((p) => db.prepare('insert into instructors(id, name, is_admin, is_core) values (?,?,?,?)').bind(p.id, p.name, p.admin ? 1 : 0, p.core ? 1 : 0)));

const call = async (action, body = {}, token) => {
  const r = await handleApi(new Request('https://x/api', { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: JSON.stringify({ action, ...body }) }), env);
  return { status: r.status, ...(await r.json()) };
};

// ---------- the truth: two weeks of deployment ----------
const today = sgDate(0); const mon = addDays(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7));
const COYS = [['Apache', 1], ['Bronco', 1], ['Cougar', 1], ['Dragon', 1], ['Eagle', 1], ['Falcon', 1], ['Hawk', 2], ['Jaguar', 2], ['Kestrel', 2], ['Leopard', 2], ['Pegasus', 3], ['Raven', 3], ['Scorpion', 3], ['Ulysses', 3], ['Viper', 3], ['1st Coy', 4], ['2nd Coy', 4], ['3rd Coy', 4]];
const LESSON = ['IPPT', 'ST 5', 'S&G 1', 'MC 2', 'AC 25', 'ER BASE 8', 'FL 10', 'SOC 1', 'GYM OR 1', 'ELISS FAM 1', 'CPT 1'];
const LEAVE = ['MC', 'AL', 'OIL', 'NPL', 'LOA', 'Course', 'AL (AM)', 'CCL'];
const absent = P.slice(90).map((p) => p.id); // ten people never deployed ("not on the roster this week")
function makeWeek(start) {
  const W = { start, cell: {}, lessons: {}, reserves: {}, bmtc: {}, leave: {} };
  for (let d = 0; d < 7; d++) {
    const date = addDays(start, d); let pool = shuffle(P.filter((p) => !absent.includes(p.id)));
    W.leave[date] = pool.splice(0, 6).map((p) => ({ id: p.id, text: `${p.name} ${pick(LEAVE)}` }));
    W.reserves[date] = pool.splice(0, 3).map((p) => ({ id: p.id, slots: [pick(SL)] }));
    W.bmtc[date] = d % 3 === 0 ? { people: pool.splice(0, 2).map((p) => p.id), what: 'Range brief', info: '1000 - 1130hrs' } : null;
    for (const [coy] of COYS) {
      const k = `${date}|${coy}`;
      if (rnd() < 0.15) { W.cell[k] = []; W.lessons[k] = {}; continue; } // NO PT
      const L = {}; for (const s of shuffle(SL).slice(0, 1 + Math.floor(rnd() * 4))) L[s] = pick(LESSON);
      const has = SL.filter((s) => L[s]);
      if (pool.length < 4) pool = pool.concat(shuffle(P.filter((p) => !absent.includes(p.id) && !W.leave[date].some((x) => x.id === p.id))).filter((p) => !pool.includes(p)));
      const n = 3 + Math.floor(rnd() * 2);
      W.lessons[k] = L;
      W.cell[k] = pool.splice(0, n).map((p) => ({ id: p.id, slots: rnd() < 0.45 ? null : ((some) => has.filter((s) => some.includes(s)))([...has.filter(() => rnd() < 0.5), pick(has)]) }));
    }
  }
  return W;
}
// ---------- how planners write it ----------
const nameOf = (id) => P.find((p) => p.id === id).name;
function slotText(slots, L) {
  const oneMid = !!L.MID1 !== !!L.MID2;
  return slots.map((s) => (s === 'AM' || s === 'PM' ? pick([s, s.toLowerCase()])
    : oneMid && L[s] && rnd() < 0.3 ? 'Mid' : pick(s === 'MID1' ? ['Mid 1', 'Mid1', 'MID AM', 'Mid am'] : ['Mid 2', 'mid2', 'MID PM', 'Mid pm']))).join(pick(['/', ' / ', ' & ']));
}
function writeCell(list, L) { // [{id,slots}] -> up to 4 rows
  const rows = []; let i = 0;
  while (i < list.length) {
    const a = list[i], b = list[i + 1]; const nm = nameOf(a.id);
    if (b && JSON.stringify(a.slots) === JSON.stringify(b.slots) && rnd() < 0.5) {
      const both = `${nm}${pick(['/', ' & ', ', '])}${nameOf(b.id)}`;
      rows.push(a.slots ? `${both}${pick([` ${slotText(a.slots, L)}`, `(${slotText(a.slots, L)})`])}` : both); i += 2;
    } else if (b && a.slots && b.slots && rnd() < 0.3) { rows.push(`${nm}(${slotText(a.slots, L)}) / ${nameOf(b.id)}(${slotText(b.slots, L)})`); i += 2; }
    else { rows.push(a.slots ? `${nm}${pick([' ', ''])}${pick([(t) => ' ' + t, (t) => `(${t})`])(slotText(a.slots, L))}` : nm); i++; }
  }
  return rows;
}
const serial = (iso) => Math.round((Date.parse(iso + 'T00:00:00Z') - Date.UTC(1899, 11, 30)) / 86400000);
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dm = (iso) => `${iso.slice(8)} ${MON[+iso.slice(5, 7) - 1]} ${iso.slice(2, 4)}`;
const titleOf = (start) => `${dm(start)} - ${dm(addDays(start, 6))}`;
const rowsCache = new Map(); // so an unchanged cell is written the same way next time
function render(W) {
  const days = [...Array(7)].map((_, i) => addDays(W.start, i));
  const hdr = ['Coy', 'S/No'], dates = ['', '']; for (const d of days) { hdr.push('Date/Day', 'AM', 'Mid 1', 'Mid 2', 'PM'); dates.push(serial(d), '', '', '', ''); }
  const g = [hdr, dates]; const blank = () => Array(37).fill('');
  const block = (label, height, fill) => { const rs = [...Array(height)].map(blank); rs[0][0] = label; days.forEach((d, i) => fill(d, 2 + i * 5, rs)); g.push(...rs, blank()); };
  const cached = (k, sig, f) => { const c = rowsCache.get(k); if (c && c.sig === sig) return c.v; const v = f(); rowsCache.set(k, { sig, v }); return v; };
  block('BMTC', 4, (d, c, rs) => { const e = W.bmtc[d]; if (!e) return; rs[0][c] = e.people.map(nameOf).join('/'); rs[0][c + 1] = e.what; rs[1][c] = e.info; });
  block('Reserves', 5, (d, c, rs) => { W.reserves[d].forEach((r, i) => { rs[i][c] = cached(`R${d}${r.id}`, JSON.stringify(r), () => `${nameOf(r.id)} ${slotText(r.slots, {})}`); }); });
  let sch = 1;
  for (const [coy, s] of COYS) {
    if (s !== sch) { sch = s; const h = blank(); h[0] = `SCH ${s}`; h[1] = 'S/No'; days.forEach((_, i) => { h[2 + i * 5] = 'Date/Day'; h[3 + i * 5] = 'AM'; }); g.push(h); }
    block(coy, 7, (d, c, rs) => {
      const k = `${d}|${coy}`; const L = W.lessons[k]; SL.forEach((x, i) => { if (L[x]) rs[0][c + 1 + i] = L[x]; });
      if (!W.cell[k].length) { rs[0][c] = 'NO PT'; return; }
      cached(k, JSON.stringify([W.cell[k], L]), () => writeCell(W.cell[k], L)).forEach((t, i) => { rs[i][c] = t; });
    });
  }
  block('Staff Remarks', 8, (d, c, rs) => W.leave[d].forEach((r, i) => { rs[i][c] = r.text; }));
  return g;
}
// what one FI should see
function truthFor(id, weeks) {
  const out = new Map();
  for (const W of weeks) {
    for (const [k, list] of Object.entries(W.cell)) { const me = list.find((x) => x.id === id); if (me) out.set(k, me.slots ? me.slots.join(',') : 'ALL'); }
    for (const [d, l] of Object.entries(W.reserves)) { const me = l.find((x) => x.id === id); if (me) out.set(`${d}|Reserves`, me.slots.join(',')); }
    for (const [d, e] of Object.entries(W.bmtc)) if (e?.people.includes(id)) out.set(`${d}|BMTC`, 'ALL');
  }
  return new Map([...out].filter(([k]) => k.slice(0, 10) >= today && k.slice(0, 10) <= addDays(today, 20)));
}

const W1 = makeWeek(mon), W2 = makeWeek(addDays(mon, 7));
const grids = (...ws) => Object.fromEntries(ws.map((w) => [titleOf(w.start), render(w)]));
await runSync(env, { grids: grids(W1, W2) });

// ---------- 1. everyone joins and opens the app ----------
const tok = {};
for (const p of P) { const r = await call('join', { code: 'TRIAL', instructor_id: p.id, pin: String(1000 + +p.id.slice(1)) }); ok(r.session, 'join', p.name); tok[p.id] = r.session; }
await db.prepare('delete from outbox').run();
for (const p of P) { const r = await call('pin-login', { name: ` ${p.name.toUpperCase()} `, pin: String(1000 + +p.id.slice(1)) }); ok(r.session, 'sign in with name + PIN', p.name); }
async function checkSchedules(area, weeks) {
  for (const p of P) {
    const r = await call('my-roster', {}, tok[p.id]); const want = truthFor(p.id, weeks);
    const got = new Map((r.mine || []).map((a) => [`${a.date}|${a.company}`, a.slots ? a.slots.join(',') : 'ALL']));
    for (const [k, v] of want) { const a = (r.mine || []).find((x) => `${x.date}|${x.company}` === k); ok(got.get(k) === v, area, `${p.name} ${k}: should be ${v}, app says ${got.get(k) ?? 'nothing'} (cell "${a?.raw || ''}")`); }
    for (const k of got.keys()) ok(want.has(k), area, `${p.name} ${k}: shown but not deployed`);
    for (const a of r.mine || []) if (!['Reserves', 'BMTC'].includes(a.company)) {
      const cell = weeks.map((w) => w.cell[`${a.date}|${a.company}`]).find(Boolean) || [];
      ok(r.others.filter((o) => o.date === a.date && o.company === a.company).length === cell.length - 1, area + ' (who you are with)', `${p.name} ${a.date} ${a.company}`);
      const L = weeks.map((w) => w.lessons[`${a.date}|${a.company}`]).find(Boolean); ok(JSON.stringify(SL.map((s) => a.lessons[s] || '')) === JSON.stringify(SL.map((s) => L[s] || '')), area + ' (lessons)', `${a.date} ${a.company}`);
    }
  }
}
await checkSchedules('schedule shown', [W1, W2]);

// ---------- 2. privacy ----------
const admins = ['people-extra', 'unmatched', 'setup-info', 'team-link', 'sheet-info', 'sync-now', 'person-save', 'reset-pin', 'revoke', 'invite'];
for (const p of P) {
  const priv = p.core || p.admin; const d = await call('day', { date: today }, tok[p.id]);
  const all = W1.leave[today];
  ok(d.remarks.length === (priv ? all.length : all.filter((x) => x.id === p.id).length), 'privacy: leave on All coys', `${p.name} sees ${d.remarks.length}`);
  ok((await call('leave', {}, tok[p.id])).status === (priv ? 200 : 403), 'privacy: Leave page', p.name);
  if (!p.admin) for (const a of admins) ok((await call(a, {}, tok[p.id])).status === 403, 'privacy: admin actions', `${p.name} ${a}`);
}
ok((await call('my-roster', {}, 'made-up')).status === 401, 'privacy: signed-out');
for (let i = 0; i < 5; i++) await call('pin-login', { name: 'Ziv', pin: '0000' });
ok((await call('pin-login', { name: 'Ziv', pin: String(1000 + +byName.get('Ziv').id.slice(1)) })).status === 429, 'PIN guessing is blocked after 5 tries');

// ---------- 3. planner edits: exactly the right people are told ----------
const out = () => sql('select * from outbox order by id'); const clear = () => db.prepare('delete from outbox').run();
const later = Object.keys(W2.cell).filter((k) => W2.cell[k].length >= 3);
async function edit(area, change, want) { // want: ids that must get a personal alert
  await clear(); change(); await runSync(env, { grids: grids(W1, W2) });
  const o = await out(); const personal = new Set(o.filter((x) => !/company’s FIs/.test(x.html)).map((x) => x.instructor_id));
  for (const id of want) ok(personal.has(id), area, `${nameOf(id)} not told`);
  for (const id of personal) ok(want.includes(id), area, `${nameOf(id)} told for no reason`);
  return o;
}
for (let i = 0; i < 12; i++) {
  const k = later[i * 3], [d] = k.split('|'); const c = W2.cell[k]; const gone = c[c.length - 1];
  const o = await edit('alert: FI removed', () => { c.pop(); }, [gone.id]);
  ok(o.some((x) => x.instructor_id === c[0].id && /no longer with you/.test(x.html)), 'alert: IC told', k);
  const busy = new Set(Object.entries(W2.cell).filter(([x]) => x.startsWith(d)).flatMap(([, l]) => l.map((x) => x.id)));
  const free = P.find((p) => !busy.has(p.id) && !W2.reserves[d].some((r) => r.id === p.id) && !W2.leave[d].some((r) => r.id === p.id) && !W2.bmtc[d]?.people.includes(p.id));
  await edit('alert: FI added', () => { c.push({ id: free.id, slots: [SL.find((s) => W2.lessons[k][s])] }); }, [free.id]);
  const res = W2.reserves[d][0];
  if (res && !c.some((x) => x.id === res.id)) {
    const o2 = await edit('alert: reserve activated', () => { W2.reserves[d].shift(); c.push({ id: res.id, slots: null }); }, [res.id]);
    ok(o2.some((x) => x.instructor_id === res.id && /You have been activated/.test(x.html)), 'alert: reserve activated', 'wrong wording for ' + nameOf(res.id));
  }
}
await clear(); await runSync(env, { grids: grids(W1, W2), force: true });
ok((await out()).length === 0, 'no alerts when nothing changed');
await checkSchedules('schedule after edits', [W1, W2]);

// ---------- 4. daily reminders and lesson prompts ----------
await clear(); await queueReminders(env, 'morning'); let o = await out();
const dep = new Set(P.filter((p) => [...truthFor(p.id, [W1])].some(([k]) => k.startsWith(today)) || W1.leave[today].some((x) => x.id === p.id)).map((p) => p.id));
ok(o.length === dep.size && o.every((x) => dep.has(x.instructor_id)), 'reminder: 6:30am', `${o.length} sent, ${dep.size} expected`);
for (const s of SL) {
  await clear(); await queueTimingCheck(env, s); o = await out(); const want = new Set();
  for (const [k, l] of Object.entries(W1.cell)) if (k.startsWith(today)) for (const x of l) if (x.slots ? x.slots.includes(s) : W1.lessons[k][s]) want.add(x.id);
  ok(o.length === want.size && o.every((x) => want.has(x.instructor_id)), 'reminder: lesson timing prompts', `${s}: ${o.length} sent, ${want.size} expected`);
}

// ---------- 5. planner mistakes ----------
const base = grids(W1, W2); const [T1, T2] = Object.keys(base); const copy = () => structuredClone(base);
const reset = async () => { await runSync(env, { grids: base, force: true }); await clear(); };
await reset();
{ // tab renamed (an extra space, or the year dropped)
  const g = { [T1]: base[T1], [T2.replace(' - ', '  -  ')]: base[T2] }; await runSync(env, { grids: g }); o = await out();
  ok(o.length === 0, 'mistake: week tab renamed', `${o.length} people get "New week published" again`);
  await db.prepare('delete from sheet_tabs where title not in (?, ?)').bind(T1, T2).run(); await reset();
}
{ // a week tab wiped by accident (header still there)
  const g = copy(); g[T2] = g[T2].slice(0, 2); const n = (await sql('select count(*) n from assignments where date >= ?', W2.start))[0].n;
  await runSync(env, { grids: g }); o = await out(); const n2 = (await sql('select count(*) n from assignments where date >= ?', W2.start))[0].n;
  ok(n2 === n && !o.some((x) => /❌/.test(x.html)), 'mistake: week tab wiped', `${o.length} people told they are removed; ${n - n2} of ${n} entries lost`); await reset();
}
{ // header row deleted
  const g = copy(); g[T2] = g[T2].slice(1); const r = await runSync(env, { grids: g });
  ok(!/^\d+ tab\(s\) updated, 1 unchanged, 0/.test(r.message), 'mistake: header row deleted', `status only says "${r.message}"`); await reset();
}
for (const [what, val] of [['typed as text "Wed 6 Jan"', 'x'], ['blank', '']]) { // one date cell broken
  const g = copy(); const tue = addDays(W2.start, 1), wed = addDays(W2.start, 2); g[T2][1][2 + 2 * 5] = val && `Wed ${+wed.slice(8)} ${MON[+wed.slice(5, 7) - 1]}`;
  const before = await sql('select company, lessons from assignments where date = ? group by company', tue);
  await runSync(env, { grids: g }); o = await out(); const after = await sql('select company, lessons from assignments where date = ? group by company', tue);
  ok(JSON.stringify(before) === JSON.stringify(after), 'mistake: a date cell ' + what, `the day before picks up that day's lessons; ${o.length} wrong alerts`); await reset();
}
{ // two people on one leave line
  const g = copy(); const d = addDays(W2.start, 1); const row = g[T2].findIndex((r) => r[0] === 'Staff Remarks') + 6; const c = 2 + 5;
  g[T2][row][c] = 'Ziv & Wesley(AL)'; await runSync(env, { grids: g });
  const n = await sql("select instructor_id from remarks where text like 'Ziv & Wesley%'"); ok(n.some((x) => x.instructor_id === byName.get('Ziv').id) && n.some((x) => x.instructor_id === byName.get('Wesley').id), 'mistake: two people on one leave line', 'only the first person is told'); await reset();
}
{ // next week's tab copied from this week, dates not updated
  const g = copy(); const n = JSON.stringify(await sql('select * from assignments where date < ? order by 1,2,3', W2.start)); g[T2][1] = [...g[T1][1]];
  await runSync(env, { grids: g }); o = await out();
  ok(JSON.stringify(await sql('select * from assignments where date < ? order by 1,2,3', W2.start)) === n, 'mistake: tab copied without new dates', "next week's names written over this week");
  ok(o.length === 2 && o.every((x) => P.find((p) => p.id === x.instructor_id).admin && /check the deployment sheet/.test(x.html)), 'mistake: only admins warned', `${o.length}`);
  await clear(); await runSync(env, { grids: g }); ok((await out()).length === 0, 'mistake: admins warned once, not every 5 minutes');
  await runSync(env, { grids: base }); ok((await out()).length === 0, 'mistake: fixed sheet carries on quietly', `${(await out()).length}`); await reset();
}
{ // week really cleared: an admin confirms with "force"
  const g = copy(); g[T2] = g[T2].slice(0, 2); await runSync(env, { grids: g, force: true });
  ok((await sql('select count(*) n from assignments where date >= ?', W2.start))[0].n === 0, 'admin can confirm a cleared week'); await reset();
}
{ // tab wiped, then put back
  const g = copy(); g[T2] = g[T2].slice(0, 2); await runSync(env, { grids: g }); o = await out(); ok(o.length === 2, 'mistake: only admins warned', `${o.length}`);
  await clear(); await runSync(env, { grids: base }); ok((await out()).length === 0, 'mistake: restored tab sends nothing'); await reset();
}
{ // more than 8 FIs in a company
  const g = copy(); const r0 = g[T2].findIndex((r) => r[0] === 'Apache'); const extra = P.slice(20, 30); const c = 2 + 5 * 3;
  const ins = [...Array(8)].map(() => Array(37).fill('')); g[T2].splice(r0 + 4, 0, ...ins); for (let i = 0; i < 15; i++) g[T2][r0 + i][c] = ''; extra.forEach((p, i) => { g[T2][r0 + i][c] = p.name; });
  await runSync(env, { grids: g }); const d = addDays(W2.start, 3); const got = await sql('select instructor_id from assignments where date = ? and company = ?', d, 'Apache');
  ok(got.length === 10, 'mistake: more than 8 FIs in one company', `${got.length} of 10 read`); await reset();
}

// ---------- 6. delivery: 100 phones, Telegram hiccups ----------
await db.batch(P.map((p, i) => db.prepare('update contacts set telegram_chat_id = ? where instructor_id = ?').bind(5000 + i, p.id)));
const realFetch = globalThis.fetch; let sent = []; let mode = () => 'ok';
globalThis.fetch = async (url, init) => {
  if (!String(url).includes('api.telegram.org')) return realFetch(url, init);
  const b = JSON.parse(init.body); const m = mode(b);
  if (m === 'drop') throw new Error('network connection lost');
  if (m === '429') return new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests' }), { status: 429 });
  sent.push(b.chat_id); return new Response(JSON.stringify({ ok: true }));
};
await clear(); await queueReminders(env, 'morning'); const total = (await out()).length; let mins = 0;
while ((await out()).length && mins < 30) { await drainOutbox(env, 35).catch(() => {}); mins++; }
ok(sent.length === total && new Set(sent).size === total, 'delivery: everyone once', `${sent.length}/${total}`); const minutesFor = [total, mins];
for (const kind of ['drop', '429']) {
  sent = []; let n = 0; mode = () => (++n === 5 ? kind : 'ok'); await clear(); await queueReminders(env, 'morning');
  for (let i = 0; i < 8; i++) await drainOutbox(env, 35).catch(() => {});
  ok(sent.length === total && new Set(sent).size === total, `delivery: one Telegram ${kind === 'drop' ? 'connection drop' : '"slow down" reply'}`, `${sent.length} sent to ${new Set(sent).size} of ${total} people`);
}
mode = () => 'ok'; globalThis.fetch = realFetch;

// ---------- 7. all 100 open the app at once ----------
const t0 = Date.now(); const rs = await Promise.all(P.flatMap((p) => ['me', 'base', 'my-roster'].map((a) => call(a, {}, tok[p.id])))); const took = Date.now() - t0;
ok(rs.every((r) => r.status === 200), 'load: 100 at once', `${rs.filter((r) => r.status !== 200).length} failed`);

console.log(`${checks} checks, ${[...bad.values()].reduce((n, l) => n + l.length, 0)} failed`);
console.log(`(${minutesFor[0]} reminders took ${minutesFor[1]} one-minute runs; 300 requests at once: ${took} ms here)`);
for (const [area, l] of bad) { console.log(`\nFAIL ${area}: ${l.length}`); [...new Set(l)].slice(0, 4).forEach((x) => console.log('   ' + x)); }
if (!bad.size) console.log('ALL PASSED');
await dispose(); process.exit(bad.size ? 1 : 0);
