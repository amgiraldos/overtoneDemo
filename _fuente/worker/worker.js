// Overtone Lab · Servicio de agenda (Cloudflare Worker, un solo archivo, sin dependencias)
// Hace tres cosas:
//   GET  /availability  -> horarios libres (miércoles) según tu Google Calendar
//   POST /book          -> crea el evento con Meet + invitación, y guarda una fila en tu hoja de Google
//   cron (cada 10 min)  -> manda recordatorios por correo (1 día antes y 1 hora antes) desde tu Gmail
//
// Variables secretas (Settings > Variables and Secrets en Cloudflare). NUNCA van en este archivo:
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, SHEET_ID
// Variables normales (opcionales):
//   ALLOWED_ORIGINS  (por defecto https://overtonelab.com,https://www.overtonelab.com)
//   OWNER_EMAIL      (quien recibe copia del evento; por defecto la cuenta de Google conectada)
//   SENDER_NAME      (por defecto "Andrés de Overtone Lab")

const TZ = 'America/Bogota';
const OFFSET = '-05:00';                       // Colombia no tiene horario de verano
const HOURS = ['08:00', '09:00', '10:00', '11:00', '13:00', '14:00', '15:00', '16:00', '17:00'];
const WEEKS = 6;                               // cuántos miércoles mostrar
const MIN_NOTICE_H = 12;                       // no se puede agendar con menos de 12 h de anticipación
const DURATION_MIN = 30;                       // lo que ve el cliente (evento e invitación)
const BLOCK_MIN = 60;                          // lo que se reserva en tu calendario (margen por si te extiendes)
const SHEET_TAB = 'Agenda';
const SHEET_HEAD = ['Creado', 'Nombre', 'Redes', 'Negocio', 'Qué tan pronto', 'Meta 90 días', 'Inversión al mes', 'WhatsApp', 'Correo', 'Referido por', 'Inicio de la llamada', 'Enlace Meet', 'ID evento', 'Recordatorio 1 día', 'Recordatorio 1 hora', 'Idioma', 'Estado'];

const GOOGLE = 'https://www.googleapis.com';
const SHEETS = 'https://sheets.googleapis.com';   // Hojas de cálculo vive en otro servidor

// ---------- utilidades ----------
const json = (o, s, req, env) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'Content-Type': 'application/json', ...cors(req, env) } });

function cors(req, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://overtonelab.com,https://www.overtonelab.com').split(',').map(s => s.trim());
  const o = req && req.headers.get('Origin');
  const h = { 'Vary': 'Origin', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
  if (o && allowed.includes(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}

// Solo aceptamos agendar desde nuestro propio sitio (los navegadores siempre mandan Origin; un script suelto no).
function originAllowed(req, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://overtonelab.com,https://www.overtonelab.com').split(',').map(s => s.trim());
  const o = req.headers.get('Origin');
  return !!o && allowed.includes(o);
}

const pad = n => String(n).padStart(2, '0');
const startOf = (date, time) => new Date(`${date}T${time}:00${OFFSET}`);
const addMin = (d, m) => new Date(d.getTime() + m * 60000);

function bogotaToday() {                       // fecha de hoy en Colombia como YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
}
function nextWednesdays(n) {
  const out = [];
  const [y, m, d] = bogotaToday().split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  for (let i = 0; i < 7 * (n + 1) && out.length < n; i++) {
    const x = new Date(base.getTime() + i * 86400000);
    if (x.getUTCDay() === 3) out.push(`${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`);
  }
  return out;
}
function isWednesday(date) {
  const d = new Date(`${date}T12:00:00${OFFSET}`);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !isNaN(d) && d.getUTCDay() === 3;
}
function label(d, lang) {
  const loc = lang === 'en' ? 'en-US' : 'es-CO';
  const f = new Intl.DateTimeFormat(loc, { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' });
  return f.format(d);
}
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const cell = s => s;   // la hoja guarda todo como texto (RAW), así que no se ejecutan fórmulas

// ---------- Google ----------
let tokenCache = null;
async function accessToken(env) {
  if (tokenCache && tokenCache.exp > Date.now() + 60000) return tokenCache.t;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token' }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('token: ' + JSON.stringify(j));
  tokenCache = { t: j.access_token, exp: Date.now() + (j.expires_in || 3000) * 1000 };
  return tokenCache.t;
}
async function g(env, path, opt) {
  const t = await accessToken(env);
  const base = path.startsWith('/v4/') ? SHEETS : GOOGLE;
  const r = await fetch(base + path, { ...opt, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json', ...(opt && opt.headers) } });
  const txt = await r.text();
  let j = null; try { j = txt ? JSON.parse(txt) : null; } catch (e) { j = { raw: txt }; }
  return { ok: r.ok, status: r.status, j };
}

async function busyBetween(env, from, to) {
  const r = await g(env, '/calendar/v3/freeBusy', { method: 'POST', body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), timeZone: TZ, items: [{ id: 'primary' }] }) });
  if (!r.ok) throw new Error('freebusy ' + JSON.stringify(r.j));
  return (r.j.calendars.primary.busy || []).map(b => [new Date(b.start), new Date(b.end)]);
}
const overlaps = (s, e, busy) => busy.some(([a, b]) => s < b && e > a);

// ---------- hoja ----------
async function ensureSheet(env) {
  const r = await g(env, `/v4/spreadsheets/${env.SHEET_ID}?fields=sheets.properties.title`);
  if (!r.ok) throw new Error('sheet ' + JSON.stringify(r.j));
  const has = (r.j.sheets || []).some(s => s.properties.title === SHEET_TAB);
  if (!has) {
    await g(env, `/v4/spreadsheets/${env.SHEET_ID}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title: SHEET_TAB, gridProperties: { frozenRowCount: 1 } } } }] }) });
    await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!A1:Q1?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [SHEET_HEAD] }) });
  }
}
async function appendRow(env, row) {
  await ensureSheet(env);
  const r = await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!A:Q:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: 'POST', body: JSON.stringify({ values: [row] }) });
  if (!r.ok) throw new Error('append ' + JSON.stringify(r.j));
}

// ---------- correo (Gmail API, desde tu cuenta) ----------
const b64url = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const mimeSubject = s => '=?UTF-8?B?' + btoa(unescape(encodeURIComponent(s))) + '?=';
async function sendMail(env, to, subject, text) {
  const from = env.SENDER_NAME || 'Andrés de Overtone Lab';
  const headers = [`To: ${to}`];
  if (env.OWNER_EMAIL) headers.push(`From: ${mimeSubject(from)} <${env.OWNER_EMAIL}>`);   // si falta, Gmail usa tu cuenta
  const raw = headers.concat([
    `Subject: ${mimeSubject(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    btoa(unescape(encodeURIComponent(text))).replace(/(.{76})/g, '$1\r\n'),
  ]).join('\r\n');
  const r = await g(env, '/gmail/v1/users/me/messages/send', { method: 'POST', body: JSON.stringify({ raw: b64url(raw) }) });
  if (!r.ok) throw new Error('gmail ' + JSON.stringify(r.j));
}

function reminderText(kind, name, when, meet, lang) {
  const first = (name || '').split(' ')[0] || '';
  if (lang === 'en') {
    const lead = kind === '24' ? `Quick reminder: we talk tomorrow.` : `We talk in about an hour.`;
    return `Hi ${first},\n\n${lead}\n\n${when} (Colombia time)\nGoogle Meet: ${meet}\n\nIf you can't make it, reply to this email or message me on WhatsApp: +57 302 445 1526.\n\nSee you there,\nAndrés · Overtone Lab`;
  }
  const lead = kind === '24' ? `Un recordatorio rápido: hablamos mañana.` : `Hablamos en más o menos una hora.`;
  return `Hola ${first},\n\n${lead}\n\n${when} (hora de Colombia)\nGoogle Meet: ${meet}\n\nSi no puedes conectarte, responde este correo o escríbeme por WhatsApp: +57 302 445 1526.\n\nTe espero,\nAndrés · Overtone Lab`;
}

// ---------- endpoints ----------
async function availability(req, env) {
  const dates = nextWednesdays(WEEKS);
  const from = startOf(dates[0], '00:00'), to = startOf(dates[dates.length - 1], '23:59');
  const busy = await busyBetween(env, from, to);
  const minStart = new Date(Date.now() + MIN_NOTICE_H * 3600000);
  const slots = dates.map(date => ({
    date,
    times: HOURS.filter(t => { const s = startOf(date, t); return s > minStart && !overlaps(s, addMin(s, BLOCK_MIN), busy); }),
  })).filter(d => d.times.length);
  return json({ slots }, 200, req, env);
}

async function book(req, env) {
  if (!originAllowed(req, env)) return json({ error: 'forbidden' }, 403, req, env);
  let b; try { b = await req.json(); } catch (e) { return json({ error: 'bad_json' }, 400, req, env); }
  const d = {
    date: clean(b.date, 10), time: clean(b.time, 5), name: clean(b.name, 120), social: clean(b.social, 400), biz: clean(b.biz, 1200),
    soon: clean(b.soon, 120), goal: clean(b.goal, 200), budget: clean(b.budget, 120), phone: clean(b.phone, 40), email: clean(b.email, 160).toLowerCase(),
    ref: clean(b.ref, 160), lang: b.lang === 'en' ? 'en' : 'es',
  };
  if (b.website) return json({ ok: true }, 201, req, env);   // trampa anti-spam: los bots llenan este campo; no hacemos nada
  if (!isWednesday(d.date) || !HOURS.includes(d.time) || !d.name || !d.social || !d.biz || !d.goal || !d.budget || !d.phone || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d.email))
    return json({ error: 'invalid' }, 400, req, env);

  // Una sola llamada próxima por correo: evita que alguien llene la agenda o use las invitaciones para enviar correos a terceros
  try {
    const rows = ((await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!A2:Q`)).j || {}).values || [];
    if (rows.some(r => (r[8] || '').toLowerCase() === d.email && r[16] !== 'Cancelada' && new Date(r[10]).getTime() > Date.now()))
      return json({ error: 'already_booked' }, 409, req, env);
  } catch (err) { console.log('dup check', String(err)); }

  const s = startOf(d.date, d.time), e = addMin(s, DURATION_MIN);
  if (s < new Date(Date.now() + MIN_NOTICE_H * 3600000)) return json({ error: 'too_soon' }, 409, req, env);
  const busy = await busyBetween(env, addMin(s, -1), addMin(s, BLOCK_MIN + 1));
  if (overlaps(s, addMin(s, BLOCK_MIN), busy)) return json({ error: 'taken' }, 409, req, env);

  const es = d.lang !== 'en';
  const description = [
    `Nombre: ${d.name}`, `Redes: ${d.social}`, `Negocio: ${d.biz}`, `Qué tan pronto quiere empezar: ${d.soon || '-'}`,
    `Mejor resultado a 90 días: ${d.goal}`, `Inversión al mes: ${d.budget}`, `WhatsApp: ${d.phone}`, `Correo: ${d.email}`, `Referido por: ${d.ref || '-'}`,
  ].join('\n');
  const ev = {
    summary: es ? `Llamada Overtone Lab · ${d.name}` : `Overtone Lab call · ${d.name}`,
    description,
    start: { dateTime: s.toISOString(), timeZone: TZ }, end: { dateTime: e.toISOString(), timeZone: TZ },
    attendees: [{ email: d.email, displayName: d.name }],
    conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] },
  };
  const r = await g(env, '/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all', { method: 'POST', body: JSON.stringify(ev) });
  if (!r.ok) { console.log('event error', JSON.stringify(r.j)); return json({ error: 'calendar' }, 502, req, env); }
  const meet = r.j.hangoutLink || '';

  try {
    await appendRow(env, [new Date().toISOString(), cell(d.name), cell(d.social), cell(d.biz), cell(d.soon), cell(d.goal), cell(d.budget), cell(d.phone), d.email, cell(d.ref),
      s.toISOString(), meet, r.j.id, '', '', d.lang, 'Agendada']);
  } catch (err) { console.log('sheet error', String(err)); }   // el evento ya existe; no le fallamos al cliente

  return json({ ok: true, meet }, 201, req, env);
}

// ---------- recordatorios ----------
async function runReminders(env) {
  const r = await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!A2:Q`);
  if (!r.ok) { console.log('read sheet', JSON.stringify(r.j)); return; }
  const rows = r.j.values || [];
  const now = Date.now();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], n = i + 2;
    const [created, name, , , , , , , email, , startISO, meet, evId, r24, r1, lang, status] = row;
    if (!startISO || !email || status === 'Cancelada') continue;
    const start = new Date(startISO).getTime();
    const diffH = (start - now) / 3600000;
    if (diffH <= 0) continue;
    const need24 = !r24 && diffH <= 24 && diffH > 2;
    const need1 = !r1 && diffH <= 1.2;
    if (!need24 && !need1) continue;
    // ¿se canceló el evento en el calendario?
    const ev = await g(env, `/calendar/v3/calendars/primary/events/${evId}`);
    if (ev.status === 404 || (ev.ok && ev.j.status === 'cancelled')) {
      await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!Q${n}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [['Cancelada']] }) });
      continue;
    }
    const when = label(new Date(start), lang);
    const es = lang !== 'en';
    try {
      if (need24) {
        const booked = created ? new Date(created).getTime() : 0;
        if (start - booked < 26 * 3600000) {       // agendó con poco tiempo: no mandamos el de 1 día
          await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!N${n}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [['omitido']] }) });
        } else {
          await sendMail(env, email, es ? 'Recordatorio: tu llamada con Overtone Lab es mañana' : 'Reminder: your Overtone Lab call is tomorrow', reminderText('24', name, when, meet, lang));
          await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!N${n}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [[new Date().toISOString()]] }) });
        }
      }
      if (need1) {
        await sendMail(env, email, es ? 'Tu llamada con Overtone Lab es en 1 hora' : 'Your Overtone Lab call is in 1 hour', reminderText('1', name, when, meet, lang));
        await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!O${n}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [[new Date().toISOString()]] }) });
        if (!r24) await g(env, `/v4/spreadsheets/${env.SHEET_ID}/values/${SHEET_TAB}!N${n}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [['omitido']] }) });
      }
    } catch (err) { console.log('reminder error row ' + n, String(err)); }
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req, env) });
    try {
      if (url.pathname === '/availability' && req.method === 'GET') return await availability(req, env);
      if (url.pathname === '/book' && req.method === 'POST') return await book(req, env);
      if (url.pathname === '/' ) return json({ ok: true, service: 'overtone-agenda' }, 200, req, env);
      return json({ error: 'not_found' }, 404, req, env);
    } catch (err) {
      console.log('error', String(err));
      return json({ error: 'server' }, 500, req, env);
    }
  },
  async scheduled(event, env, ctx) { ctx.waitUntil(runReminders(env)); },
};
