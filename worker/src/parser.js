// Parser for the BMTC deployment sheet (one tab per week).
// Works on a 2D grid of cell values as returned by the Google Sheets API
// (valueRenderOption=UNFORMATTED_VALUE, dateTimeRenderOption=SERIAL_NUMBER).
// Shared by the sync edge function (Deno) and local tests (Node).

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// Rows in column A that are never company blocks.
const NOT_BLOCK = /^(coy|s\/no|0\/12|sch\s*\d.*|sch1\/2|staff remarks)$/i;

const NOTE_WORDS = /\boil\b|off in lieu|no pt|deepavali|hari raya|christmas|new year|chinese new|vesak|good friday|national day|labour|ph\b|public holiday|enlist|camp|\bday\b|ifc|holiday|briefing|meeting|conf|\bfis?\b|leave|cancel|stand ?down|book ?out|range|route|march|exercise|ex\b|tbc|nil|mess|candidates|interview|sfts?|mfts?/i;

export const SLOT_ORDER = ['AM', 'MID1', 'MID2', 'PM'];
export const SLOT_LABEL = { AM: 'AM', MID1: 'Mid 1', MID2: 'Mid 2', PM: 'PM' };

const str = (v) => (v === null || v === undefined ? '' : String(v)).replace(/\s+/g, ' ').trim();

export function serialToISO(n) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(Number(n)) * 86400000);
  return d.toISOString().slice(0, 10);
}

const shift = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

function cellDate(v) {
  if (typeof v === 'number' && v > 30000 && v < 80000) return serialToISO(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = str(v);
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  return null;
}

// "19 Oct - 25 Oct 26", "09  June -  15 June 25", "29 Dec - 04 Jan 26" -> start date ISO (best effort)
export function tabStartDate(title) {
  const t = str(title).toLowerCase();
  // "02 Nov - 8 Nov 26", and (from 2027) "28 Dec 26 - 03 Jan 27" with a year on both dates
  const m = t.match(/^(\d{1,2})\s*([a-z]+)\s*(\d{2,4})?\s*-\s*(\d{1,2})\s*([a-z]+)\s*(\d{2,4})$/);
  if (!m) return null;
  const m1 = MONTHS[m[2].slice(0, 3)], m2 = MONTHS[m[5].slice(0, 3)];
  if (m1 === undefined || m2 === undefined) return null;
  const full = (v) => { const n = +v; return n < 100 ? n + 2000 : n; };
  const y = full(m[6]);
  const y1 = m[3] ? full(m[3]) : m1 > m2 ? y - 1 : y; // no start year: a week spanning new year takes the end date's year
  return new Date(Date.UTC(y1, m1, +m[1])).toISOString().slice(0, 10);
}

// ---- name / slot tokenising ----

const SLOT_WORDS = {
  am: ['AM'], pm: ['PM'], mid: ['MID1', 'MID2'], mid1: ['MID1'], mid2: ['MID2'],
};

function normKey(s) { return str(s).toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim(); }

// roster: [{ id, name, aliases: [] }]
export function buildMatcher(roster) {
  const map = new Map(); // normalized phrase -> id
  let maxWords = 1;
  for (const p of roster) {
    for (const n of [p.name, ...(p.aliases || [])]) {
      const k = normKey(n);
      if (!k) continue;
      map.set(k, p.id);
      maxWords = Math.max(maxWords, k.split(' ').length);
    }
  }
  return { map, maxWords };
}

// Parse one instructor cell like "Wesley/Zul PM", "Faizal(am) / Ahmad (pm)", "Aswad/AM/MID2",
// "Vicknesh, Shaf, Fazli(am)", "Darwisy(Mid pm)", "Latfi/Kelvin AM/Mid".
// A slot qualifier applies to every name since the previous qualifier. No qualifier = whole day.
export function parseNameCell(text, matcher) {
  const raw = str(text);
  // split "mid1"/"mid 1" etc. into tokens
  const prepared = raw
    .replace(/mid\s*([12])/gi, ' mid$1 ')
    // "Mid AM" / "Mid PM" are the team's names for Mid 1 / Mid 2. ("AM/Mid" and "Mid/PM", with a slash, are two slots.)
    .replace(/mid\s*am\b/gi, ' mid1 ')
    .replace(/mid\s*pm\b/gi, ' mid2 ')
    .replace(/[\/,&()+]|\band\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = prepared ? prepared.split(' ') : [];
  const people = []; // {id, slots:Set|null}
  const unknown = [];
  let pending = [];
  let lastGroup = [];
  let cur = [];
  const flush = () => { if (cur.length) { unknown.push(cur.join(' ')); cur = []; } };
  let i = 0;
  while (i < words.length) {
    const w = words[i].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (SLOT_WORDS[w]) {
      flush();
      const target = pending.length ? pending : lastGroup;
      for (const p of target) { p.slots = p.slots || new Set(); SLOT_WORDS[w].forEach((s) => p.slots.add(s)); if (w === 'mid') p.plain = true; if (/^mid./.test(w)) p.exact = true; }
      if (pending.length) { lastGroup = pending; pending = []; }
      i++; continue;
    }
    let matched = false;
    for (let n = Math.min(matcher.maxWords, words.length - i); n >= 1; n--) {
      const phrase = normKey(words.slice(i, i + n).join(' '));
      if (phrase && matcher.map.has(phrase)) {
        const id = matcher.map.get(phrase);
        let p = people.find((x) => x.id === id);
        if (!p) { p = { id, slots: null }; people.push(p); }
        pending.push(p);
        flush();
        i += n; matched = true; break;
      }
    }
    if (!matched) {
      // a slot glued to a name, e.g. "AzfarPM" or "Kelvinam": split it, but only when the front part is a known name
      const glued = /^([A-Za-z]{2,}?)(am|pm|mid[12]?)$/i.exec(words[i]);
      if (glued && matcher.map.has(normKey(glued[1]))) { words.splice(i, 1, glued[1], glued[2]); continue; }
      const clean = words[i].replace(/[^A-Za-z]/g, '');
      if (clean && clean.length > 1) cur.push(clean); else flush();
      i++;
    }
  }
  flush();
  return {
    people: people.map((p) => ({ id: p.id, slots: p.slots ? SLOT_ORDER.filter((s) => p.slots.has(s)) : null, plainMid: !!p.plain && !p.exact })),
    unknown,
  };
}

// ---- tab parsing ----

function slotFromHeader(h) {
  const s = str(h).toLowerCase().replace(/\s+/g, '');
  if (s === 'am') return 'AM';
  if (s === 'pm') return 'PM';
  if (s === 'mid1' || s === 'midam') return 'MID1';
  if (s === 'mid2' || s === 'midpm') return 'MID2';
  return null;
}

/**
 * Parse a weekly tab.
 * Returns {
 *   days: [{date, col}],
 *   companies: [{name, school, order}],
 *   assignments: [{date, company, instructor_id, slots|null, lessons: {AM:..}, raw}],
 *   notes: [{date, company, text}],      // e.g. "NO PT", "Field Camp", lessons with nobody named
 *   remarks: [{date, instructor_id|null, text}],
 *   roster: [{name, school}],             // roster list at the bottom of the tab
 *   unknown: [{date, company, cell, words}]
 * }
 */
export function parseTab(grid, roster, marks = []) {
  const matcher = buildMatcher(roster);
  const markAt = new Map(marks.map(([r, c, struck, note]) => [`${r},${c}`, { struck, note }]));
  // A cell split into the text that still counts and the text that is struck out
  const cell = (r, c) => {
    const raw = String(G(r, c) ?? ''), m = markAt.get(`${r},${c}`);
    if (!m || !raw.trim()) return { live: str(raw), gone: '', note: '' };
    if (m.struck === true) return { live: '', gone: str(raw), note: m.note };
    let live = '', gone = '', at = 0;
    for (const [from, to] of m.struck) {
      live += raw.slice(at, from) + ' '; gone += raw.slice(from, to) + ' '; at = to;
      // "Amin(am) / Faizal(pm)" with only Faizal struck: his "(pm)" goes with him (after "&" it is shared, so it stays)
      if (/(^|\/)\s*$/.test(raw.slice(0, from))) at += raw.slice(to).match(/^\s*\([^)]*\)/)?.[0].length || 0;
    }
    return { live: str(live + raw.slice(at)).replace(/^[\s\/,&]+|[\s\/,&]+$/g, ''), gone: str(gone), note: m.note };
  };
  const G = (r, c) => (grid[r] && grid[r][c] !== undefined ? grid[r][c] : '');
  const nRows = grid.length;
  const nCols = Math.max(...grid.map((r) => r.length), 0);

  // Header row = first row containing "Date/Day"
  let hdr = -1;
  for (let r = 0; r < Math.min(nRows, 10) && hdr < 0; r++) {
    for (let c = 0; c < nCols; c++) if (str(G(r, c)).toLowerCase() === 'date/day') { hdr = r; break; }
  }
  if (hdr < 0) return null;

  const dayCols = [];
  for (let c = 0; c < nCols; c++) if (str(G(hdr, c)).toLowerCase() === 'date/day') dayCols.push(c);

  // Slot label per column: from main header, falling back to any later section header row
  const sectionHdrRows = [hdr];
  for (let r = hdr + 1; r < nRows; r++) if (/^sch\s*\d/i.test(str(G(r, 0))) && str(G(r, 1)).toLowerCase() === 's/no') sectionHdrRows.push(r);
  const slotOf = {};
  for (let c = 0; c < nCols; c++) {
    for (const r of sectionHdrRows) { const s = slotFromHeader(G(r, c)); if (s) { slotOf[c] = s; break; } }
  }

  // Dates: the row under the header (or the next row that has a date under the first day col)
  let dateRow = hdr + 1;
  while (dateRow < hdr + 4 && !dayCols.some((c) => cellDate(G(dateRow, c)))) dateRow++;
  // The day columns are consecutive, so a date cell that is blank, typed as text or wrong is worked out from the others.
  const votes = new Map();
  dayCols.forEach((c, i) => { const d = cellDate(G(dateRow, c)); if (d) { const s = shift(d, -i); votes.set(s, (votes.get(s) || 0) + 1); } });
  const first = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0];
  const days = first ? dayCols.map((c, i) => ({ col: c, date: shift(first, i) })) : [];
  const slotColsFor = (dayIdx) => {
    const start = days[dayIdx].col + 1;
    const end = dayIdx + 1 < days.length ? days[dayIdx + 1].col : start + 4;
    const out = [];
    for (let c = start; c < end; c++) if (slotOf[c]) out.push({ c, slot: slotOf[c] });
    return out;
  };

  // Walk column A for blocks
  const labels = [];
  for (let r = dateRow + 1; r < nRows; r++) {
    const a = str(G(r, 0));
    if (a) labels.push({ r, a });
  }

  const companies = [], assignments = [], notes = [], remarks = [], rosterRows = [], unknown = [];
  let school = 'Sch 1';
  let order = 0;

  for (let i = 0; i < labels.length; i++) {
    const { r, a } = labels[i];
    const next = i + 1 < labels.length ? labels[i + 1].r : nRows;
    const sch = a.match(/^sch\s*(\d)$/i);
    if (sch && str(G(r, 1)).toLowerCase() === 's/no') { school = `Sch ${sch[1]}`; continue; }

    // Roster rows at the bottom: "Sch1/2" | n | Name
    if (/^sch\s*[\d\/]+$/i.test(a) && str(G(r, 1)) !== 'S/No' && str(G(r, 2))) {
      rosterRows.push({ name: str(G(r, 2)), school: a.replace(/\s+/g, ' ') });
      continue;
    }

    if (/^staff remarks$/i.test(a)) {
      for (let rr = r; rr < next; rr++) {
        days.forEach((d) => {
          const t = cell(rr, d.col).live;
          if (!t) return;
          const p = parseNameCell(t, matcher);
          // "Ziv & Syasya (AL)" is leave for both of them
          for (const id of p.people.length ? p.people.map((x) => x.id) : [null]) remarks.push({ date: d.date, instructor_id: id, text: t });
        });
      }
      continue;
    }
    if (NOT_BLOCK.test(a)) continue;

    // A company / duty block. Limit to 15 rows so stray rows far below don't attach.
    const end = Math.min(next, r + 15);
    const name = a;
    companies.push({ name, school: name === 'BMTC' || name === 'Reserves' ? 'BMTC' : school, order: order++ });

    days.forEach((d, di) => {
      const slotCols = slotColsFor(di);
      const lessons = {};
      for (const { c, slot } of slotCols) {
        const x = cell(r, c);
        const t = x.live || (x.gone && struckText(x.gone, x.note));
        if (t) lessons[slot] = lessons[slot] ? `${lessons[slot]} / ${t}` : t;
      }
      const dayNotes = [], struckOut = [];
      for (let rr = r; rr < end; rr++) {
        const { live: t, gone } = cell(rr, d.col);
        // A struck-out name: that FI's slot is cancelled. (On the Reserves row it just means no longer on standby.)
        if (gone && name !== 'Reserves') {
          const whole = parseNameCell(str(G(rr, d.col)), matcher).people; // "Ariffin & Faiz(pm)": the slot may sit outside the struck part
          for (const { id, slots } of parseNameCell(gone, matcher).people) struckOut.push({ id, slots: slots || whole.find((x) => x.id === id)?.slots || null, raw: str(G(rr, d.col)) });
        }
        if (!t) continue;
        const p = parseNameCell(t, matcher);
        if (!p.people.length) {
          dayNotes.push(t);
          // looks like a person nobody recognises (e.g. "Kelvin AM") rather than a note like "NO PT"
          if (p.unknown.length && p.unknown.length <= 4 && !/\d/.test(t) && !NOTE_WORDS.test(t)) {
            unknown.push({ date: d.date, company: name, cell: t, words: p.unknown });
          }
          continue;
        }
        if (p.unknown.length) unknown.push({ date: d.date, company: name, cell: t, words: p.unknown });
        // a plain "Mid" means whichever Mid slot actually has a lesson that day ("Mid 1", "Mid PM" etc. are taken as written)
        for (const person of p.people) {
          if (person.plainMid && !!lessons.MID1 !== !!lessons.MID2) person.slots = person.slots.filter((s) => s !== (lessons.MID1 ? 'MID2' : 'MID1'));
          const existing = assignments.find((x) => x.date === d.date && x.company === name && x.instructor_id === person.id);
          if (existing) {
            if (existing.slots && person.slots) existing.slots = SLOT_ORDER.filter((s) => existing.slots.includes(s) || person.slots.includes(s));
            else existing.slots = null;
            continue;
          }
          assignments.push({ date: d.date, company: name, instructor_id: person.id, slots: person.slots, lessons, raw: t });
        }
      }
      // Extra non-name rows inside slot columns (e.g. BMTC event details) — keep as notes
      for (let rr = r + 1; rr < end; rr++) {
        for (const { c } of slotCols) { const t = cell(rr, c).live; if (t) dayNotes.push(t); }
      }
      for (const x of struckOut) {
        if (assignments.some((a) => a.date === d.date && a.company === name && a.instructor_id === x.id)) continue; // also listed normally
        assignments.push({ date: d.date, company: name, instructor_id: x.id, slots: x.slots, lessons, raw: x.raw, info: CANCELLED });
      }
      const here = assignments.filter((x) => x.date === d.date && x.company === name);
      for (const a of here) {
        // BMTC row = ad-hoc events: keep the time/venue lines with each person's entry
        if (name === 'BMTC' && dayNotes.length && a.info !== CANCELLED) a.info = dayNotes.join(' · ');
      }
      const hasAnyone = assignments.some((x) => x.date === d.date && x.company === name);
      if (!hasAnyone && Object.keys(lessons).length) dayNotes.push(...Object.entries(lessons).map(([s, t]) => `${SLOT_LABEL[s]}: ${t}`));
      if (dayNotes.length) notes.push({ date: d.date, company: name, text: dayNotes.join(' · ') });
    });
  }

  return { days, companies, assignments, notes, remarks, roster: rosterRows, unknown };
}

// ---- struck-out lessons and slots ----
// A struck-out lesson's text starts with one of these. Swapped: there is still a lesson to run. Moved / cancelled: nothing in this slot.
export const CANCELLED = '❌'; // also the `info` of an FI whose own name is struck out
export const MOVED = '📅', SWAPPED = '🔁';

// What a note says happened to a struck-out lesson. Notes pile up over time, so the last thing it says wins:
// "Cancelled. Changed to ST" -> swapped to ST; "Change fm p7-8 to p9-10. Cancelled" -> cancelled.
export function readNote(note) {
  const END = String.raw`(?=\s*(?:\bdue\b|\bas\b|\bconfirm|\bcomfirm|\bupdated\b|\bsign|\bself\b|\bcancel|\bfm\b|[,;<(]|\.(?:\s|$)|$))`;
  const WHEN = /^(?:the\s+)?(?:p\s?\d|\d{1,2}\s?[\/.:-]\s?\d|\d{1,2}(?:st|nd|rd|th)\b|\d{3,4}\s?h|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|(?:am|pm|mid|mon|tue|wed|thu|fri|sat|sun|next|tomorrow)\b)/i;
  const found = [];
  const scan = (re, fn) => { for (const m of note.matchAll(re)) found.push({ at: m.index, ...fn(m) }); };
  scan(/cancel/gi, () => ({ kind: CANCELLED }));
  scan(new RegExp(String.raw`\b(?:change|changed|replace|replaced|swap|swapped|convert|converted)\s+(?:to|by|with|into)\s+(.+?)${END}`, 'gi'),
    (m) => ({ kind: WHEN.test(m[1]) ? MOVED : SWAPPED, to: m[1] }));
  scan(new RegExp(String.raw`\b(?:shift|shifted|move|moved|push|pushed|bring forward|brought forward|post\W?poned?|re-?s\w*edul\w*)\b(?:\s+(?:fm|from)\s+[^.]+?(?=\s+to\b))?(?:\s+to\s+(?:the\s+)?(.+?)${END})?`, 'gi'),
    (m) => ({ kind: MOVED, to: m[1] }));
  const last = found.sort((x, y) => x.at - y.at).pop() || { kind: CANCELLED };
  return { kind: last.kind, to: last.to ? last.to.replace(/[:()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) : '' };
}
// "FL 9" + "TKPS, change to PX" -> "🔁 PX (was FL 9): TKPS, change to PX"
// "SOC 2" + "Shifted to 22/7/26"  -> "📅 SOC 2 (moved to 22/7/26): Shifted to 22/7/26"
// "SOC 2" + "TKPS"                -> "❌ SOC 2: Cancelled (TKPS)"
function struckText(lesson, note) {
  const { kind, to } = readNote(note);
  lesson = lesson.replace(/:\s/g, ' ');
  if (kind === SWAPPED) return `${SWAPPED} ${to} (was ${lesson}): ${note}`;
  if (kind === MOVED) return `${MOVED} ${lesson} (${to ? `moved to ${to}` : /post\W?pon/i.test(note) ? 'postponed' : 'moved'}): ${note}`;
  return `${CANCELLED} ${lesson}: ${/cancel/i.test(note) ? note : `Cancelled${note ? ` (${note})` : ''}`}`;
}
const isOff = (t) => String(t || '').startsWith(CANCELLED) || String(t || '').startsWith(MOVED);
export const lessonOff = (a, slot) => a.info === CANCELLED || isOff(a.lessons?.[slot]);
// The lesson actually being run, without what it was before or the note
export const lessonNow = (t) => String(t || '').replace(/^🔁 (.*?) \(was .*$/u, '$1');

// Stable key + comparable value for diffing
export function assignmentKey(a) { return `${a.date}|${a.company}|${a.instructor_id}`; }
export function assignmentSig(a) {
  const slots = a.slots ? a.slots.join(',') : 'ALL';
  const relevant = a.slots ? a.slots : SLOT_ORDER;
  const lessons = relevant.map((s) => (a.lessons[s] ? `${s}=${a.lessons[s]}` : '')).filter(Boolean).join(';');
  return `${slots}#${lessons}#${a.info || ''}`;
}

// Human description of what an instructor is doing in an assignment
export function describe(a) {
  const all = a.slots || SLOT_ORDER.filter((s) => a.lessons?.[s]);
  const saidAlready = all.length && all.every((s) => isOff(a.lessons?.[s]));
  if (a.info === CANCELLED && !saidAlready) return `${CANCELLED} Cancelled for you (${describe({ ...a, info: null })})`;
  if (a.company === 'BMTC') {
    const what = Object.values(a.lessons || {}).filter(Boolean).join(' / ') || 'Event';
    return `📌 ${what}${a.info ? ` (${a.info})` : ''}`;
  }
  if (a.company === 'Reserves') return `Reserve standby ${a.slots ? a.slots.map((s) => SLOT_LABEL[s]).join('/') : 'all day'}`;
  const relevant = a.slots || SLOT_ORDER.filter((s) => a.lessons[s]);
  const parts = relevant.map((s) => (a.lessons[s] ? `${SLOT_LABEL[s]} ${a.lessons[s]}` : SLOT_LABEL[s]));
  if (!parts.length) return a.slots ? a.slots.map((s) => SLOT_LABEL[s]).join('/') : 'full day';
  return parts.join(', ');
}

/**
 * Diff two lists of assignments (old snapshot vs new) for dates >= fromDate.
 * Returns [{type:'added'|'removed'|'changed', instructor_id, date, company, before, after}]
 */
export function diffAssignments(oldList, newList, fromDate) {
  const o = new Map(oldList.filter((a) => a.date >= fromDate).map((a) => [assignmentKey(a), a]));
  const n = new Map(newList.filter((a) => a.date >= fromDate).map((a) => [assignmentKey(a), a]));
  const out = [];
  for (const [k, a] of n) {
    const b = o.get(k);
    if (!b) out.push({ type: 'added', instructor_id: a.instructor_id, date: a.date, company: a.company, before: null, after: a });
    else if (assignmentSig(a) !== assignmentSig(b)) out.push({ type: 'changed', instructor_id: a.instructor_id, date: a.date, company: a.company, before: b, after: a });
  }
  for (const [k, b] of o) if (!n.has(k)) out.push({ type: 'removed', instructor_id: b.instructor_id, date: b.date, company: b.company, before: b, after: null });
  return out.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
}
