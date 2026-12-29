// The API (Cloudflare Worker "bmtc-roster-api", see worker/). Signed-in phones keep a session token.
const API = 'https://bmtc-roster-api.zuhair-bcc.workers.dev/api';
const TOKEN_KEY = 'bmtc_session';
const getToken = () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } };
const setToken = (t) => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch {} };

const SLOTS = ['AM', 'MID1', 'MID2', 'PM'];
const SLOT_LABEL = { AM: 'AM', MID1: 'Mid 1', MID2: 'Mid 2', PM: 'PM' };
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const S = { me: null, people: [], byId: new Map(), companies: [], config: {}, gridDate: null, school: 'All', adminTab: 'people', changesSeen: 0 };
const $app = document.getElementById('app');

// ---------- utils ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function sgToday(off = 0) { return new Date(Date.now() + 8 * 3600e3 + off * 86400e3).toISOString().slice(0, 10); }
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function fmt(iso, long) { const d = new Date(iso + 'T00:00:00Z'); return long ? `${DOW[d.getUTCDay()]}, ${d.getUTCDate()} ${MON[d.getUTCMonth()]}` : `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; }
function rel(iso) { return iso === sgToday() ? 'Today' : iso === sgToday(1) ? 'Tomorrow' : iso === sgToday(-1) ? 'Yesterday' : ''; }
function ago(ts) { const s = (Date.now() - new Date(ts)) / 1000; if (s < 90) return 'just now'; if (s < 3600) return `${Math.round(s / 60)} min ago`; if (s < 86400) return `${Math.round(s / 3600)} h ago`; return `${Math.round(s / 86400)} d ago`; }
function toast(msg) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), 3200); }
const OFF = '❌'; // starts a cancelled lesson's text; an FI whose own name is struck out has it as info
const isOff = (t) => /^(❌|📅)/u.test(t || '');
// A struck-out lesson: "🔁 PX (was FL 9): note", "📅 SOC 2 (moved to 22/7/26): note", "❌ SOC 2: note"
function readStruck(t) {
  const m = String(t || '').match(/^(❌|📅|🔁) (.*?)(?: \((was|moved to|moved|postponed) ?(.*?)\))?: (.*)$/u);
  if (!m) return null;
  return { tag: m[1], name: m[2], how: m[3] || 'cancelled', extra: m[4] || '', note: m[1] === OFF ? m[5].replace(/^Cancelled(?: \((.*)\))?$/, '$1') : m[5] };
}
function describe(a) {
  if (!a) return '';
  if (a.text) return a.text; // staff remark (leave / OIL / MC)
  const all = a.slots || SLOTS.filter((s) => a.lessons?.[s]);
  if (a.info === OFF && !(all.length && all.every((s) => isOff(a.lessons?.[s])))) return `${OFF} Cancelled for you (${describe({ ...a, info: null })})`;
  if (a.company === 'BMTC') return `${Object.values(a.lessons || {}).filter(Boolean).join(' / ') || 'Event'}${a.info ? ` (${a.info})` : ''}`;
  if (a.company === 'Reserves') return `Reserve standby ${a.slots ? a.slots.map((x) => SLOT_LABEL[x]).join('/') : 'all day'}`;
  const rel = a.slots || SLOTS.filter((s) => a.lessons?.[s]);
  const parts = rel.map((s) => (a.lessons?.[s] ? `${SLOT_LABEL[s]} ${a.lessons[s]}` : SLOT_LABEL[s]));
  return parts.length ? parts.join(', ') : 'Full day';
}
async function api(action, body = {}) {
  const token = getToken();
  const r = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, ...body }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) { const e = new Error(j.error || `Request failed (${r.status})`); e.status = r.status; throw e; }
  return j;
}
const icon = {
  me: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 4v17M14 4v17"/></svg>',
  set: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  leave: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M9 15l2 2 4-4"/></svg>',
  admin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/></svg>',
};
const MARK = '<svg class="mark" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#3d5a2e"/><path d="M14 22h36M14 32h36M14 42h24" stroke="#e3ead9" stroke-width="5" stroke-linecap="round"/><circle cx="46" cy="42" r="5" fill="#f0a16a"/></svg>';

// ---------- auth ----------
function startSession(session) {
  setToken(session);
  history.replaceState(null, '', location.pathname + '#me');
  location.reload();
}

async function boot() {
  const j = location.hash.match(/join=([A-Za-z0-9_-]+)/);
  if (j) {
    if (!getToken()) return renderJoin(j[1]);
    history.replaceState(null, '', location.pathname + '#me');
  }
  const m = location.hash.match(/login=([A-Za-z0-9_-]+)/);
  if (m) {
    $app.innerHTML = '<div class="spin"></div>';
    try {
      setToken(null);
      const { session } = await api('exchange-login', { code: m[1] });
      setToken(session);
      history.replaceState(null, '', location.pathname + '#me');
    } catch (e) {
      history.replaceState(null, '', location.pathname);
      return renderLogin(e.message);
    }
  }
  if (!getToken()) return renderLogin();
  let me;
  try { ({ me } = await api('me')); }
  catch (e) {
    if (e.status === 401) { setToken(null); return renderLogin('You were signed out. Sign in with your name and PIN.'); }
    $app.innerHTML = `<div class="login">${MARK}<h1>BMTC Roster</h1><div class="banner">${esc(e.message)}</div><button class="btn primary block" onclick="location.reload()">Try again</button></div>`;
    return;
  }
  S.me = me;
  await loadBase();
  registerSW();
  window.addEventListener('hashchange', route);
  route();
}

async function renderLogin(err) {
  $app.innerHTML = `<div class="login">
    ${MARK}
    <h1>BMTC Roster</h1>
    <p class="muted">PT deployment schedule for BMTC instructors.</p>
    ${err ? `<div class="banner">${esc(err)}</div>` : ''}
    <form id="lf" style="text-align:left;margin-top:18px">
      <label class="small muted">Your name (as on the roster)</label>
      <input type="text" id="ln" autocomplete="username" autocapitalize="words" required>
      <label class="small muted" style="display:block;margin-top:10px">PIN</label>
      <input type="password" id="lp" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="current-password" required>
      <button class="btn primary block" style="margin-top:14px">Sign in</button>
    </form>
    <p class="small muted" style="margin-top:14px">First time? Open the join link posted in your team group.<br>Forgot your PIN? Ask an admin to reset it.</p>
  </div>`;
  document.getElementById('lf').onsubmit = async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button'); btn.disabled = true;
    try {
      const { session } = await api('pin-login', { name: document.getElementById('ln').value, pin: document.getElementById('lp').value });
      startSession(session);
    } catch (err2) { toast(err2.message); btn.disabled = false; }
  };
}

async function renderJoin(code) {
  $app.innerHTML = '<div class="spin"></div>';
  let names;
  try { ({ names } = await api('join-names', { code })); }
  catch (e) { history.replaceState(null, '', location.pathname); return renderLogin(e.message); }
  $app.innerHTML = `<div class="login">
    ${MARK}
    <h1>Join BMTC Roster</h1>
    <p class="muted">See your PT deployment schedule and get alerts when it changes.</p>
    <form id="jf" style="text-align:left;margin-top:18px">
      <label class="small muted">1. Pick your name</label>
      <select id="jn" required><option value="">Choose…</option>${names.map((n) => `<option value="${n.id}">${esc(n.name)}</option>`).join('')}</select>
      <label class="small muted" style="display:block;margin-top:10px">2. Choose a 4–6 digit PIN</label>
      <input type="password" id="jp" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="new-password" required>
      <label class="small muted" style="display:block;margin-top:10px">Type the PIN again</label>
      <input type="password" id="jp2" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="new-password" required>
      <button class="btn primary block" style="margin-top:14px">Join</button>
    </form>
    <p class="small muted" style="margin-top:14px">Name not in the list? It's either already taken or not on the roster yet. Ask an admin.<br>Already joined? <a href="#" id="tologin">Sign in</a></p>
  </div>`;
  document.getElementById('tologin').onclick = (e) => { e.preventDefault(); history.replaceState(null, '', location.pathname); renderLogin(); };
  document.getElementById('jf').onsubmit = async (e) => {
    e.preventDefault();
    const pin = document.getElementById('jp').value, pin2 = document.getElementById('jp2').value;
    if (!/^[0-9]{4,6}$/.test(pin)) return toast('PIN must be 4 to 6 digits');
    if (pin !== pin2) return toast("The two PINs don't match");
    const btn = e.target.querySelector('button'); btn.disabled = true;
    try {
      const { session } = await api('join', { code, instructor_id: document.getElementById('jn').value, pin });
      startSession(session);
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
}

async function loadBase() {
  const b = await api('base');
  S.people = b.people || [];
  S.byId = new Map(S.people.map((x) => [x.id, x]));
  S.companies = b.companies || [];
  S.config = b.config || {};
}

// ---------- shell ----------
async function shell(active, html) {
  const tab = (id, label, ic, badge) => `<a href="#${id}" class="${active === id ? 'on' : ''}">${ic}${label}${badge ? `<span class="dot">${badge}</span>` : ''}</a>`;
  $app.innerHTML = `
    <header class="top"><span class="brand">BMTC Roster</span><span class="who">${esc(S.me.name)}</span></header>
    <main id="view">${html}</main>
    <nav class="tabs">
      ${tab('me', 'My roster', icon.me)}${tab('grid', 'All coys', icon.grid)}
      ${isCore() ? tab('leave', 'Leave', icon.leave) : ''}${tab('settings', 'Settings', icon.set)}${S.me.is_admin ? tab('admin', 'Admin', icon.admin) : ''}
    </nav>`;
}

function route() {
  const h = (location.hash.replace('#', '').split('&')[0]) || 'me';
  ({ me: viewMe, grid: viewGrid, leave: isCore() ? viewLeave : viewMe, settings: viewSettings, admin: S.me.is_admin ? viewAdmin : viewMe }[h] || viewMe)();
  window.scrollTo(0, 0);
}

// ---------- shared pieces ----------
// Colour-coded slot pills. On "My roster" (highlightAll) your own slots get an outline, the rest are faded.
function slotRow(lessons, mySlots, highlightAll) {
  const used = SLOTS.filter((s) => lessons?.[s] || (mySlots && mySlots.includes(s)));
  if (!used.length) return '';
  return `<div class="slots">${used.map((s) => {
    const mine = !mySlots || mySlots.includes(s);
    const cls = highlightAll ? (mine ? 'mine' : 'dim') : '';
    const x = readStruck(lessons?.[s]);
    if (x) {
      const note = x.note ? `<div class="why">${esc(x.note)}</div>` : '';
      return x.tag === '🔁'
        ? `<span class="slot ${s} ${cls}"><b>${SLOT_LABEL[s]}</b>🔁 <strong>${esc(x.name)}</strong> <s>${esc(x.extra)}</s>${note}</span>`
        : `<span class="slot off ${cls}"><b>${SLOT_LABEL[s]}</b><s>${esc(x.name)}</s> ${x.tag} ${esc(`${x.how[0].toUpperCase()}${x.how.slice(1)} ${x.extra}`.trim())}${note}</span>`;
    }
    return `<span class="slot ${s} ${cls}"><b>${SLOT_LABEL[s]}</b>${esc(lessons?.[s] || '—')}</span>`;
  }).join('')}</div>`;
}
// Category colours for staff remarks (MC / leave / off / course) and company notes (NO PT / events / holidays)
function remarkCat(t) {
  const x = String(t).toLowerCase();
  if (/\bmc\b|medical|hospital|\bhl\b/.test(x)) return 'cat-mc';
  if (/\boil\b|\boff\b|in lieu/.test(x)) return 'cat-off';
  if (/course|school|assessment|refresher|training|sfa|\btrg\b|\bict\b|\baes\b/.test(x)) return 'cat-crs';
  if (/\bal\b|\bul\b|\bnpl\b|\bccl\b|leave|\bloa\b|paternal|maternal|celebration|childcare/.test(x)) return 'cat-lv';
  return '';
}
function noteCat(t) {
  const x = String(t).toLowerCase();
  if (/deepavali|diwali|hari raya|christmas|new year|ny day|chinese new|vesak|good friday|national day|labour day|public holiday|\bph\b/.test(x)) return 'cat-hol';
  if (/no pt/.test(x)) return 'cat-nopt';
  if (/enlist|camp|ifc|field|route march|graduation|pop\b|ippt/.test(x)) return 'cat-ev';
  return '';
}
function personChip(id, slots, info) {
  const p = S.byId.get(id);
  const label = p ? p.name : '?';
  return `<span class="chip ${id === S.me.id ? 'me' : ''} ${info === OFF ? 'gone' : ''}">${esc(label)}${slots ? slots.map((s) => `<span class="st ${s}">${SLOT_LABEL[s]}</span>`).join('') : ''}</span>`;
}

// ---------- My roster ----------
async function viewMe() {
  await shell('me', '<div class="spin"></div>');
  const today = sgToday(), until = addDays(today, 20);
  const { mine, changes, remarks: myRemarks, others } = await api('my-roster');
  const byDate = new Map();
  for (const a of mine || []) { if (!byDate.has(a.date)) byDate.set(a.date, []); byDate.get(a.date).push(a); }
  const remarkByDate = new Map();
  for (const r of myRemarks || []) remarkByDate.set(r.date, [...(remarkByDate.get(r.date) || []), r.text]);
  for (const d of remarkByDate.keys()) if (!byDate.has(d)) byDate.set(d, []);

  const dayCard = (date, list, isToday) => `
    <div class="card ${isToday ? 'today' : ''}">
      <div class="row between"><span class="big">${rel(date) ? `${rel(date)} <span class="muted small" style="font-weight:500">${fmt(date)}</span>` : fmt(date, true)}</span>
      </div>
      ${(remarkByDate.get(date) || []).map((t) => `<div style="margin-top:10px"><span class="chip cat ${remarkCat(t) || 'cat-lv'}" style="font-size:14px;padding:5px 12px">🌴 ${esc(t)}${/\b(am|pm|mid)/i.test(t) ? '' : ' · not on PT'}</span></div>`).join('')}
      ${list.length ? list.map((a) => {
        const co = others.filter((o) => o.date === a.date && o.company === a.company);
        const own = a.slots ? Object.fromEntries(Object.entries(a.lessons || {}).filter(([k]) => a.slots.includes(k))) : a.lessons;
        const head = a.company === 'BMTC' ? '📌 Event' : a.company === 'Reserves' ? '🟡 Reserve standby' : esc(a.company);
        const body = a.company === 'BMTC'
          ? `<div style="margin-top:6px"><b>${esc(Object.values(a.lessons || {}).filter(Boolean).join(' / ') || 'Event')}</b>${a.info && a.info !== OFF ? `<div class="small muted">${esc(a.info)}</div>` : ''}</div>`
          : a.company === 'Reserves'
            ? `<div class="slots">${(a.slots || SLOTS).map((x) => `<span class="slot ${x} mine"><b>${SLOT_LABEL[x]}</b>standby</span>`).join('')}</div><div class="small muted">You'll get an alert if you're activated.</div>`
            : slotRow(own, a.slots, false);
        return `<div style="margin-top:12px">
          <div class="coy">${head}</div>
          ${a.info === OFF ? '<div style="margin-top:8px"><span class="chip bad">❌ Your name is struck out: cancelled for you</span></div>' : ''}
          ${body}
          <div class="row wrap" style="margin-top:8px;gap:4px"><span class="chip me ${a.info === OFF ? 'gone' : ''}">You${a.slots ? a.slots.map((x) => `<span class="st ${x}">${SLOT_LABEL[x]}</span>`).join('') : ''}</span>${co.length ? `<span class="small muted">with</span>${co.map((o) => personChip(o.instructor_id, o.slots, o.info)).join('')}` : ''}</div>
        </div>`;
      }).join('') : (remarkByDate.get(date) ? '' : '<div class="note">Nothing on the roster.</div>')}
    </div>`;

  let html = '';
  if (!S.config.bot_username) html += '';
  html += `<h1>${esc(S.me.name)}’s deployments</h1>`;
  html += dayCard(today, byDate.get(today) || [], true);
  const tom = sgToday(1);
  if (!byDate.has(tom)) html += dayCard(tom, [], false);
  const upcoming = [...byDate.keys()].filter((d) => d !== today && d <= until).sort();
  html += `<h2>Coming up</h2>`;
  html += upcoming.length ? upcoming.map((d) => dayCard(d, byDate.get(d), false)).join('') : '<div class="empty">No more slots in the next 3 weeks.</div>';

  if (changes?.length) {
    html += `<h2>Recent changes to your schedule</h2><div class="card">${changes.map((c) => { if (c.after?.activated) c.kind = 'activated'; return c; }).map((c) => `
      <div class="change ${c.kind === 'activated' ? 'removed' : c.kind}">
        <div><b>${fmt(c.date)}</b> · ${c.company === 'Remark' ? '🌴 Leave / off' : c.company === 'BMTC' ? '📌 Event' : esc(c.company)} ${c.kind === 'activated' ? '<span class="chip bad">🚨 activated</span>' : ''} ${c.last_minute ? '<span class="chip warn">last-minute</span>' : ''}</div>
        <div class="small">${c.kind === 'activated' ? 'From reserve → ' + esc(describe(c.after)) : c.kind === 'added' ? 'Added: ' + esc(describe(c.after)) : c.kind === 'removed' ? 'Removed (was ' + esc(describe(c.before)) + ')' : esc(describe(c.before)) + ' → <b>' + esc(describe(c.after)) + '</b>'}</div>
        <div class="small muted">${ago(c.created_at)}</div>
      </div>`).join('')}</div>`;
  }
  document.getElementById('view').innerHTML = html;
}

// ---------- All companies (day view) ----------
async function viewGrid() {
  if (!S.gridDate) S.gridDate = sgToday();
  await shell('grid', '<div class="spin"></div>');
  const d = S.gridDate;
  const { assignments: as, notes, remarks } = await api('day', { date: d });
  // week strip (Mon-Sun around the date)
  const dt = new Date(d + 'T00:00:00Z'); const mon = addDays(d, -((dt.getUTCDay() + 6) % 7));
  const strip = [-7, 0, 1, 2, 3, 4, 5, 6, 7].map((i) => addDays(mon, i));
  const schools = ['All', ...new Set(S.companies.map((c) => c.school).filter(Boolean))];
  const coys = S.companies.filter((c) => S.school === 'All' || c.school === S.school);

  let html = `<div class="row between" style="margin-bottom:8px"><h1 style="margin:0">${fmt(d, true)}</h1>${rel(d) ? `<span class="chip">${rel(d)}</span>` : ''}</div>
    <div class="daybar">${strip.map((x, i) => i === 0 ? `<button data-d="${x}">‹<small>prev wk</small></button>`
      : i === 8 ? `<button data-d="${x}">›<small>next wk</small></button>`
      : `<button data-d="${x}" class="${x === d ? 'on' : ''}">${DOW[new Date(x + 'T00:00:00Z').getUTCDay()]}<small>${new Date(x + 'T00:00:00Z').getUTCDate()}</small></button>`).join('')}</div>
    <div class="seg">${schools.map((s) => `<button data-s="${esc(s)}" class="${s === S.school ? 'on' : ''}">${esc(s)}</button>`).join('')}</div>
    <div class="legend">${SLOTS.map((x) => `<span class="slot ${x}" style="padding:2px 8px;font-size:12px"><b style="margin:0">${SLOT_LABEL[x]}</b></span>`).join('')}</div>`;

  if (isCore() && remarks?.length && (S.school === 'All')) {
    html += `<div class="card"><div class="small muted" style="margin-bottom:6px;font-weight:600">STAFF REMARKS</div><div class="row wrap" style="gap:4px">${remarks.map((r) => `<span class="chip cat ${remarkCat(r.text)}" ${r.instructor_id === S.me.id ? 'style="font-weight:700"' : ''}>${esc(r.text)}</span>`).join('')}</div></div>`;
  }
  let shown = 0;
  for (const c of coys) {
    const list = (as || []).filter((a) => a.company === c.name);
    const note = (notes || []).find((n) => n.company === c.name);
    if (!list.length && !note) continue;
    shown++;
    const lessons = list[0]?.lessons || {};
    const isMine = list.some((a) => a.instructor_id === S.me.id);
    const isRes = c.name === 'Reserves', isEvt = c.name === 'BMTC';
    html += `<div class="card ${isMine ? 'today' : ''}">
      <div class="row between"><span class="coy">${isRes ? '🟡 Reserves' : isEvt ? '📌 BMTC events' : esc(c.name)}</span><span class="small muted">${isRes || isEvt ? '' : esc(c.school || '')}</span></div>
      ${list.length && !isRes ? slotRow(lessons, null, false) : ''}
      ${list.length ? `<div class="row wrap" style="gap:4px;margin-top:8px">${list.sort((x, y) => (S.byId.get(x.instructor_id)?.name || '').localeCompare(S.byId.get(y.instructor_id)?.name || '')).map((a) => personChip(a.instructor_id, a.slots, a.info)).join('')}</div>` : ''}
      ${note ? (isRes ? `<div style="margin-top:8px"><span class="chip cat cat-mc">Short of manpower: ${esc(note.text)}</span></div>`
        : noteCat(note.text) ? `<div style="margin-top:8px"><span class="chip cat ${noteCat(note.text)}">${esc(note.text)}</span></div>` : `<div class="note">${esc(note.text)}</div>`) : ''}
    </div>`;
  }
  if (!shown) html += '<div class="empty">Nothing scheduled for this day.</div>';
  document.getElementById('view').innerHTML = html;
  document.querySelectorAll('[data-d]').forEach((b) => b.onclick = () => { S.gridDate = b.dataset.d; viewGrid(); });
  document.querySelectorAll('[data-s]').forEach((b) => b.onclick = () => { S.school = b.dataset.s; viewGrid(); });
}

// ---------- Leave (core team) ----------
function isCore() { return !!(S.me && (S.me.is_core || S.me.is_admin)); }
async function viewLeave() {
  await shell('leave', '<div class="spin"></div>');
  const from = sgToday(), to = addDays(from, 13);
  const { remarks: data } = await api('leave');
  const by = new Map();
  for (const r of data || []) { if (!by.has(r.date)) by.set(r.date, []); by.get(r.date).push(r); }
  const legend = [['cat-mc', 'MC / HL'], ['cat-lv', 'Leave'], ['cat-off', 'Off / OIL'], ['cat-crs', 'Course / school']]
    .map(([c, l]) => `<span class="chip cat ${c}">${l}</span>`).join('');
  let html = `<h1>Leave &amp; remarks</h1><p class="small muted">Who's away for the next 2 weeks, from the Staff Remarks rows. Only the core team and admins see this page.</p><div class="legend" style="margin-top:8px">${legend}</div>`;
  html += by.size ? [...by.entries()].map(([d, list]) => `<div class="card ${d === from ? 'today' : ''}">
      <div class="row between"><span class="big">${rel(d) ? `${rel(d)} <span class="muted small" style="font-weight:500">${fmt(d)}</span>` : fmt(d, true)}</span><span class="small muted">${list.length} away</span></div>
      <div class="row wrap" style="gap:4px;margin-top:8px">${list.sort((a, b) => (remarkCat(a.text) + a.text).localeCompare(remarkCat(b.text) + b.text)).map((r) => `<span class="chip cat ${remarkCat(r.text)}">${esc(r.text)}</span>`).join('')}</div>
    </div>`).join('') : '<div class="empty">No leave or remarks in the next 2 weeks.</div>';
  document.getElementById('view').innerHTML = html;
}

// ---------- Settings ----------
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;

async function viewSettings() {
  await shell('settings', '<div class="spin"></div>');
  const { contact: c } = await api('contact-get');
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window;
  let pushOn = false;
  if (pushSupported) { const reg = await navigator.serviceWorker.getRegistration(); pushOn = !!(await reg?.pushManager.getSubscription()); }
  const theme = (() => { try { return localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; } })();

  document.getElementById('view').innerHTML = `<h1>Settings</h1>
    <div class="card">
      <div class="row between"><div><b>Telegram alerts</b><div class="small muted">${c?.telegram_chat_id ? `Linked${c.telegram_username ? ' as @' + esc(c.telegram_username) : ''}` : 'Optional. The most reliable way to get last-minute changes.'}</div></div>
      ${c?.telegram_chat_id ? '<span class="chip ok">On</span>' : ''}</div>
      ${c?.telegram_chat_id ? '' : '<button class="btn primary" id="tg-on" style="margin-top:10px">Get alerts on Telegram</button><p class="small muted" id="tg-hint" style="display:none">Telegram opens: press <b>Start</b>. Then come back here.</p>'}
    </div>
    <div class="card">
      <div class="row between"><div><b>Phone notifications</b><div class="small muted">Shown by this app on your phone.</div></div>
      ${pushOn ? '<span class="chip ok">On</span>' : ''}</div>
      ${!pushSupported ? `<p class="small muted">${isIOS && !standalone ? 'On iPhone: tap Share → <b>Add to Home Screen</b>, open the app from there, then come back here.' : 'This browser does not support notifications.'}</p>`
        : pushOn ? '' : `<button class="btn primary" id="push-on" style="margin-top:10px">Turn on notifications</button>`}
    </div>
    <div class="card">
      <label class="tog"><span>Alerts on Telegram</span><input type="checkbox" data-k="notify_telegram" ${c?.notify_telegram !== false ? 'checked' : ''} ${c ? '' : 'disabled'}></label>
      <label class="tog"><span>Alerts as phone notifications</span><input type="checkbox" data-k="notify_push" ${c?.notify_push !== false ? 'checked' : ''} ${c ? '' : 'disabled'}></label>
      <label class="tog"><span>Daily reminders<div class="small muted">6:30am today · 7pm tomorrow · “check lesson timing” at 7am AM, 9am Mid 1, 12pm Mid 2, 2pm PM</div></span><input type="checkbox" data-k="nightly_reminder" ${c?.nightly_reminder !== false ? 'checked' : ''} ${c ? '' : 'disabled'}></label>
    </div>
    <div class="card"><label class="tog" style="border:0;padding:0"><span><b>Dark mode</b></span><input type="checkbox" id="theme" ${theme === 'dark' ? 'checked' : ''}></label></div>
    <div class="row" style="gap:8px;margin-top:14px">
      <button class="btn" id="test">Send test alert</button>
      <button class="btn danger" id="out" style="margin-left:auto">Sign out</button>
    </div>`;
  document.querySelectorAll('[data-k]').forEach((i) => i.onchange = async () => {
    try { await api('contact-set', { key: i.dataset.k, value: i.checked }); toast('Saved'); } catch (e) { toast(e.message); }
  });
  document.getElementById('push-on')?.addEventListener('click', enablePush);
  document.getElementById('tg-on')?.addEventListener('click', async (e) => {
    const w = window.open('', '_blank');
    try { const { link } = await api('telegram-link'); if (w) w.location = link; else location.href = link; document.getElementById('tg-hint').style.display = 'block'; }
    catch (err) { w?.close(); toast(err.message); }
  });
  document.getElementById('test').onclick = async () => { try { const r = await api('test-notify'); toast(r.ok ? 'Test alert sent' : 'No channel is set up yet'); } catch (e) { toast(e.message); } };
  document.getElementById('out').onclick = async () => { await api('sign-out').catch(() => {}); setToken(null); location.hash = ''; location.reload(); };
  document.getElementById('theme').onchange = (e) => { try { localStorage.setItem('theme', e.target.checked ? 'dark' : 'light'); } catch {} applyTheme(); };
}

function applyTheme() {
  let t = 'light'; try { t = localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'; } catch {}
  document.documentElement.setAttribute('data-theme', t);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', t === 'dark' ? '#1f2a1a' : '#3d5a2e');
}
applyTheme();

function b64ToU8(b64) { const p = '='.repeat((4 - (b64.length % 4)) % 4); const s = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, (c) => c.charCodeAt(0)); }
async function enablePush() {
  try {
    if (!S.config.vapid_public_key) throw new Error('Push is not configured');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notifications were blocked in browser settings');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(S.config.vapid_public_key) });
    await api('push-subscribe', { subscription: sub.toJSON() });
    toast('Notifications on'); viewSettings();
  } catch (e) { toast(e.message); }
}
function registerSW() { if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {}); }

// ---------- Admin ----------
async function viewAdmin() {
  await shell('admin', '<div class="spin"></div>');
  const tabs = [['people', 'People'], ['names', 'Unknown names'], ['setup', 'Sync & setup']];
  const head = `<h1>Admin</h1><div class="seg">${tabs.map(([k, l]) => `<button data-at="${k}" class="${S.adminTab === k ? 'on' : ''}">${l}</button>`).join('')}</div><div id="adm"></div>`;
  document.getElementById('view').innerHTML = head;
  document.querySelectorAll('[data-at]').forEach((b) => b.onclick = () => { S.adminTab = b.dataset.at; viewAdmin(); });
  ({ people: admPeople, names: admNames, setup: admSetup })[S.adminTab]();
}

async function admPeople() {
  await loadBase();
  const { contacts, joined: joinedIds } = await api('people-extra');
  const linked = new Map((contacts || []).map((c) => [c.instructor_id, c]));
  const joined = new Set(joinedIds || []);
  const el = document.getElementById('adm');
  const linkedCount = S.people.filter((p) => linked.get(p.id)?.telegram_chat_id).length;
  el.innerHTML = `<div class="card" id="team"><div class="spin" style="margin:6px auto"></div></div>
    <div class="row" style="gap:8px;margin-bottom:10px"><input type="search" id="q" placeholder="Search name"><button class="btn primary" id="add">Add</button></div>
    <p class="small muted">${S.people.filter((p) => p.active).length} on roster · ${S.people.filter((p) => joined.has(p.id)).length} joined · ${linkedCount} on Telegram</p>
    <div class="card list" id="plist"></div>`;
  const draw = (q = '') => {
    document.getElementById('plist').innerHTML = S.people.filter((p) => p.name.toLowerCase().includes(q.toLowerCase())).map((p) => {
      const c = linked.get(p.id);
      return `<div>
        <div class="row between"><div><b>${esc(p.name)}</b> ${p.is_admin ? '<span class="chip ok">admin</span>' : ''}${p.is_core ? '<span class="chip">core</span>' : ''} ${!p.active ? '<span class="chip bad">inactive</span>' : ''}
          <div class="small muted">${esc(p.school || 'No school')}${p.aliases?.length ? ' · also: ' + p.aliases.map(esc).join(', ') : ''}</div></div>
          <div class="row" style="gap:4px">${joined.has(p.id) ? '<span class="chip ok">joined</span>' : '<span class="chip">not joined</span>'}${c?.telegram_chat_id ? '<span class="chip">Telegram</span>' : ''}</div></div>
        <div class="row wrap" style="gap:6px;margin-top:8px">
          <button class="btn sm" data-edit="${p.id}">Edit</button>
          ${joined.has(p.id) && p.id !== S.me.id ? `<button class="btn sm" data-reset="${p.id}">Reset PIN</button>` : ''}
          ${(p.has_access || c?.telegram_chat_id || joined.has(p.id)) && p.id !== S.me.id ? `<button class="btn sm danger" data-rev="${p.id}">Remove access</button>` : ''}
        </div></div>`;
    }).join('');
    bind();
  };
  const bind = () => {
    document.querySelectorAll('[data-reset]').forEach((b) => b.onclick = async () => {
      const p = S.byId.get(b.dataset.reset);
      if (!confirm(`Reset ${p.name}'s PIN? They'll be signed out and can join again with the team link to set a new PIN.`)) return;
      try { await api('reset-pin', { instructor_id: p.id }); toast('PIN reset'); admPeople(); } catch (e) { toast(e.message); }
    });
    document.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => editPerson(S.byId.get(b.dataset.edit)));
    document.querySelectorAll('[data-rev]').forEach((b) => b.onclick = async () => {
      const p = S.byId.get(b.dataset.rev);
      if (!confirm(`Remove ${p.name}'s access now? They'll be signed out, their PIN cleared and Telegram alerts stopped. They can join again with the team link.`)) return;
      try { await api('revoke', { instructor_id: p.id }); toast('Access removed'); admPeople(); } catch (e) { toast(e.message); }
    });
  };
  drawTeam();
  document.getElementById('q').oninput = (e) => draw(e.target.value);
  document.getElementById('add').onclick = () => editPerson(null);
  draw();
}

async function drawTeam(action) {
  const box = document.getElementById('team'); if (!box) return;
  let r;
  try { r = action ? await api('team-link', action) : await api('team-link-status'); } catch (e) { box.innerHTML = `<b>Team join link</b><p class="small muted">${esc(e.message)}</p>`; return; }
  box.innerHTML = r.link ? `
    <div class="row between"><b>Team join link</b><span class="chip ok">on</span></div>
    <p class="small muted">Post this in the team's group chat. Each person opens it, picks their name and sets a PIN. Admins on Telegram get a message for every join.</p>
    <p><code class="k">${esc(r.link)}</code></p>
    <div class="row wrap" style="gap:6px">
      <button class="btn sm primary" id="t-copy">Copy</button>${navigator.share ? '<button class="btn sm" id="t-share">Share</button>' : ''}
      <button class="btn sm" id="t-new">New link</button><button class="btn sm danger" id="t-off">Turn off</button>
    </div>`
  : `<div class="row between"><b>Team join link</b><span class="chip">off</span></div>
    <p class="small muted">One link for the whole team instead of inviting people one by one. Turn it off once everyone has joined.</p>
    <button class="btn sm primary" id="t-on">Create team link</button>`;
  const msg = (l) => `Join BMTC Roster to see your PT deployment schedule and get alerts when it changes. Open the link, pick your name and set a PIN: ${l}`;
  box.querySelector('#t-on')?.addEventListener('click', () => drawTeam({}));
  box.querySelector('#t-new')?.addEventListener('click', () => { if (confirm('Make a new link? The current one stops working.')) drawTeam({ rotate: true }); });
  box.querySelector('#t-off')?.addEventListener('click', () => { if (confirm('Turn off the team link? People who already joined are not affected.')) drawTeam({ off: true }); });
  box.querySelector('#t-copy')?.addEventListener('click', async () => { try { await navigator.clipboard.writeText(msg(r.link)); toast('Copied with a short message'); } catch { toast('Copy failed, long-press the link'); } });
  box.querySelector('#t-share')?.addEventListener('click', () => navigator.share({ text: msg(r.link) }).catch(() => {}));
}

function editPerson(p) {
  const dlg = document.createElement('dialog');
  const schools = [...new Set(S.people.map((x) => x.school).filter(Boolean))].sort();
  dlg.innerHTML = `<div class="in"><div class="big">${p ? 'Edit ' + esc(p.name) : 'Add instructor'}</div>
    <label class="small muted">Name (as written in the sheet)</label><input type="text" id="e-n" value="${esc(p?.name || '')}">
    <label class="small muted" style="display:block;margin-top:8px">Other spellings in the sheet (comma separated)</label><input type="text" id="e-a" value="${esc((p?.aliases || []).join(', '))}">
    <label class="small muted" style="display:block;margin-top:8px">School</label>
    <input type="text" id="e-s" list="schools" value="${esc(p?.school || '')}"><datalist id="schools">${schools.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
    <label class="tog"><span>Core team (sees everyone's leave &amp; remarks)</span><input type="checkbox" id="e-core" ${p?.is_core ? 'checked' : ''}></label>
    <label class="tog"><span>Admin (can manage people and settings)</span><input type="checkbox" id="e-ad" ${p?.is_admin ? 'checked' : ''}></label>
    <label class="tog"><span>Active</span><input type="checkbox" id="e-ac" ${!p || p.active ? 'checked' : ''}></label>
    <div class="row" style="justify-content:flex-end;gap:6px;margin-top:8px"><button class="btn" id="e-x">Cancel</button><button class="btn primary" id="e-ok">Save</button></div></div>`;
  document.body.appendChild(dlg); dlg.showModal();
  dlg.querySelector('#e-x').onclick = () => dlg.remove();
  dlg.querySelector('#e-ok').onclick = async () => {
    const row = {
      name: dlg.querySelector('#e-n').value.trim(),
      aliases: dlg.querySelector('#e-a').value.split(',').map((s) => s.trim()).filter(Boolean),
      school: dlg.querySelector('#e-s').value.trim() || null,
      is_admin: dlg.querySelector('#e-ad').checked,
      is_core: dlg.querySelector('#e-core').checked,
      active: dlg.querySelector('#e-ac').checked,
    };
    if (!row.name) return toast('Name is required');
    if (p?.id === S.me.id && (!row.is_admin || !row.active)) return toast("You can't remove your own admin access");
    try { await api('person-save', { id: p?.id || null, person: row }); } catch (e) { return toast(e.message); }
    dlg.remove(); toast('Saved. Applies on the next sync.'); admPeople();
  };
}

async function admNames() {
  const { names: data } = await api('unmatched');
  const el = document.getElementById('adm');
  const opts = S.people.filter((p) => p.active).map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  el.innerHTML = `<p class="small muted">Names in the sheet that don't match anyone on the roster. Those people won't get alerts until you link the name.</p>
    ${data?.length ? `<div class="card list">${data.map((u) => `<div>
      <div class="row between"><b>${esc(u.word.replace(/\b\w/g, (c) => c.toUpperCase()))}</b><span class="small muted">${u.seen}×</span></div>
      <div class="small muted">e.g. “${esc(u.sample)}” · ${esc(u.company)} · ${fmt(u.last_date)}</div>
      <div class="row wrap" style="gap:6px;margin-top:8px">
        <select data-w="${esc(u.word)}" style="width:auto;flex:1;min-width:140px"><option value="">Same person as…</option>${opts}</select>
        <button class="btn sm primary" data-new="${esc(u.word)}">New person</button>
        <button class="btn sm" data-ign="${esc(u.word)}">Not a name</button>
      </div></div>`).join('')}</div>` : '<div class="empty">All names in the current weeks are matched.</div>'}`;
  const done = async (word) => { await api('unmatched-ignore', { word }); };
  const title = (w) => w.replace(/\b\w/g, (c) => c.toUpperCase());
  el.querySelectorAll('select[data-w]').forEach((s) => s.onchange = async () => {
    const p = S.byId.get(s.value); if (!p) return;
    try { await api('person-save', { id: p.id, person: { ...p, aliases: [...new Set([...(p.aliases || []), title(s.dataset.w)])] } }); }
    catch (e) { return toast(e.message); }
    await done(s.dataset.w); toast(`Added as another spelling of ${p.name}`); await loadBase(); admNames();
  });
  el.querySelectorAll('[data-new]').forEach((b) => b.onclick = async () => {
    try { await api('person-save', { person: { name: title(b.dataset.new) } }); } catch (e) { return toast(e.message); }
    await done(b.dataset.new); toast('Added to roster'); await loadBase(); admNames();
  });
  el.querySelectorAll('[data-ign]').forEach((b) => b.onclick = async () => { await done(b.dataset.ign); admNames(); });
}

async function admSetup() {
  const el = document.getElementById('adm');
  const info = await api('setup-info');
  const st = info.settings || {}, log = info.log || [];
  el.innerHTML = `
    <div class="card"><b>Google Sheet</b>
      <p class="small muted">Paste the sheet's link or ID. Share the sheet (Viewer) with: ${info.service_account ? `<code class="k">${esc(info.service_account)}</code>` : '<i>service account not set up yet</i>'}</p>
      <div class="row" style="gap:6px"><input type="text" id="sid" value="${esc(st.sheet_id || '')}" placeholder="https://docs.google.com/spreadsheets/d/…"><button class="btn primary" id="sid-save">Save</button></div>
    </div>
    <div class="card"><div class="row between"><b>Sync</b><button class="btn sm primary" id="sync">Sync now</button></div>
      <p class="small">${st.last_sync_at ? `Last run ${ago(st.last_sync_at)}: ` : 'Never run. '}<span class="${(st.last_sync_status || '').startsWith('error') ? 'chip bad' : 'muted'}">${esc(st.last_sync_status || '')}</span></p>
      <p class="small muted">Runs automatically every 5 minutes.</p>
      ${log?.length ? `<div class="list small">${log.map((l) => `<div><span class="${l.ok ? '' : 'chip bad'}">${esc(l.message)}</span> <span class="muted">· ${ago(l.at)}</span></div>`).join('')}</div>` : ''}
    </div>
    <div class="card"><div class="row between"><b>Telegram bot</b>${st.bot_username ? `<span class="chip ok">@${esc(st.bot_username)}</span>` : '<span class="chip bad">not connected</span>'}</div>
      <p class="small muted">After the bot token is saved in Cloudflare (Worker secret TELEGRAM_BOT_TOKEN), tap Connect. It points the bot at this app and sets its commands.</p>
      <button class="btn" id="bot">${st.bot_username ? 'Reconnect bot' : 'Connect bot'}</button>
    </div>`;
  document.getElementById('sid-save').onclick = async () => {
    const v = document.getElementById('sid').value.trim();
    const id = (v.match(/\/d\/([a-zA-Z0-9_-]{20,})/) || [])[1] || v;
    try { await api('sheet-save', { sheet_id: id }); toast('Saved'); } catch (e) { toast(e.message); }
    admSetup();
  };
  document.getElementById('sync').onclick = async (e) => {
    e.target.disabled = true; e.target.textContent = 'Syncing…';
    try {
      let r = await api('sync-now');
      if (/every name has disappeared/.test(r.message) && confirm('Every name has disappeared from a week in the sheet, so the app kept the last good schedule.\n\nWas that week cleared on purpose? OK clears it here too and tells everyone affected.')) r = await api('sync-now', { force: true });
      toast(r.message);
    } catch (err) { toast(err.message); }
    admSetup();
  };
  document.getElementById('bot').onclick = async () => {
    try { const r = await api('bot-setup'); toast(r.ok ? `Connected @${r.bot_username}` : r.webhook || 'Failed'); admSetup(); } catch (e) { toast(e.message); }
  };
}

// refresh when coming back to the app
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.me) route(); });
boot();
