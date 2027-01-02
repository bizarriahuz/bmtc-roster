// Local end-to-end test against a local D1 (wrangler getPlatformProxy). Run: node test/local.mjs
import { getPlatformProxy } from 'wrangler';
import { runSync } from '../src/sync.js';
import { queueReminders, queueTimingCheck } from '../src/reminder.js';
import { handleApi } from '../src/api.js';
import { ensureSecrets, drainOutbox, sgDate, addDays } from '../src/common.js';
import { hashPin } from '../src/pins.js';
import bcrypt from 'bcryptjs';

const { env: penv, dispose } = await getPlatformProxy();
const env = { ...penv, APP_URL: 'https://bmtc-roster.pages.dev' };
const db = env.DB;
let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) fails++; };
const sql = (s, ...a) => db.prepare(s).bind(...a).all().then((r) => r.results);

// fresh tables
for (const t of ['outbox','sessions','pins','changes','assignments','day_notes','remarks','companies','sheet_tabs','unmatched_names','push_subscriptions','invite_codes','login_codes','contacts','instructors','sync_log','secrets'])
  await db.prepare(`delete from ${t}`).run();
await db.prepare("update settings set value = 'false' where key = 'initialized'").run();
await ensureSecrets(db);
await db.batch([
  db.prepare("insert into instructors(id,name,is_admin,aliases) values ('h','Haziq',1,'[]'),('w','Wesley',0,'[\"Wes\"]'),('z','Zuhair',1,'[]'),('k','Keith',0,'[\"Keith Pereira\"]')"),
]);
ok((await sql('select count(*) n from contacts'))[0].n === 4, 'contacts trigger creates a row per instructor');

// ---- a week grid in the sheet's layout ----
const serial = (iso) => Math.round((Date.parse(iso + 'T00:00:00Z') - Date.UTC(1899, 11, 30)) / 86400000);
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function week(startIso, cells) {
  const days = [0,1,2].map((i) => addDays(startIso, i));
  const hdr = ['Coy', 'S/No'], dates = ['', ''];
  for (const d of days) { hdr.push('Date/Day','AM','MID 1','MID 2','PM'); dates.push(serial(d), '', '', '', ''); }
  const grid = [hdr, dates];
  for (const [coy, perDay] of Object.entries(cells)) {
    const row = [coy, '1'];
    perDay.forEach((c) => row.push(c?.[0] || '', c?.[1] || '', '', '', c?.[2] || ''));
    grid.push(row);
  }
  grid.push(['Staff remarks', '', 'Wesley MC']);
  const s = new Date(startIso + 'T00:00:00Z'), e = new Date(addDays(startIso, 6) + 'T00:00:00Z');
  const title = `${s.getUTCDate()} ${MON[s.getUTCMonth()]} - ${e.getUTCDate()} ${MON[e.getUTCMonth()]} ${String(e.getUTCFullYear()).slice(2)}`;
  return [title, grid];
}
const today = sgDate(0);
const [t1, g1] = week(today, { Alpha: [['Haziq AM', 'IPPT'], ['Wesley', 'Run'], null], Bravo: [['Keith Pereira PM', '', 'Circuit'], ['Kelvin AM'], ['NO PT']] });

let r = await runSync(env, { grids: { [t1]: g1 } });
ok(r.ok && r.parsedTabs === 1, 'baseline sync parses the tab: ' + r.message);
ok((await sql('select count(*) n from assignments'))[0].n === 3, 'assignments stored');
ok((await sql('select count(*) n from outbox'))[0].n === 0, 'baseline sync sends no alerts');
const a = (await sql("select * from assignments where instructor_id='h'"))[0];
ok(a.slots === '["AM"]' && JSON.parse(a.lessons).AM === 'IPPT', 'slots and lessons kept as JSON');
ok((await sql('select * from unmatched_names'))[0]?.word === 'kelvin', 'unknown name "Kelvin" listed for admins');
ok((await sql('select count(*) n from remarks'))[0].n === 1 && (await sql('select count(*) n from day_notes'))[0].n >= 1, 'remarks and notes stored');

r = await runSync(env, { grids: { [t1]: g1 } });
ok(r.skipped === 1, 'unchanged tab is skipped');

const [, g1b] = week(today, { Alpha: [['Haziq PM', '', 'Swim'], ['Wesley', 'Run'], null], Bravo: [['Keith Pereira PM', '', 'Circuit'], ['Wesley AM'], ['NO PT']] });
r = await runSync(env, { grids: { [t1]: g1b } });
ok(r.changes === 2, 'change detected: ' + r.message);
const ob = await sql('select * from outbox order by id');
ok(ob.length === 2 && ob.some((o) => o.instructor_id === 'h' && /Last-minute/.test(o.html)), 'alerts queued, today flagged last-minute');
const ch = await sql("select * from changes where instructor_id='h'");
ok(ch.length === 1 && ch[0].kind === 'changed' && JSON.parse(ch[0].after).slots[0] === 'PM', 'change history stored');

const [t2, g2] = week(addDays(today, 7), { Alpha: [['Zuhair AM', 'IPPT'], null, null] });
r = await runSync(env, { grids: { [t1]: g1b, [t2]: g2 } });
ok(r.newWeeks === 1 && (await sql("select * from outbox where instructor_id='z'"))[0]?.html.includes('New week published'), 'new future week -> one summary per person');

await db.prepare('delete from outbox').run();
await db.prepare("insert or replace into assignments(date,company,instructor_id,slots,lessons) values (?, 'Alpha', 'w', '[\"MID2\"]', '{\"MID2\":\"Gym\"}')").bind(addDays(today, 1)).run();
let q = await queueReminders(env, 'evening');
ok(q.people === 1 && (await sql('select html from outbox'))[0].html.includes('Tomorrow'), 'evening reminder for tomorrow');
await db.prepare("update contacts set nightly_reminder = 0 where instructor_id = 'w'").run();
await db.prepare('delete from outbox').run();
q = await queueReminders(env, 'evening');
ok(q.people === 0, 'reminder respects opt-out');
await db.prepare("update contacts set nightly_reminder = 1 where instructor_id = 'w'").run();
q = await queueTimingCheck(env, 'PM');
ok(q.people === 2, '2pm timing check only for people on PM (Haziq, Keith)');
ok((await sql('select html from outbox')).every((o) => /PM lesson: check the timing/.test(o.html) && /group chat/.test(o.html)), 'timing check asks them to check the group');
await db.prepare('delete from outbox').run();
await db.prepare("insert or replace into assignments(date,company,instructor_id,slots,lessons) values (?, 'Echo', 'w', '[\"AM\"]', '{\"AM\":\"IPPT\"}'), (?, 'Reserves', 'k', '[\"AM\"]', '{}')").bind(today, today).run();
q = await queueTimingCheck(env, 'AM');
ok(q.people === 1 && /Echo \(IPPT\)/.test((await sql("select html from outbox where instructor_id='w'"))[0]?.html || ''), '7am check for AM (Wesley, Echo IPPT); reserves on standby not prompted');
await db.prepare("delete from assignments where company in ('Echo') or (company = 'Reserves' and date = ?)").bind(today).run();
await db.prepare('delete from outbox').run();
await db.prepare("update assignments set lessons = '{\"MID2\":\"IPPT\"}' where instructor_id = 'w' and date = ?").bind(addDays(today, 1)).run();
await queueReminders(env, 'evening');
ok(/IPPT tomorrow<\/b>: check the IPPT time and the HL \(ferry\) time/.test((await sql("select html from outbox where instructor_id='w'"))[0]?.html || ''), 'evening reminder flags IPPT tomorrow');
ok(!/IPPT tomorrow/.test((await sql("select html from outbox where instructor_id<>'w'")).map((o) => o.html).join()), 'no IPPT note for others');
await db.prepare('delete from outbox').run();
await queueTimingCheck(env, 'PM');
const sent = await drainOutbox(env);
ok(sent === 2 && (await sql('select count(*) n from outbox'))[0].n === 0, 'outbox drained (no channels set up yet)');

// ---- API ----
const call = async (action, body = {}, token) => {
  const res = await handleApi(new Request('https://api.test/api', { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: JSON.stringify({ action, ...body }) }), env);
  return { status: res.status, ...(await res.json()) };
};
await db.prepare("insert into settings(key,value) values ('team_code','TEAM123') on conflict(key) do update set value='TEAM123'").run();
let j = await call('join-names', { code: 'TEAM123' });
ok(j.names?.length === 4, 'join list shows everyone not yet joined');
ok((await call('join-names', { code: 'nope' })).status === 403, 'wrong team code refused');
j = await call('join', { code: 'TEAM123', instructor_id: 'w', pin: '1234' });
ok(!!j.session, 'join gives a session');
const wTok = j.session;
ok((await call('join', { code: 'TEAM123', instructor_id: 'w', pin: '9999' })).status === 409, 'name cannot be joined twice');
ok((await call('me', {}, wTok)).me?.name === 'Wesley', 'session works');
ok((await call('pin-login', { name: 'wes', pin: '1234' })).session, 'PIN sign-in by alias');
for (let i = 0; i < 5; i++) await call('pin-login', { name: 'Wesley', pin: '0000' });
ok((await call('pin-login', { name: 'Wesley', pin: '1234' })).status === 429, 'locked after 5 wrong PINs');
await db.prepare("update pins set locked_until = null, failed = 0").run();

// PIN carried over from Supabase (bcrypt) still works, then is upgraded
await db.prepare('insert into pins(instructor_id, pin_hash) values (?, ?)').bind('h', bcrypt.hashSync('2468', 8)).run();
const hl = await call('pin-login', { name: 'haziq', pin: '2468' });
ok(!!hl.session, 'old bcrypt PIN accepted');
ok((await sql("select pin_hash from pins where instructor_id='h'"))[0].pin_hash.startsWith('pbkdf2$'), 'old PIN upgraded');
const hTok = hl.session;

const mr = await call('my-roster', {}, wTok);
ok(Array.isArray(mr.mine) && mr.mine.some((x) => x.slots?.[0] === 'MID2'), 'my roster returns parsed slots');
ok(mr.changes.length >= 1 && mr.changes[0].after, 'my roster includes recent changes');
const dv = await call('day', { date: today }, wTok);
ok(dv.assignments.length >= 2 && dv.remarks.length === 1, 'day view');
ok((await call('people-extra', {}, wTok)).status === 403, 'non-admin blocked from admin actions');
const base = await call('base', {}, hTok);
ok(base.people.length === 4 && base.people.find((p) => p.id === 'w').has_access && base.config.vapid_public_key, 'base: people, access flag, push key');
ok((await call('contact-set', { key: 'notify_push', value: false }, wTok)).ok && (await call('contact-get', {}, wTok)).contact.notify_push === false, 'settings switch saved');
ok((await call('contact-set', { key: 'is_admin', value: true }, wTok)).status === 400, 'cannot set other fields');
ok((await call('person-save', { person: { name: 'Danial', aliases: ['Dan'], school: 'Sch 2' } }, hTok)).ok, 'admin adds a person');
ok((await call('person-save', { person: { name: 'danial' } }, hTok)).error === 'That name already exists', 'duplicate name refused');
ok((await call('person-save', { id: 'h', person: { name: 'Haziq', is_admin: false } }, hTok)).status === 400, "can't remove own admin");
ok((await call('unmatched', {}, hTok)).names.length === 1, 'unmatched list');
ok((await call('unmatched-ignore', { word: 'kelvin' }, hTok)).ok && (await call('unmatched', {}, hTok)).names.length === 0, 'ignore name');
const si = await call('setup-info', {}, hTok);
ok(si.settings.initialized === 'true' && !('team_code' in si.settings) && si.log.length >= 1, 'setup info (team code not exposed)');
ok((await call('sheet-save', { sheet_id: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit' }, hTok)).ok
  && (await sql("select value from settings where key='sheet_id'"))[0].value === '1AbCdEfGhIjKlMnOpQrStUvWxYz012345', 'sheet link saved as ID');
ok((await call('team-link-status', {}, hTok)).link.endsWith('#join=TEAM123'), 'team link status');
ok((await call('reset-pin', { instructor_id: 'w' }, hTok)).ok && (await call('me', {}, wTok)).status === 401, 'reset PIN signs the person out');
ok((await call('revoke', { instructor_id: 'h' }, hTok)).status === 400, 'cannot revoke yourself');
ok((await call('push-subscribe', { subscription: { endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } } }, hTok)).ok, 'push subscribe');
const tn = await call('test-notify', {}, hTok);
ok(tn.ok === false, 'test alert with no working channel reports false');
ok((await call('sign-out', {}, hTok)).ok && (await call('me', {}, hTok)).status === 401, 'sign out');

// login link from Telegram /login
const { sha256 } = await import('../src/common.js');
await db.prepare('insert into login_codes(code_hash, instructor_id, expires_at) values (?, ?, ?)').bind(await sha256('x'.repeat(30)), 'z', new Date(Date.now() + 60000).toISOString()).run();
const ex = await call('exchange-login', { code: 'x'.repeat(30) });
ok(!!ex.session, 'Telegram sign-in link works');
ok((await call('exchange-login', { code: 'x'.repeat(30) })).status === 400, 'sign-in link is one use');

// ---- reserves, leave remarks, BMTC events, core team ----
await db.prepare('delete from outbox').run();
await db.prepare("update instructors set is_core = 1 where id = 'k'").run();
const tom = addDays(today, 1);
function week3(startIso, rows, remarkRow) {
  const [t, g] = week(startIso, rows); g.pop(); g.push(['Staff remarks', '', ...remarkRow]); return [t, g];
}
const [t3, g3] = week3(addDays(today, 14), { Alpha: [['Haziq AM', 'IPPT'], null, null] }, ['']);
await runSync(env, { grids: { [t3]: g3 } }); // new week (summary); the syncs below are diffs
await db.prepare('delete from outbox').run();
const base3 = { Alpha: [['Haziq AM', 'IPPT'], null, null], Reserves: [['Keith AM'], null, null], BMTC: [['Zuhair', 'Range brief'], null, null] };
let [, g3b] = week3(addDays(today, 14), base3, ['Wesley OIL']);
r = await runSync(env, { grids: { [t3]: g3b } });
let obx = await sql('select * from outbox');
ok(obx.some((o) => o.instructor_id === 'k' && /reserve standby/.test(o.html)), 'reserve standby alert');
ok(obx.some((o) => o.instructor_id === 'w' && /Leave \/ off update/.test(o.html) && /OIL/.test(o.html)), 'OIL remark alerts the named person only');
ok(!obx.some((o) => o.instructor_id === 'h'), 'nobody else alerted');
await db.prepare('delete from outbox').run();
[, g3b] = week3(addDays(today, 14), { ...base3, Alpha: [['Haziq/Keith AM', 'IPPT'], null, null], Reserves: [[''], null, null] }, ['Wesley OIL']);
r = await runSync(env, { grids: { [t3]: g3b } });
obx = await sql('select * from outbox');
ok(obx.some((o) => o.instructor_id === 'k' && /You have been activated/.test(o.html) && /ACTIVATED from reserve/.test(o.html)), 'reserve activation alert: ' + r.message);
ok(obx.length === 2 && obx.some((o) => o.instructor_id === 'h' && /➕ Keith joined/.test(o.html)), 'IC (Haziq, top of Alpha) told the reserve joined');
const kTok = (await call('join', { code: 'TEAM123', instructor_id: 'k', pin: '1357' })).session;
const kr = await call('my-roster', {}, kTok);
ok(kr.changes.some((c) => c.after?.activated), 'activated change visible in history');
const wTok2 = (await call('join', { code: 'TEAM123', instructor_id: 'w', pin: '1234' })).session;
const d14 = addDays(today, 14);
ok((await call('day', { date: d14 }, kTok)).remarks.length === 1, "core team sees everyone's remarks");
await db.prepare("insert into remarks(date, instructor_id, text) values (?, 'h', 'Haziq LEAVE')").bind(d14).run();
ok((await call('day', { date: d14 }, wTok2)).remarks.length === 1, 'non-core person sees only own remark');
ok((await call('leave', {}, wTok2)).status === 403 && (await call('leave', {}, kTok)).remarks.length >= 2, 'leave page core-only');
ok((await sql("select * from assignments where company='BMTC'"))[0]?.instructor_id === 'z', 'BMTC event stored for Zuhair');
await db.prepare("insert into remarks(date, instructor_id, text) values (?, 'h', 'Haziq LEAVE')").bind(tom).run();
await db.prepare('delete from outbox').run();
await queueReminders(env, 'evening');
ok((await sql("select html from outbox where instructor_id='h'"))[0]?.html.includes('not on PT'), 'evening reminder includes leave');

// ---- wait until the planner stops editing; slots glued to names ----
await db.prepare('delete from outbox').run();
const settled = { ...base3, Alpha: [['Haziq/Keith AM', 'IPPT'], null, null], Reserves: [[''], null, null] };
let [, g4] = week3(addDays(today, 14), { ...settled, Bravo: [['WesleyPM', 'SWIM'], null, null] }, ['Wesley OIL']);
r = await runSync(env, { grids: { [t3]: g4 }, settle: true });
ok(/still being edited/.test(r.message) && (await sql('select * from outbox')).length === 0, 'first sight of an edit: wait, no alert yet');
r = await runSync(env, { grids: { [t3]: g4 }, settle: true });
obx = await sql('select * from outbox');
ok(obx.some((o) => o.instructor_id === 'w' && /Bravo<\/b>: PM/.test(o.html)), 'same on the next check: alert sent (' + r.message + ')'); // (Haziq also hears his test leave note was removed)
ok((await sql("select slots from assignments where company='Bravo' and instructor_id='w' and date = ?", d14))[0]?.slots === '["PM"]', '"WesleyPM" read as Wesley, PM');
await db.prepare('delete from outbox').run();
// half-finished edit that is undone before the next check: no alerts at all
let [, g5] = week3(addDays(today, 14), { ...settled, Bravo: [['Haziq PM', 'SWIM'], null, null] }, ['Wesley OIL']);
await runSync(env, { grids: { [t3]: g5 }, settle: true });
await runSync(env, { grids: { [t3]: g4 }, settle: true });
ok((await sql('select * from outbox')).length === 0 && (await sql("select * from settings where key like 'pending:%'")).length === 0, 'undone edit sends nothing');
// keeps changing for over 15 minutes: alert anyway
await db.prepare("insert into settings(key, value) values (?, ?)").bind(`pending:${t3}`, `old|${new Date(Date.now() - 16 * 60e3).toISOString()}`).run();
r = await runSync(env, { grids: { [t3]: g5 }, settle: true });
ok((await sql('select * from outbox')).length >= 1, 'still changing after 15 min: alerts go out');

// ---- IC alerts: the top name of a company's cell hears when its FIs change ----
const d21 = addDays(today, 21);
const wk = (cell, cell2 = 'Zuhair / Wesley AM') => week(d21, { Charlie: [[cell, 'IPPT', 'Swim']], Delta: [[cell2, 'Run']] });
const [t6, g6a] = wk('Haziq / Wesley AM / Keith PM');
await runSync(env, { grids: { [t6]: g6a } }); // new week: summaries only
await db.prepare('delete from outbox').run();
const icRun = async (cell, cell2) => { await db.prepare('delete from outbox').run(); const [, g] = wk(cell, cell2); r = await runSync(env, { grids: { [t6]: g } }); return sql('select * from outbox'); };
obx = await icRun('Haziq / Wesley AM');
let ich = obx.find((o) => o.instructor_id === 'h' && /company’s FIs/.test(o.html));
ok(ich && /Change to your company’s FIs/.test(ich.html) && /Charlie<\/b>: 2 FIs \(was 3\)/.test(ich.html) && /➖ Keith/.test(ich.html), 'IC told an FI left, with the new count');
ok(/AM: Haziq, Wesley/.test(ich.html), 'IC sees who is on which slot: ' + ich.html.split('\n').slice(4, 6).join(' | '));
ok(obx.some((o) => o.instructor_id === 'k' && /Charlie/.test(o.html) && !/IC/.test(o.html)), 'the FI who moved still gets their own alert');
obx = await icRun('Haziq / Wesley PM');
ok(obx.some((o) => o.instructor_id === 'h' && /🔁 Wesley: AM → <b>PM<\/b>/.test(o.html)), 'IC told about a slot move');
obx = await icRun('Haziq PM / Wesley PM');
ok(!obx.some((o) => o.instructor_id === 'h' && /company’s FIs/.test(o.html)), "IC's own change doesn't send an IC alert");
obx = await icRun('Wesley PM');
ok(obx.some((o) => o.instructor_id === 'w' && /➖ Haziq/.test(o.html)) && !obx.some((o) => o.instructor_id === 'h' && /company’s FIs/.test(o.html)), 'new top name is told; the old one just gets their own "removed"');
obx = await icRun('NO PT');
ok(!obx.some((o) => /company’s FIs/.test(o.html)), 'NO PT sends no IC alert');
obx = await icRun('NO PT', 'Zuhair');
ok(!obx.some((o) => o.instructor_id === 'z' && /company’s FIs/.test(o.html)), "no IC alert for someone who hasn't signed up to the app");

// ---- tab names, old and 2027 style ----
{ const { tabStartDate: f } = await import('../src/parser.js');
  ok(f('02 Nov - 8 Nov 26') === '2026-11-02' && f('28 Dec - 03 Jan 27') === '2026-12-28' && f('28 Dec 26 - 03 Jan 27') === '2026-12-28'
    && f('18 Jan 27 - 24 Jan 27') === '2027-01-18' && f('Cancellations') === null, 'week tab names understood, with or without a start year'); }

// ---- no tab for this week: admins are warned once a day ----
await db.prepare('delete from outbox').run();
await db.prepare("update instructors set is_admin = 1 where id = 'z'").run();
r = await runSync(env, { grids: {}, tabTitles: ['Cancellations', `${addDays(today, 7).slice(8)} Mar 99 - x`] });
let warn = await sql('select * from outbox');
ok(/no tab for this week/.test(r.message) && warn.length >= 1 && warn.every((o) => /can’t find this week’s tab/.test(o.html)) && warn.some((o) => o.instructor_id === 'z'), 'missing week tab: admins warned (' + r.message.slice(0, 60) + ')');
await db.prepare('delete from outbox').run();
await runSync(env, { grids: {}, tabTitles: ['Cancellations'] });
ok((await sql('select * from outbox')).length === 0, 'only once a day');

// ---- struck out = cancelled ----
{ const { readMarks } = await import('../src/google.js');
  const F = (s) => ({ effectiveFormat: { textFormat: { strikethrough: s } } });
  const m = readMarks([{ values: [{}, { ...F(true), note: 'Cancelled\n<24hrs' }] }, {}, { values: [
    { ...F(false), textFormatRuns: [{ format: { strikethrough: true } }, { startIndex: 7, format: {} }] },
    { ...F(true), textFormatRuns: [{ format: {} }, { startIndex: 4, format: { strikethrough: false } }] }, { ...F(false), note: 'STADIUM' }] }]);
  ok(JSON.stringify(m) === JSON.stringify([[0, 1, true, 'Cancelled <24hrs'], [2, 0, [[0, 7]], ''], [2, 1, [[0, 4]], '']]), 'struck cells, parts and notes read from Google’s format: ' + JSON.stringify(m));

  await db.prepare('delete from outbox').run();
  await db.prepare("delete from settings where key like 'marks%' or key like 'pending:%'").run();
  await db.prepare('delete from sheet_tabs').run(); await db.prepare('delete from assignments').run();
  await db.prepare("insert or ignore into pins(instructor_id, pin_hash) values ('h','x')").run().catch(() => {});
  const mk = (extra) => { const [t, g] = week(today, { Alpha: [['Haziq / Wesley AM', 'IPPT 1', 'Swim'], ['Keith AM & Wesley PM', 'SOC 2 / IPPT 3', 'Run']], Bravo: [['Zuhair AM', 'Gym']] }); if (extra) g.splice(2, 0, ['', '']); return [t, g]; };
  const [t, g] = mk();
  const go = async (marks, grid = g, o = {}) => { await db.prepare('delete from outbox').run(); r = await runSync(env, { grids: { [t]: grid }, fetchMarks: async () => { if (marks instanceof Error) throw marks; return marks; }, ...o }); return sql('select * from outbox'); };
  const get = async (id, day = 0) => { const x = (await sql('select * from assignments where instructor_id = ? and date = ?', id, addDays(today, day)))[0]; return x && { ...x, lessons: JSON.parse(x.lessons) }; };
  await runSync(env, { grids: { [t]: g } });
  let o = await go([[2, 3, true, 'Cancelled due to Cat 1']]);
  ok(o.length === 0 && (await get('h')).lessons.AM === '❌ IPPT 1: Cancelled due to Cat 1', 'first look: already-struck lesson shown as cancelled, no alerts');
  o = await go([]); ok(o.length === 2 && (await get('h')).lessons.AM === 'IPPT 1', 'strike removed: lesson back on, FIs told');
  o = await go([[2, 3, true, '']]);
  ok(o.length === 2 && o.every((x) => /Lesson cancelled/.test(x.html) && /IPPT 1: Cancelled/.test(x.html)), 'lesson struck out: its FIs get "Lesson cancelled"');
  await db.prepare('delete from outbox').run();
  ok((await queueTimingCheck(env, 'AM')).people === 1, '7am check skips the cancelled lesson (only Zuhair, Bravo)');
  o = await go([[2, 3, true, 'TKPS']]); ok((await get('h')).lessons.AM === '❌ IPPT 1: Cancelled (TKPS)', 'a venue note on a struck lesson is kept');
  { const { readNote } = await import('../src/parser.js');
    const want = [['TKPS, change to PX. Sign for 4', '🔁', 'PX'], ['MTLine. CHANGE TO ST DUE TO CAT 1', '🔁', 'ST'], ['CLUSTER 3A. REPLACED BY ROUTE MARCH. UPDATED BY OC V COY', '🔁', 'ROUTE MARCH'],
      ['STADIUM. Cancelled. Changed to ST 5 @ Concourse due to Cat 1.', '🔁', 'ST 5 @ Concourse'], ['Cancelled due to last min changes to booking timing. Change to ST at Mid 2', '🔁', 'ST at Mid 2'],
      ['MTLine. SHIFTED TO 22/7/26', '📅', '22/7/26'], ['CLUSTER 3A. MOVED TO THE 21/5/26', '📅', '21/5/26'], ['MTLine CANCELLED DUE TO CAT 1. SHIFT TO PM', '📅', 'PM'], ['Changed to p9-10', '📅', 'p9-10'],
      ['Postponed, <24hrs; Sign for 4', '📅', ''], ['Post-poned within <24 hour, sign for 4.', '📅', ''], ['TKPS. RESHEDULED DUE TO SAFETY PAUSE', '📅', ''], ['SHIFTED FM p7-8 TO p9-10. CONFIRMED', '📅', 'p9-10'],
      ['STADIUM. CHANGE FM p7-8 TO p9-10. Cancelled. Sign for 4', '❌', ''], ['MTLINE. CHANGED FM ST 7/23 TO SOC 3. SOC cancelled', '❌', ''], ['Changed to ST. Cancelled due to haze', '❌', ''], ['Sign for 4', '❌', ''], ['', '❌', '']];
    const bad = want.filter(([n, k, to]) => { const x = readNote(n); return x.kind !== k || (x.to || '') !== to; });
    ok(!bad.length, 'real note wordings read as changed / moved / cancelled ' + JSON.stringify(bad.map(([n]) => [n, readNote(n)]))); }
  await go([], g); o = await go([[2, 3, true, 'TKPS, change to PX. Sign for 4']]);
  ok((await get('h')).lessons.AM === '🔁 PX (was IPPT 1): TKPS, change to PX. Sign for 4' && o.length === 2 && o.every((x) => /Lesson changed/.test(x.html)), 'swap: new lesson shown, FIs get "Lesson changed"');
  await db.prepare('delete from outbox').run();
  ok((await queueTimingCheck(env, 'AM')).people === 3 && !(await sql('select html from outbox')).some((x) => /PES|Bring|HL/i.test(x.html)), 'swap: timing check stays on');
  await go([], g); o = await go([[2, 3, true, 'Shifted to 22/7/26']]);
  await db.prepare('delete from outbox').run();
  ok(o.length === 2 && o.every((x) => /Lesson moved/.test(x.html)) && (await queueTimingCheck(env, 'AM')).people === 1, 'moved: FIs told, no timing check for that slot');
  o = await go([[2, 8, [[0, 8]], '']]); ok((await get('k', 1)).lessons.AM === 'IPPT 3', 'part of a lesson struck: only that part goes');
  o = await go([[2, 7, [[0, 8]], '']]);
  ok((await get('k', 1)).info === '❌' && JSON.parse((await get('k', 1)).slots)[0] === 'AM' && !(await get('w', 1)).info, 'one name struck in a shared cell: only that FI is off');
  ok(o.some((x) => x.instructor_id === 'k' && /Cancelled for you/.test(x.html)), 'that FI is told');
  { const { parseTab } = await import('../src/parser.js');
    const [, gx] = week(today, { Alpha: [['Haziq(am) / Keith(pm)', 'Run', 'Swim']] });
    const as = parseTab(gx, [{ id: 'h', name: 'Haziq', aliases: [], active: true }, { id: 'k', name: 'Keith', aliases: [], active: true }], [[2, 2, [[12, 17]], '']]).assignments;
    ok(as.length === 2 && as.find((x) => x.instructor_id === 'h').slots.join() === 'AM' && as.find((x) => x.instructor_id === 'k').slots.join() === 'PM', 'a struck name takes its own "(pm)" with it'); }
  { const { parseTab } = await import('../src/parser.js');
    const R = [{ id: 'h', name: 'Haziq', aliases: [] }, { id: 'k', name: 'Keith', aliases: [] }];
    const P = (...cells) => parseTab([['Coy', 'S/No', 'Date/Day', 'AM', 'Mid 1', 'Mid 2', 'PM'], ['', '', serial(today)], ['Alpha', '1', cells[0], '', 'GYM O 1'], ...cells.slice(1).map((c) => ['', '', c])], R).assignments.map((x) => `${x.instructor_id}:${x.slots}`).join(' ');
    ok(P('Haziq/Keith (Mid AM)', 'Haziq (Mid PM)') === 'h:MID1,MID2 k:MID1' && P('Haziq Mid') === 'h:MID1' && P('Haziq(Mid1) / Keith(Mid)') === 'h:MID1 k:MID1', 'written in both Mid slots: keeps both; a plain "Mid" still follows the lesson: ' + P('Haziq/Keith (Mid AM)', 'Haziq (Mid PM)')); }
  // a row inserted above moves everything: old positions must not land on another lesson
  const [, g2x] = mk(true);
  const err = console.error; console.error = () => {};
  await go([[2, 3, true, '']], g);
  o = await go(new Error('Google down'), g2x, { settle: true }); o = await go(new Error('Google down'), g2x, { settle: true });
  console.error = err;
  ok(o.length === 0 && r.ok && (await get('h')).lessons.AM.startsWith('❌'), 'row inserted while formatting can’t be read: sync carries on, tab waits, no false alerts');
  await go([[3, 3, true, '']], g2x, { settle: true }); o = await go([[3, 3, true, '']], g2x, { settle: true });
  ok(o.length === 0 && (await get('h')).lessons.AM.startsWith('❌'), 'read again: still cancelled, nobody alerted');
  await db.prepare("insert or replace into settings(key, value) values ('marks_try', ?)").bind(new Date().toISOString()).run();
  let called = 0; await runSync(env, { grids: { [t]: g2x }, fetchMarks: async () => { called++; return []; } });
  ok(!called, 'after a formatting read that never finished, it rests for an hour');
  await db.prepare("delete from settings where key like 'marks%'").run();
}

console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
await dispose();
process.exit(fails ? 1 : 0);
