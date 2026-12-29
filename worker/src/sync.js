// Core sync: parse sheet tabs -> diff against stored schedule -> write -> queue alerts.
import { parseTab, tabStartDate, diffAssignments, describe, SLOT_LABEL, SLOT_ORDER, CANCELLED, MOVED, SWAPPED } from './parser.js';
import { listTabs, fetchGrids, fetchMarks } from './google.js';
import { sgDate, addDays, fmtDate, relDay, esc, APP_URL, getSetting, sha256, all, inList, nowIso, asAssignment } from './common.js';

// Which tabs to read: weeks starting from 6 days ago up to 3 weeks ahead
// Bump when the parser reads the same sheet differently: the next sync then re-reads everything without sending alerts.
export const PARSER_VERSION = '6'; // 2026-12-29: struck-out lessons read as changed, moved or cancelled
const SETTLE_MAX_MIN = 15; // alert anyway if a tab keeps changing for this long

export function pickTabs(titles, today = sgDate(0)) {
  const lo = addDays(today, -6), hi = addDays(today, 21);
  return titles.filter((t) => { const s = tabStartDate(t); return s && s >= lo && s <= hi; });
}

// Which tab's strikethrough to read on this check (turn = 5-minute counter)
export function marksTurn(titles, today, turn) {
  const near = [], later = [];
  for (const t of titles) { const s = tabStartDate(t); if (s) (s <= addDays(today, 1) ? near : later).push(t); }
  const list = turn % 2 && later.length ? later : near.length ? near : later;
  return list[Math.floor(turn / 2) % list.length];
}

function lineFor(ch) {
  const a = ch.after, b = ch.before;
  if (ch.company === 'Remark') {
    if (ch.kind === 'added') return `🌴 <b>${esc(a.text)}</b>${/\b(am|pm|mid)/i.test(a.text) ? '' : ' (not on PT)'}`;
    if (ch.kind === 'removed') return `🌴 Removed: ${esc(b.text)}`;
    return `🌴 ${esc(b.text)} → <b>${esc(a.text)}</b>`;
  }
  if (a?.activated) return `🚨 <b>ACTIVATED from reserve</b> → <b>${esc(ch.company)}</b>: ${esc(describe(a))}`;
  if (ch.company === 'Reserves' && ch.kind === 'added') return `🟡 You're on <b>reserve standby</b> (${esc(a.slots ? a.slots.map((x) => SLOT_LABEL[x]).join('/') : 'all day')})`;
  if (ch.kind === 'added') return `➕ <b>${esc(ch.company)}</b>: ${esc(describe(a))}`;
  if (ch.kind === 'removed') return `❌ <b>${esc(ch.company)}</b>: removed (was ${esc(describe(b))})`;
  return `✏️ <b>${esc(ch.company)}</b>: ${esc(describe(b))} → <b>${esc(describe(a))}</b>`;
}

function groupByDate(items) {
  const m = new Map();
  for (const it of items) { if (!m.has(it.date)) m.set(it.date, []); m.get(it.date).push(it); }
  return [...m.entries()].sort(([x], [y]) => (x < y ? -1 : 1));
}

export function changeMessage(env, items) {
  const lastMinute = items.some((i) => i.last_minute);
  const activated = items.some((i) => i.after?.activated);
  const leaveOnly = items.every((i) => i.company === 'Remark');
  // something of theirs has just been struck out: say whether it's changed, moved or cancelled
  const HEAD = { [CANCELLED]: 'Lesson cancelled', [MOVED]: 'Lesson moved', [SWAPPED]: 'Lesson changed' };
  const tags = (a) => (a ? [...SLOT_ORDER.filter((s) => !a.slots || a.slots.includes(s)).map((s) => a.lessons?.[s]), a.info] : [])
    .map((t) => Object.keys(HEAD).find((h) => String(t || '').startsWith(h))).filter(Boolean);
  const fresh = items.map((i) => { const was = tags(i.before); return i.kind === 'changed' && i.company !== 'Remark' ? tags(i.after).filter((t) => { const at = was.indexOf(t); if (at < 0) return true; was.splice(at, 1); return false; }) : []; });
  const tag = fresh.every((f) => f.length) && new Set(fresh.flat()).size === 1 ? fresh[0][0] : null;
  const lines = [activated ? '🚨 <b>You have been activated</b>' : leaveOnly ? '🌴 <b>Leave / off update</b>' : tag ? `${tag} <b>${HEAD[tag]}</b>` : lastMinute ? '⚠️ <b>Last-minute schedule change</b>' : '📋 <b>Schedule change</b>', ''];
  for (const [date, list] of groupByDate(items)) {
    lines.push(`<b>${fmtDate(date)}${relDay(date)}</b>`);
    list.forEach((c) => lines.push(lineFor(c)));
    lines.push('');
  }
  lines.push(`<a href="${APP_URL(env)}">Open roster</a>`);
  const first = items[0];
  const push = {
    title: activated ? '🚨 Reserve activated' : leaveOnly ? '🌴 Leave / off update' : tag ? `${tag} ${HEAD[tag]}` : lastMinute ? '⚠️ Last-minute change' : 'Schedule change',
    body: items.length === 1
      ? `${fmtDate(first.date)}${relDay(first.date)} · ${first.company === 'Remark' ? (first.after?.text || 'remark removed') : `${first.company}: ${first.kind === 'removed' ? 'removed' : describe(first.after)}`}`
      : `${items.length} changes to your schedule`,
  };
  return { html: lines.join('\n'), push };
}

// For the person on top of a company's cell (that day's IC): who joined, left or changed slot, and the line-up now.
export function icMessage(env, groups, names) {
  const nm = (id) => esc(names.get(id) || 'Someone');
  const lastMinute = groups.some((g) => g.last_minute);
  const lines = [lastMinute ? '⚠️ <b>Last-minute change to your company’s FIs</b>' : '👥 <b>Change to your company’s FIs</b>',
    '<i>You’re on top of the cell, so you’re taken as IC.</i>', ''];
  for (const g of groups) {
    const n = g.now.length;
    lines.push(`<b>${fmtDate(g.date)}${relDay(g.date)} · ${esc(g.company)}</b>: ${n} FI${n === 1 ? '' : 's'}${g.was !== n ? ` (was ${g.was})` : ''}`);
    lines.push(...g.lines);
    lines.push(lineUp(g.now, nm), '');
  }
  lines.push(`<a href="${APP_URL(env)}">Open roster</a>`);
  const g0 = groups[0];
  return {
    html: lines.join('\n'),
    push: {
      title: lastMinute ? '⚠️ Your company’s FIs changed' : '👥 Your company’s FIs changed',
      body: groups.length === 1 ? `${g0.company} · ${fmtDate(g0.date)}: ${g0.now.length} FIs${g0.was !== g0.now.length ? ` (was ${g0.was})` : ''}` : `${groups.length} changes in companies you’re IC of`,
    },
  };
}
// "AM: Ahmad, Azfar · PM: Izzuddin" (people without a slot are there all day)
function lineUp(now, nm) {
  const used = SLOT_ORDER.filter((s) => now.some((a) => a.slots?.includes(s)) || now.some((a) => !a.slots && a.lessons?.[s]));
  if (!used.length) return `Now: ${now.map((a) => nm(a.instructor_id)).join(', ')}`;
  return used.map((s) => `${SLOT_LABEL[s]}: ${now.filter((a) => !a.slots || a.slots.includes(s)).map((a) => nm(a.instructor_id)).join(', ') || '–'}`).join(' · ');
}

export function weekMessage(env, title, list) {
  const lines = [`🗓 <b>New week published</b> (${esc(title.trim())})`, ''];
  if (!list.length) lines.push('No PT slots for you this week.');
  for (const [date, l] of groupByDate(list)) {
    lines.push(`<b>${fmtDate(date)}</b>`);
    l.forEach((a) => lines.push(`• ${esc(a.company)}: ${esc(describe(a))}`));
  }
  lines.push('', `<a href="${APP_URL(env)}">Open roster</a>`);
  return { html: lines.join('\n'), push: { title: 'New week published', body: `${list.length} slot(s) for you in ${title.trim()}` } };
}

/**
 * Run a sync.
 * opts.grids: optional {title: grid} to use instead of Google (tests)
 * opts.force: re-parse even if the tab content is unchanged
 */
export async function runSync(env, opts = {}) {
  const db = env.DB;
  const today = sgDate(0), tomorrow = sgDate(1);
  const [rosterRes, tabsRes, setRes, pinRes] = await db.batch([
    db.prepare('select id, name, aliases, active from instructors where active = 1'),
    db.prepare('select * from sheet_tabs'),
    db.prepare("select key, value from settings where key in ('initialized', 'sheet_id', 'parser_version', 'tab_alert_date', 'held_alert', 'marks_try') or key like 'pending:%' or key like 'marks:%'"),
    db.prepare('select distinct instructor_id from pins'),
  ]);
  const signedUp = new Set(pinRes.results.map((r) => r.instructor_id));
  const names = new Map(rosterRes.results.map((r) => [r.id, r.name]));
  const icAlerts = new Map(); // IC id -> [groups]
  const roster = rosterRes.results.map((r) => ({ ...r, aliases: JSON.parse(r.aliases || '[]'), active: true }));
  const set = Object.fromEntries(setRes.results.map((r) => [r.key, r.value]));
  const rosterSig = await sha256(JSON.stringify(roster.map((r) => [r.id, r.name, r.aliases])));
  // When the parser changes how it reads the sheet, re-read every tab once without sending alerts.
  const reparse = set.parser_version !== PARSER_VERSION;
  const initialized = set.initialized === 'true' && !reparse;
  if (reparse) opts = { ...opts, force: true };

  let grids = opts.grids;
  let unreadable = '', markDone = false;
  if (!grids || opts.tabTitles) {
    if (!set.sheet_id && !opts.tabTitles) throw new Error('No Google Sheet linked yet (Admin → Settings)');
    const all = opts.tabTitles || await listTabs(env, set.sheet_id); // tabTitles: tests only
    const titles = pickTabs(all, today);
    // Is there a tab for THIS week? If not, the app shows an empty schedule, so say so (and tell the admins below).
    const thisWeek = titles.some((t) => { const s0 = tabStartDate(t); return s0 <= today && s0 > addDays(today, -7); });
    if (!thisWeek) unreadable = `no tab for this week (${today}); sheet tabs: ${all.slice(-6).map((t) => `"${t}"${tabStartDate(t) ? '' : ' (name not understood)'}`).join(', ')}`;
    grids = opts.grids || await fetchGrids(env, set.sheet_id, titles);
  }

  // Strikethrough comes from a second, heavier Google call, so read one tab per check: a tab that was just edited
  // first, otherwise the week we're in every other time and the later weeks in turn. If it fails, the schedule
  // itself carries on without it. Marks are positions, so they only count for the exact grid they were read with.
  const plain = {}, marks = {}, stale = new Set();
  let firstMarks = null;
  for (const [t, g] of Object.entries(grids)) {
    plain[t] = await sha256(JSON.stringify(g) + rosterSig);
    const saved = set[`marks:${t}`] && JSON.parse(set[`marks:${t}`]);
    marks[t] = saved?.m || [];
    if (saved?.g !== plain[t]) stale.add(t);
  }
  const readMarksOf = opts.fetchMarks || (opts.grids ? null : (t) => fetchMarks(env, set.sheet_id, t)); // opts.fetchMarks: tests only
  const turn = Math.floor(Date.now() / 300e3);
  const died = set.marks_try && Date.now() - Date.parse(set.marks_try) < 3600e3; // the last try never finished: rest for an hour
  const pick = readMarksOf && !died && (marksTurn([...stale], today, 0) || marksTurn(Object.keys(grids), today, turn));
  if (pick) {
    const put = db.prepare('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
    await put.bind('marks_try', nowIso()).run();
    try {
      const m = await readMarksOf(pick);
      const value = JSON.stringify({ g: plain[pick], m });
      if (!set[`marks:${pick}`]) firstMarks = pick;
      if (value !== set[`marks:${pick}`]) await put.bind(`marks:${pick}`, value).run();
      marks[pick] = m; stale.delete(pick);
    } catch (e) { console.error('strikethrough', e); }
    markDone = true;
  }

  const known = new Map(tabsRes.results.map((t) => [t.title, t]));
  const perInstructor = new Map(); // id -> [change items]
  const newWeek = new Map();       // id -> {title, list}
  let totalChanges = 0, parsedTabs = 0, skipped = 0, waiting = 0;
  const settle = [];
  const held = []; // tabs that look broken: keep the last good schedule and tell the admins
  const unknownAll = [];

  for (const [title, grid] of Object.entries(grids)) {
    const hash = marks[title].length ? await sha256(plain[title] + JSON.stringify(marks[title])) : plain[title];
    let prev = known.get(title);
    // First look at a tab's strikethrough: what is already struck out is old news, so take it in without alerts.
    const quiet = title === firstMarks && marks[title].length > 0 && prev?.content_hash === plain[title];
    if (prev && prev.content_hash === hash && !opts.force) {
      if (set[`pending:${title}`]) settle.push(db.prepare('delete from settings where key = ?').bind(`pending:${title}`)); // edit was undone
      skipped++; continue;
    }
    // Wait until the planner has stopped editing: only act on a tab once it's the same on two checks in a row
    // (about 5 minutes apart), so a half-finished edit doesn't send "added" then "removed" alerts.
    if (initialized && !quiet && !opts.force && (!opts.grids || opts.settle)) {
      const [pHash, since] = (set[`pending:${title}`] || '').split('|');
      const firstSeen = pHash ? since : nowIso();
      const tooLong = Date.now() - Date.parse(firstSeen) > SETTLE_MAX_MIN * 60e3;
      // an edited tab whose struck-out cells haven't been read again yet also waits
      if ((pHash !== hash || (stale.has(title) && marks[title].length)) && !tooLong) {
        settle.push(db.prepare('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
          .bind(`pending:${title}`, `${hash}|${firstSeen}`));
        waiting++; continue;
      }
    }
    settle.push(db.prepare('delete from settings where key = ?').bind(`pending:${title}`));

    const p = parseTab(grid, roster, marks[title]);
    if (!p || !p.days.length) { held.push(`“${title.trim()}”: the header or date row is missing`); continue; }
    const dates = p.days.map((d) => d.date);
    const named = tabStartDate(title);
    if (named && named !== dates[0]) { held.push(`“${title.trim()}”: the dates inside start on ${fmtDate(dates[0])}, not ${fmtDate(named)}`); continue; }
    // Same week under a different tab name = renamed, not a new week.
    const renamed = !prev && tabsRes.results.find((t) => t.start_date === dates[0] && !(t.title in grids));
    if (renamed) prev = renamed;

    const old = (await all(db, `select date, company, instructor_id, slots, lessons, info from assignments where date in (${inList(dates)})`, ...dates)).map(asAssignment);
    // Everyone gone at once is almost always an accident (tab cleared or half pasted), not a real change.
    if (initialized && prev && !opts.force && !p.assignments.length && old.filter((a) => a.date >= today).length >= 10) {
      held.push(`“${title.trim()}”: every name has disappeared`); continue;
    }
    parsedTabs++;
    if (renamed) settle.push(db.prepare('delete from sheet_tabs where title = ?').bind(renamed.title));
    const oldRemarks = await all(db, `select date, instructor_id, text from remarks where date in (${inList(dates)})`, ...dates);

    // Replace those dates with the freshly parsed data, in one transaction.
    const w = [
      db.prepare(`delete from assignments where date in (${inList(dates)})`).bind(...dates),
      db.prepare(`delete from day_notes where date in (${inList(dates)})`).bind(...dates),
      db.prepare(`delete from remarks where date in (${inList(dates)})`).bind(...dates),
    ];
    // One statement per table: rows go in as a single JSON parameter (keeps us inside the per-run query limit).
    const J = (rows) => JSON.stringify(rows);
    w.push(db.prepare(`insert or ignore into assignments(date, company, instructor_id, slots, lessons, raw, info)
      select value->>'date', value->>'company', value->>'instructor_id', json_extract(value, '$.slots'),
             coalesce(json_extract(value, '$.lessons'), '{}'), value->>'raw', nullif(value->>'info', '') from json_each(?)`).bind(J(p.assignments)));
    w.push(db.prepare(`insert into day_notes(date, company, text, lessons)
      select value->>'date', value->>'company', value->>'text', coalesce(json_extract(value, '$.lessons'), '{}') from json_each(?) where true
      on conflict(date, company) do update set text = excluded.text`).bind(J(p.notes)));
    w.push(db.prepare(`insert into remarks(date, instructor_id, text)
      select value->>'date', nullif(value->>'instructor_id', ''), value->>'text' from json_each(?)`).bind(J(p.remarks)));
    w.push(db.prepare(`insert into companies(name, school, sort)
      select value->>'name', value->>'school', coalesce(value->>'order', 0) from json_each(?) where true
      on conflict(name) do update set school = excluded.school, sort = excluded.sort`).bind(J(p.companies)));
    w.push(db.prepare(`insert into sheet_tabs(title, start_date, end_date, content_hash, last_synced) values (?,?,?,?,?)
      on conflict(title) do update set start_date = excluded.start_date, end_date = excluded.end_date,
      content_hash = excluded.content_hash, last_synced = excluded.last_synced`)
      .bind(title, dates[0], dates[dates.length - 1], hash, nowIso()));

    if (dates[dates.length - 1] >= today) unknownAll.push(...p.unknown);

    let diffs = [];
    if (initialized && !quiet) {
      if (!prev) {
        // A brand-new week tab (even one added late, mid-week): send each person their week, not dozens of "added" alerts
        for (const r of roster) {
          const list = p.assignments.filter((a) => a.instructor_id === r.id);
          if (list.length) newWeek.set(`${r.id}|${title}`, { id: r.id, title, list });
        }
      } else {
        diffs = diffAssignments(old, p.assignments, today);
        // reserve activation: moved out of Reserves into a company on the same day -> one "activated" alert
        for (const rm of diffs.filter((d) => d.type === 'removed' && d.company === 'Reserves')) {
          const add = diffs.find((d) => d.type === 'added' && d.company !== 'Reserves' && d.company !== 'BMTC' && d.instructor_id === rm.instructor_id && d.date === rm.date);
          if (add) { add.after = { ...add.after, activated: true }; add.before = rm.before; diffs = diffs.filter((d) => d !== rm); }
        }
        // staff remarks (leave / OIL / MC ...): alert only the named person
        const remarkMap = (rows) => {
          const m = new Map();
          for (const r of rows || []) if (r.instructor_id && r.date >= today) {
            const k = `${r.date}|${r.instructor_id}`; m.set(k, [...(m.get(k) || []), r.text].sort());
          }
          return m;
        };
        const ro = remarkMap(oldRemarks), rn = remarkMap(p.remarks);
        for (const [k, v] of rn) {
          const [date, iid] = k.split('|'); const was = ro.get(k);
          if (!was) diffs.push({ type: 'added', instructor_id: iid, date, company: 'Remark', before: null, after: { text: v.join(', ') } });
          else if (was.join('|') !== v.join('|')) diffs.push({ type: 'changed', instructor_id: iid, date, company: 'Remark', before: { text: was.join(', ') }, after: { text: v.join(', ') } });
        }
        for (const [k, v] of ro) if (!rn.has(k)) { const [date, iid] = k.split('|'); diffs.push({ type: 'removed', instructor_id: iid, date, company: 'Remark', before: { text: v.join(', ') }, after: null }); }
        // The person on top of a company's cell is that day's IC: tell them when their FIs change.
        const byCell = new Map();
        for (const d of diffs) {
          if (['Remark', 'Reserves', 'BMTC'].includes(d.company)) continue;
          const k = `${d.date}|${d.company}`;
          if (!byCell.has(k)) byCell.set(k, []);
          byCell.get(k).push(d);
        }
        const slotsOf = (a) => (a?.slots ? a.slots.map((x) => SLOT_LABEL[x]).join('/') : 'all day');
        for (const [k, ds] of byCell) {
          const [date, company] = k.split('|');
          const now = p.assignments.filter((a) => a.date === date && a.company === company && a.info !== CANCELLED);
          if (!now.length) continue; // emptied / NO PT: everyone moved already hears about it
          const ic = now[0].instructor_id;
          if (!signedUp.has(ic)) continue;
          const nm = (id) => esc(names.get(id) || 'Someone');
          const lines = [];
          for (const d of ds) {
            if (d.instructor_id === ic) continue; // their own move comes in their own alert
            if (d.type === 'added') lines.push(`➕ ${nm(d.instructor_id)} joined (${slotsOf(d.after)})`);
            else if (d.type === 'removed') lines.push(`➖ ${nm(d.instructor_id)} no longer with you`);
            else if (d.after.info === CANCELLED && d.before.info !== CANCELLED) lines.push(`➖ ${nm(d.instructor_id)} struck out (cancelled)`);
            else if (d.before.info === CANCELLED && d.after.info !== CANCELLED) lines.push(`➕ ${nm(d.instructor_id)} back on (${slotsOf(d.after)})`);
            else if (slotsOf(d.before) !== slotsOf(d.after)) lines.push(`🔁 ${nm(d.instructor_id)}: ${slotsOf(d.before)} → <b>${slotsOf(d.after)}</b>`);
          }
          if (!lines.length) continue;
          const was = old.filter((a) => a.date === date && a.company === company && a.info !== CANCELLED).length;
          if (!icAlerts.has(ic)) icAlerts.set(ic, []);
          icAlerts.get(ic).push({ date, company, was, now, lines, last_minute: date <= tomorrow });
        }
      }
    }
    const chRows = diffs.map((d) => ({ instructor_id: d.instructor_id, date: d.date, company: d.company, kind: d.type,
      before: d.before ? JSON.stringify(d.before) : null, after: d.after ? JSON.stringify(d.after) : null, last_minute: d.date <= tomorrow ? 1 : 0 }));
    if (chRows.length) {
      w.push(db.prepare(`insert into changes(instructor_id, date, company, kind, before, after, last_minute, notified)
        select value->>'instructor_id', value->>'date', value->>'company', value->>'kind', value->>'before', value->>'after', value->>'last_minute', 1
        from json_each(?) returning id, instructor_id, date, company, kind, before, after, last_minute`).bind(JSON.stringify(chRows)));
    }
    const res = await db.batch(w);
    for (const c of chRows.length ? res[res.length - 1].results : []) {
      const item = { ...c, before: c.before ? JSON.parse(c.before) : null, after: c.after ? JSON.parse(c.after) : null, last_minute: !!c.last_minute };
      if (!perInstructor.has(c.instructor_id)) perInstructor.set(c.instructor_id, []);
      perInstructor.get(c.instructor_id).push(item);
    }
    totalChanges += diffs.length;
  }

  const w = [...settle];
  if (markDone) w.push(db.prepare("delete from settings where key = 'marks_try'"));
  for (const k of Object.keys(set)) if (k.startsWith('marks:') && !(k.slice(6) in grids) && Object.keys(grids).length) w.push(db.prepare('delete from settings where key = ?').bind(k)); // past weeks
  // unmatched words -> admin review list
  if (unknownAll.length) {
    const agg = new Map();
    for (const u of unknownAll) for (const word of u.words) {
      const k = word.toLowerCase();
      if (/^oil\b/.test(k) || /^(am|pm|mid|hrs?|fis?|sft|observe|trainer|pt|sch|course|assessment|conduct|ippt|mc|permstaff)$/.test(k)) continue;
      const e = agg.get(k) || { word: k, sample: u.cell, last_date: u.date, company: u.company, seen: 0 };
      e.seen++; if (u.date > e.last_date) { e.last_date = u.date; e.sample = u.cell; e.company = u.company; }
      agg.set(k, e);
    }
    const rows = [...agg.values()].map((e) => ({ ...e, updated_at: nowIso() }));
    w.push(db.prepare(`insert into unmatched_names(word, sample, last_date, company, seen, ignored, updated_at)
      select value->>'word', value->>'sample', value->>'last_date', value->>'company', value->>'seen', 0, value->>'updated_at'
      from json_each(?) where true
      on conflict(word) do update set sample = excluded.sample, last_date = excluded.last_date, company = excluded.company,
      seen = excluded.seen, updated_at = excluded.updated_at`).bind(JSON.stringify(rows)));
  }

  // queue alerts (sent by the every-minute job)
  const alerts = [];
  const heldKey = `${today}|${held.join('; ')}`;
  if (held.length && set.held_alert !== heldKey) {
    const admins = (await db.prepare('select id from instructors where is_admin = 1 and active = 1').all()).results;
    for (const a of admins) {
      alerts.push({ id: a.id, html: `⚠️ <b>Please check the deployment sheet</b>\n\n${held.map((h) => `• ${esc(h)}`).join('\n')}\n\nThe app is keeping the last good schedule for that week and nobody else has been alerted. It carries on by itself once the sheet is fixed.`,
        push: JSON.stringify({ title: '⚠️ Please check the deployment sheet', body: held.join('; ') }) });
    }
    w.push(db.prepare("insert into settings(key, value) values ('held_alert', ?) on conflict(key) do update set value = excluded.value").bind(heldKey));
  }
  // Missing week tab: warn the admins once a day so it's fixed before anyone notices a blank schedule.
  if (unreadable && set.tab_alert_date !== today) {
    const admins = (await db.prepare('select id from instructors where is_admin = 1 and active = 1').all()).results;
    for (const a of admins) {
      alerts.push({ id: a.id, html: `⚠️ <b>BMTC Roster can’t find this week’s tab</b>\n\nThe schedule will look empty until it’s fixed. Check the deployment sheet has a tab for this week, named like “28 Dec 26 - 03 Jan 27”.\n\n<i>${esc(unreadable)}</i>`,
        push: JSON.stringify({ title: '⚠️ Roster: this week’s tab not found', body: 'The schedule will look empty. Check the week tab name in the deployment sheet.' }) });
    }
    w.push(db.prepare("insert into settings(key, value) values ('tab_alert_date', ?) on conflict(key) do update set value = excluded.value").bind(today));
  }
  for (const [id, items] of perInstructor) { const m = changeMessage(env, items); alerts.push({ id, html: m.html, push: JSON.stringify(m.push) }); }
  for (const [id, groups] of icAlerts) {
    groups.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const m = icMessage(env, groups, names); alerts.push({ id, html: m.html, push: JSON.stringify(m.push) });
  }
  for (const wk of newWeek.values()) { const m = weekMessage(env, wk.title, wk.list); alerts.push({ id: wk.id, html: m.html, push: JSON.stringify(m.push) }); }
  const notified = alerts.length;
  if (alerts.length) {
    w.push(db.prepare(`insert into outbox(instructor_id, html, push) select value->>'id', value->>'html', value->>'push' from json_each(?)`)
      .bind(JSON.stringify(alerts)));
  }

  if (!initialized && parsedTabs) {
    w.push(db.prepare("insert into settings(key, value) values ('initialized', 'true') on conflict(key) do update set value = 'true'"));
    w.push(db.prepare("insert into settings(key, value) values ('parser_version', ?) on conflict(key) do update set value = excluded.value").bind(PARSER_VERSION));
  }
  const msg = unreadable || (held.length ? `CHECK SHEET, keeping last good schedule: ${held.join('; ')}. ` : '') + `${parsedTabs} tab(s) updated, ${skipped} unchanged${waiting ? `, ${waiting} still being edited` : ''}, ${totalChanges} change(s), ${notified} person(s) notified`;
  const setS = db.prepare('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
  w.push(setS.bind('last_sync_at', nowIso()), setS.bind('last_sync_status', 'ok: ' + msg));
  if (parsedTabs || totalChanges) w.push(db.prepare('insert into sync_log(ok, message, changes) values (1, ?, ?)').bind(msg, totalChanges));
  await db.batch(w);
  return { ok: true, message: msg, changes: totalChanges, parsedTabs, skipped, newWeeks: newWeek.size, notified };
}

export async function recordSyncError(db, e) {
  const msg = String(e?.message || e);
  const setS = db.prepare('insert into settings(key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
  await db.batch([
    setS.bind('last_sync_status', 'error: ' + msg), setS.bind('last_sync_at', nowIso()),
    db.prepare('insert into sync_log(ok, message) values (0, ?)').bind(msg),
  ]);
  return msg;
}
