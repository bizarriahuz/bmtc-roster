// Daily reminders, queued for the every-minute sender:
//   morning (06:30 SGT) – today's slots
//   evening (19:00 SGT) – tomorrow's slots (+ "check IPPT and HL (ferry) time" when there's IPPT tomorrow)
//   check   (07:00 AM · 09:00 Mid 1 · 12:00 Mid 2 · 14:00 PM) – "check the group for your lesson time"
import { sgDate, fmtDate, esc, APP_URL, all, asAssignment } from './common.js';
import { describe, lessonOff, lessonNow, SLOT_ORDER, SLOT_LABEL } from './parser.js';

const NOT_LESSONS = ['Reserves', 'BMTC'];
const IPPT = /\bippt\b/i;
// The slots someone is on (no slot written = every slot that has a lesson)
const slotsOf = (a) => a.slots || SLOT_ORDER.filter((s) => a.lessons?.[s]);
const hasIppt = (a) => slotsOf(a).some((s) => IPPT.test(lessonNow(a.lessons?.[s])) && !lessonOff(a, s));

// Before each lesson block: remind the FIs on it to check the group for the exact time and venue.
export async function queueTimingCheck(env, slot) {
  const db = env.DB;
  const date = sgDate(0);
  const rows = (await all(db, `select a.company, a.instructor_id, a.slots, a.lessons, a.info from assignments a
    left join contacts c on c.instructor_id = a.instructor_id
    where a.date = ? and coalesce(c.nightly_reminder, 1) = 1`, date)).map(asAssignment)
    .filter((a) => !NOT_LESSONS.includes(a.company) && slotsOf(a).includes(slot) && !lessonOff(a, slot));
  const by = new Map();
  for (const a of rows) { if (!by.has(a.instructor_id)) by.set(a.instructor_id, []); by.get(a.instructor_id).push(a); }
  const what = (a) => `${a.company}${a.lessons?.[slot] ? ` (${a.lessons[slot]})` : ''}`;
  const alerts = [...by].map(([id, list]) => ({
    id,
    html: [`⏰ <b>${SLOT_LABEL[slot]} lesson: check the timing</b>`,
      ...list.map((a) => `• ${esc(what(a))}`),
      '', 'Check the group chat for your lesson time and venue.', '', `<a href="${APP_URL(env)}">Open roster</a>`].join('\n'),
    push: JSON.stringify({ title: `⏰ ${SLOT_LABEL[slot]} lesson: check the timing`, body: `${list.map(what).join(' · ')}. Check the group chat for time and venue.` }),
  }));
  if (alerts.length) {
    await db.prepare(`insert into outbox(instructor_id, html, push) select value->>'id', value->>'html', value->>'push' from json_each(?)`)
      .bind(JSON.stringify(alerts)).run();
  }
  return { kind: 'check', slot, date, people: alerts.length };
}

export async function queueReminders(env, kind) {
  const db = env.DB;
  const date = kind === 'evening' ? sgDate(1) : sgDate(0);
  const rows = (await all(db, `select a.company, a.instructor_id, a.slots, a.lessons, a.info from assignments a
    left join contacts c on c.instructor_id = a.instructor_id
    where a.date = ? and coalesce(c.nightly_reminder, 1) = 1`, date)).map(asAssignment);

  const by = new Map();
  // leave / OIL / MC for the named person (morning + evening): "you're not on PT"
  const rem = new Map();
  {
    const rr = await all(db, `select r.instructor_id, r.text from remarks r left join contacts c on c.instructor_id = r.instructor_id
      where r.date = ? and r.instructor_id is not null and coalesce(c.nightly_reminder, 1) = 1`, date);
    for (const r of rr) { rem.set(r.instructor_id, [...(rem.get(r.instructor_id) || []), r.text]); if (!by.has(r.instructor_id)) by.set(r.instructor_id, []); }
  }
  for (const r of rows) {
    const a = r;
    if (!by.has(r.instructor_id)) by.set(r.instructor_id, []);
    by.get(r.instructor_id).push(a);
  }

  const head = kind === 'morning' ? `☀️ <b>Today, ${fmtDate(date)}</b>` : `🌙 <b>Tomorrow, ${fmtDate(date)}</b>`;
  const title = kind === 'morning' ? `Today, ${fmtDate(date)}` : `Tomorrow, ${fmtDate(date)}`;

  const IPPT_NOTE = '🏃 <b>IPPT tomorrow</b>: check the IPPT time and the HL (ferry) time.';
  const alerts = [...by].map(([id, list]) => {
    const ippt = kind === 'evening' && list.some(hasIppt);
    return {
      id,
      html: [head, ...(rem.get(id) || []).map((t) => `🌴 <b>${esc(t)}</b>${/\b(am|pm|mid)/i.test(t) ? '' : ', not on PT'}`),
        ...list.map((a) => `• ${esc(a.company)}: ${esc(describe(a))}`), ...(ippt ? ['', IPPT_NOTE] : []), '', `<a href="${APP_URL(env)}">Open roster</a>`].join('\n'),
      push: JSON.stringify({ title: ippt ? `${title} · IPPT` : title,
        body: [...(rem.get(id) || []), ...list.map((a) => `${a.company}: ${describe(a)}`), ...(ippt ? ['IPPT: check IPPT and HL (ferry) time'] : [])].join(' · ') }),
    };
  });
  if (alerts.length) {
    await db.prepare(`insert into outbox(instructor_id, html, push) select value->>'id', value->>'html', value->>'push' from json_each(?)`)
      .bind(JSON.stringify(alerts)).run();
  }
  return { kind, date, people: alerts.length };
}
