// Read-only Google Sheets access with a service account (no public sharing of the sheet).

function b64url(bytes) {
  const s = typeof bytes === 'string' ? bytes : String.fromCharCode(...new Uint8Array(bytes));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cached = null;
async function accessToken(env) {
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON secret is not set');
  const sa = JSON.parse(raw);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claim}`));
  const jwt = `${header}.${claim}.${b64url(sig)}`;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google auth failed: ' + (j.error_description || j.error || r.status));
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.token;
}

export function serviceAccountEmail(env) {
  try { return JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON || '{}').client_email || null; } catch { return null; }
}

export async function listTabs(env, sheetId) {
  const t = await accessToken(env);
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties.title`, {
    headers: { Authorization: `Bearer ${t}` },
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Sheet not readable (${r.status}): ${j.error?.message || ''}. Is it shared with the service account?`);
  return j.sheets.map((s) => s.properties.title);
}

// Struck-out cells of one tab, with their notes: [[row, col, true | [[from, to], ...], note], ...]
// (true = the whole cell; ranges = only part of the text). The plain values call can't see strikethrough.
export async function fetchMarks(env, sheetId, title) {
  const t = await accessToken(env);
  const q = new URLSearchParams({
    ranges: `'${title.replace(/'/g, "''")}'!A1:AP180`,
    fields: 'sheets(data(rowData(values(note,effectiveFormat(textFormat(strikethrough)),textFormatRuns(startIndex,format(strikethrough))))))',
  });
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?${q}`, { headers: { Authorization: `Bearer ${t}` } });
  const j = await r.json();
  if (!r.ok) throw new Error(`Strikethrough read failed (${r.status}): ${j.error?.message || ''}`);
  return readMarks(j.sheets?.[0]?.data?.[0]?.rowData || []);
}
export function readMarks(rowData) {
  const out = [];
  rowData.forEach((row, r) => (row.values || []).forEach((v, c) => {
    const whole = !!v.effectiveFormat?.textFormat?.strikethrough;
    let struck = whole;
    if (v.textFormatRuns?.length) {
      // a run lasts until the next one; without its own setting it follows the cell
      const runs = v.textFormatRuns.map((x) => [x.startIndex || 0, x.format?.strikethrough ?? whole]);
      if (runs[0][0] > 0) runs.unshift([0, whole]);
      const on = runs.map(([from, s], i) => s && [from, runs[i + 1]?.[0] ?? 1e6]).filter(Boolean);
      struck = on.length === runs.length ? true : on.length ? on : false;
    }
    if (struck) out.push([r, c, struck, (v.note || '').replace(/\s+/g, ' ').trim().slice(0, 240)]);
  }));
  return out;
}

export async function fetchGrids(env, sheetId, titles) {
  if (!titles.length) return {};
  const t = await accessToken(env);
  const q = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' });
  for (const title of titles) q.append('ranges', `'${title.replace(/'/g, "''")}'!A1:AP240`);
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchGet?${q}`, {
    headers: { Authorization: `Bearer ${t}` },
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`Sheet read failed (${r.status}): ${j.error?.message || ''}`);
  const out = {};
  j.valueRanges.forEach((vr, i) => { out[titles[i]] = vr.values || []; });
  return out;
}
