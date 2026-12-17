// Recordatorios de Convocatoria. GitHub lo ejecuta cada pocos minutos y el script decide qué toca:
//  - Aviso para confirmar (team.reminderHour, una vez al día, team.lastReminder):
//      a los que aún no responden el partido de hoy y a los que no han votado un MVP abierto.
//  - Aviso antes del partido (team.preMin minutos antes, una vez por partido, team.lastPre):
//      a los que dijeron Estoy o Dudo.
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const APP_URL = 'https://convocatoria-clubes.web.app';
const DEFAULT_TZ = 'America/Santiago';
const DEFAULT_DAYS = [1, 2, 3, 4, 0];
const FORCE = process.env.FORCE === 'true';
// Prueba: una notificación a todos los que activaron los recordatorios (no cuenta como el aviso del día)
const PRUEBA = process.env.PRUEBA === 'true';

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error('Falta el secreto FIREBASE_SERVICE_ACCOUNT en GitHub (Settings → Secrets and variables → Actions).');
  process.exit(1);
}
initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();
const fcm = getMessaging();

// Fecha, hora y día de la semana en la zona horaria del equipo
function localNow(tz) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    min: Number(p.hour) * 60 + Number(p.minute),
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
  };
}

// En los registros se identifica al equipo por un código corto, no por su nombre
const tag = (tdoc) => `Equipo ${tdoc.id.slice(0, 4)}`;

async function teamReminders(tdoc) {
  if (PRUEBA) return testTeam(tdoc);
  await preMatch(tdoc);
  await dailyReminder(tdoc);
}

// Tokens de los que activaron los recordatorios
async function pushMap(tid) {
  const qs = await db.collection(`teams/${tid}/push`).get();
  return new Map(qs.docs.map((d) => [d.id, d.data()]).filter(([, p]) => p.on !== false && (p.tokens || []).length));
}

// Envía y limpia teléfonos que ya no existen. Devuelve cuántas llegaron.
async function deliver(tid, push, out, link, ttl) {
  const msgs = [];
  for (const n of out) {
    for (const token of push.get(n.uid)?.tokens || []) {
      msgs.push({
        uid: n.uid, token,
        msg: { token, data: { title: n.title, body: n.body, url: link, tag: n.tag, tid }, webpush: { headers: { Urgency: 'high', TTL: String(ttl) } } },
      });
    }
  }
  if (!msgs.length) return 0;
  let ok = 0;
  const res = await fcm.sendEach(msgs.map((x) => x.msg));
  const dead = new Map();
  res.responses.forEach((r, i) => {
    if (r.success) return ok++;
    const code = r.error?.code || '';
    console.log(`  fallo: ${code}`);
    if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token') || code.includes('invalid-argument')) {
      const { uid, token } = msgs[i];
      dead.set(uid, [...(dead.get(uid) || []), token]);
    }
  });
  await Promise.all([...dead].map(([uid, toks]) => db.doc(`teams/${tid}/push/${uid}`).update({ tokens: FieldValue.arrayRemove(...toks) })));
  return ok;
}

// Aviso X minutos antes del partido, a los que dijeron Estoy o Dudo
async function preMatch(tdoc) {
  const t = tdoc.data();
  const tid = tdoc.id;
  const pre = t.preMin ?? null;
  if (pre === null) return;
  const now = localNow(t.tz || DEFAULT_TZ);
  const days = t.schedule?.days?.length ? t.schedule.days : DEFAULT_DAYS;
  if (!days.includes(now.wd) || t.lastPre === now.date) return;
  const ms = await db.doc(`teams/${tid}/matches/${now.date}`).get();
  const m = ms.exists ? ms.data() : {};
  const time = m.time || t.schedule?.time || '';
  const [h, mi] = time.split(':').map(Number);
  if (Number.isNaN(h)) return;
  const kick = h * 60 + (mi || 0);
  // Desde la hora del aviso hasta que empieza el partido y hasta 10 min después (por si GitHub se atrasa)
  const due = now.min >= kick - pre && now.min < kick + 10;
  if (!due && !FORCE) return console.log(`${tag(tdoc)}: aviso previo a las ${kick - pre} min, ahora ${now.min}`);
  const left = kick - now.min;
  const cuando = left > 0 ? `Faltan ${left} min para el partido (${time})` : `Ya es la hora del partido (${time})`;
  const out = Object.entries(m.responses || {})
    .filter(([, r]) => r?.s === 'yes' || r?.s === 'maybe')
    .map(([uid, r]) => ({
      uid, tag: 'previa',
      title: `⏰ ${t.name}${m.label ? ` · ${m.label}` : ''}`,
      body: r.s === 'yes'
        ? `¡${cuando}! Vayan conectándose y armando el equipo.`
        : `${cuando}. Estás en duda: ¿al final juegas?`,
    }));
  const push = await pushMap(tid);
  const link = t.inviteCode ? `${APP_URL}/${t.inviteCode}` : APP_URL;
  const ok = await deliver(tid, push, out, link, 3600);
  if (!FORCE) await tdoc.ref.update({ lastPre: now.date });
  console.log(`${tag(tdoc)}: aviso previo · ${out.length} confirmados, ${ok} notificaciones enviadas`);
}

async function dailyReminder(tdoc) {
  const t = tdoc.data();
  const tid = tdoc.id;
  const hour = t.reminderHour === undefined ? 12 : t.reminderHour;
  if (hour === null) return console.log(`${tag(tdoc)}: aviso apagado`);
  const tz = t.tz || DEFAULT_TZ;
  const now = localNow(tz);
  // Margen de 3 horas por si GitHub se atrasa; una sola vez al día.
  const due = now.hour >= hour && now.hour < hour + 3 && t.lastReminder !== now.date;
  if (!due && !FORCE) return console.log(`${tag(tdoc)}: no toca (son las ${now.hour}h, aviso a las ${hour}h)`);

  const [membersQs, push] = await Promise.all([db.collection(`teams/${tid}/members`).get(), pushMap(tid)]);
  const members = new Map(membersQs.docs.map((d) => [d.id, d.data()]));
  const link = t.inviteCode ? `${APP_URL}/${t.inviteCode}` : APP_URL;
  const out = []; // { uid, title, body, tag }

  // 1) Confirmar asistencia (solo si hoy hay partido y la convocatoria sigue abierta)
  const days = t.schedule?.days?.length ? t.schedule.days : DEFAULT_DAYS;
  if (days.includes(now.wd)) {
    const ms = await db.doc(`teams/${tid}/matches/${now.date}`).get();
    const m = ms.exists ? ms.data() : {};
    if (!m.locked) {
      const time = m.time || t.schedule?.time || '';
      for (const uid of members.keys()) {
        if (m.responses?.[uid]?.s) continue;
        out.push({
          uid, tag: 'confirmar',
          title: `⚽ ${t.name}${m.label ? ` · ${m.label}` : ''}`,
          body: `¿Juegas hoy${time ? ` a las ${time}` : ''}? Toca para confirmar.`,
        });
      }
    }
  }

  // 2) Votar al MVP
  const open = await db.collection(`teams/${tid}/games`).where('vote.closesAt', '>', Date.now()).get();
  for (const gd of open.docs) {
    const g = gd.data();
    for (const uid of g.players || []) {
      if (!members.has(uid) || g.votes?.[uid]) continue;
      out.push({ uid, tag: `mvp-${gd.id}`, title: '⭐ Vota al MVP', body: `Partido vs ${g.rival} (${g.gf}–${g.ga}). ¡Elige al mejor!` });
    }
  }

  // Enviar solo a quien activó los recordatorios
  const ok = await deliver(tid, push, out, link, 8 * 3600);
  // Una prueba manual no cuenta como el aviso del día
  if (!FORCE) await tdoc.ref.update({ lastReminder: now.date });
  const sinApp = new Set(out.map((n) => n.uid).filter((u) => !push.has(u))).size;
  console.log(`${tag(tdoc)}: ${out.length} avisos pendientes, ${ok} notificaciones enviadas, ${sinApp} sin recordatorios activados`);
}

async function testTeam(tdoc) {
  const t = tdoc.data();
  const pushQs = await db.collection(`teams/${tdoc.id}/push`).get();
  const tokens = pushQs.docs.flatMap((d) => (d.data().on !== false ? d.data().tokens || [] : []));
  if (!tokens.length) return console.log(`${tag(tdoc)}: nadie ha activado los recordatorios todavía`);
  const link = t.inviteCode ? `${APP_URL}/${t.inviteCode}` : APP_URL;
  const res = await fcm.sendEach(tokens.map((token) => ({
    token,
    data: { title: `🔔 ${t.name}`, body: '¡Recordatorios funcionando! Así te avisaremos los días de partido.', url: link, tag: 'prueba', tid: tdoc.id },
    webpush: { headers: { Urgency: 'high', TTL: '3600' } },
  })));
  res.responses.forEach((x) => { if (!x.success) console.log(`  fallo: ${x.error?.code}`); });
  console.log(`${tag(tdoc)}: prueba enviada a ${res.successCount} de ${tokens.length} teléfonos`);
}

const teams = await db.collection('teams').get();
for (const tdoc of teams.docs) {
  try { await teamReminders(tdoc); } catch (e) { console.error(`${tag(tdoc)}: error`, e.message); process.exitCode = 1; }
}
