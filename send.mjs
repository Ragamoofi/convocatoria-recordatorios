// Recordatorios diarios de Convocatoria.
// GitHub lo ejecuta cada hora; a la hora que eligió el capitán (hora local del equipo) avisa:
//  - a los que aún no responden el partido de hoy
//  - a los que jugaron y no han votado un MVP abierto
// Cada equipo recibe como máximo un envío al día (team.lastReminder).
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
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday),
  };
}

async function teamReminders(tdoc) {
  const t = tdoc.data();
  const tid = tdoc.id;
  if (PRUEBA) return testTeam(tdoc);
  const hour = t.reminderHour === undefined ? 12 : t.reminderHour;
  if (hour === null) return console.log(`${t.name}: aviso apagado`);
  const tz = t.tz || DEFAULT_TZ;
  const now = localNow(tz);
  // Margen de 3 horas por si GitHub se atrasa; una sola vez al día.
  const due = now.hour >= hour && now.hour < hour + 3 && t.lastReminder !== now.date;
  if (!due && !FORCE) return console.log(`${t.name}: no toca (son las ${now.hour}h en ${tz}, aviso a las ${hour}h)`);

  const [membersQs, pushQs] = await Promise.all([
    db.collection(`teams/${tid}/members`).get(),
    db.collection(`teams/${tid}/push`).get(),
  ]);
  const members = new Map(membersQs.docs.map((d) => [d.id, d.data()]));
  const push = new Map(pushQs.docs.map((d) => [d.id, d.data()]).filter(([, p]) => p.on !== false && (p.tokens || []).length));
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
  const msgs = [];
  for (const n of out) {
    for (const token of push.get(n.uid)?.tokens || []) {
      msgs.push({
        uid: n.uid, token,
        msg: {
          token,
          data: { title: n.title, body: n.body, url: link, tag: n.tag, tid },
          webpush: { headers: { Urgency: 'high', TTL: String(8 * 3600) } },
        },
      });
    }
  }
  let ok = 0;
  if (msgs.length) {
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
    // Limpiar teléfonos que ya no existen (desinstaló la app, borró datos, etc.)
    await Promise.all([...dead].map(([uid, toks]) => db.doc(`teams/${tid}/push/${uid}`).update({ tokens: FieldValue.arrayRemove(...toks) })));
  }
  // Una prueba manual no cuenta como el aviso del día
  if (!FORCE) await tdoc.ref.update({ lastReminder: now.date });
  const sinApp = new Set(out.map((n) => n.uid).filter((u) => !push.has(u))).size;
  console.log(`${t.name}: ${out.length} avisos pendientes, ${ok} notificaciones enviadas, ${sinApp} sin recordatorios activados`);
}

async function testTeam(tdoc) {
  const t = tdoc.data();
  const pushQs = await db.collection(`teams/${tdoc.id}/push`).get();
  const tokens = pushQs.docs.flatMap((d) => (d.data().on !== false ? d.data().tokens || [] : []));
  if (!tokens.length) return console.log(`${t.name}: nadie ha activado los recordatorios todavía`);
  const link = t.inviteCode ? `${APP_URL}/${t.inviteCode}` : APP_URL;
  const res = await fcm.sendEach(tokens.map((token) => ({
    token,
    data: { title: `🔔 ${t.name}`, body: '¡Recordatorios funcionando! Así te avisaremos los días de partido.', url: link, tag: 'prueba', tid: tdoc.id },
    webpush: { headers: { Urgency: 'high', TTL: '3600' } },
  })));
  res.responses.forEach((x) => { if (!x.success) console.log(`  fallo: ${x.error?.code}`); });
  console.log(`${t.name}: prueba enviada a ${res.successCount} de ${tokens.length} teléfonos`);
}

const teams = await db.collection('teams').get();
for (const tdoc of teams.docs) {
  try { await teamReminders(tdoc); } catch (e) { console.error(`${tdoc.data().name}: error`, e.message); process.exitCode = 1; }
}
