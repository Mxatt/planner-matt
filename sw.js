require("dotenv").config();
const path = require("path");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const webpush = require("web-push");
const cron = require("node-cron");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public"))); // local; en Vercel sirve la carpeta public sola

const REQUIRED = ["MONGO_URI", "JWT_SECRET", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"];

// Un documento por usuario: sus datos del planner viven en "data".
const User = mongoose.models.User || mongoose.model("User", new mongoose.Schema({
  email: { type: String, unique: true, lowercase: true, trim: true, required: true },
  pass: { type: String },   // contraseña en texto simple (visible para el administrador)
  hash: { type: String },   // solo cuentas viejas; se migra a "pass" al iniciar sesión
  tz: { type: String, default: "America/Argentina/Buenos_Aires" },
  subs: { type: [Object], default: [] },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  sent: { type: mongoose.Schema.Types.Mixed, default: {} },
  updated: Date
}, { minimize: false }));

// Conexión reutilizable (necesaria en Vercel: cada invocación puede reusar la anterior).
let connecting = null, vapidReady = false;
async function ready() {
  const miss = REQUIRED.filter(k => !process.env[k]);
  if (miss.length) throw new Error("Faltan variables de entorno: " + miss.join(", "));
  if (!vapidReady) {
    webpush.setVapidDetails("mailto:" + (process.env.VAPID_EMAIL || "admin@example.com"), process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
    vapidReady = true;
  }
  if (mongoose.connection.readyState === 1) return;
  if (!connecting) {
    connecting = mongoose.connect(process.env.MONGO_URI, { dbName: "planner", serverSelectionTimeoutMS: 8000 })
      .catch(e => { connecting = null; throw new Error("No se pudo conectar a MongoDB: " + e.message); });
  }
  await connecting;
}
app.use("/api", async (req, res, next) => {
  try { await ready(); next(); }
  catch (e) { console.error(e.message); res.status(500).json({ error: e.message }); }
});

const sign = u => jwt.sign({ id: u._id }, process.env.JWT_SECRET, { expiresIn: "90d" });
const auth = (req, res, next) => {
  try {
    const t = (req.headers.authorization || "").replace("Bearer ", "");
    req.uid = jwt.verify(t, process.env.JWT_SECRET).id;
    next();
  } catch (e) { res.status(401).json({ error: "Sesión inválida" }); }
};

app.post("/api/register", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password || password.length < 6) return res.status(400).json({ error: "Email y contraseña (mínimo 6 caracteres)" });
    if (await User.findOne({ email })) return res.status(409).json({ error: "Ese email ya está registrado" });
    const u = await User.create({ email, pass: password });
    res.json({ token: sign(u) });
  } catch (e) { console.error(e); res.status(500).json({ error: "Error del servidor" }); }
});

app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const u = await User.findOne({ email: (email || "").toLowerCase().trim() });
    let ok = false;
    if (u && u.pass) ok = u.pass === (password || "");
    else if (u && u.hash && await bcrypt.compare(password || "", u.hash)) {
      ok = true; // cuenta vieja: se pasa a texto simple
      await User.updateOne({ _id: u._id }, { $set: { pass: password }, $unset: { hash: "" } });
    }
    if (!ok) return res.status(401).json({ error: "Email o contraseña incorrectos" });
    res.json({ token: sign(u) });
  } catch (e) { console.error(e); res.status(500).json({ error: "Error del servidor" }); }
});

app.get("/api/vapid", (req, res) => res.json({ key: process.env.VAPID_PUBLIC_KEY }));

app.get("/api/state", auth, async (req, res) => {
  const u = await User.findById(req.uid);
  if (!u) return res.status(401).json({ error: "Usuario no encontrado" });
  res.json({ data: u.data || {}, updated: u.updated || null });
});

app.put("/api/state", auth, async (req, res) => {
  const { data, tz } = req.body || {};
  if (!data || typeof data !== "object") return res.status(400).json({ error: "Datos inválidos" });
  const set = { data, updated: new Date() };
  if (tz) set.tz = tz;
  await User.updateOne({ _id: req.uid }, { $set: set });
  res.json({ ok: true, updated: set.updated });
});

app.post("/api/subscribe", auth, async (req, res) => {
  const { sub, tz } = req.body || {};
  if (!sub || !sub.endpoint) return res.status(400).json({ error: "Suscripción inválida" });
  const u = await User.findById(req.uid);
  u.subs = (u.subs || []).filter(s => s.endpoint !== sub.endpoint).concat([sub]);
  if (tz) u.tz = tz;
  await u.save();
  res.json({ ok: true });
});

app.post("/api/test-push", auth, async (req, res) => {
  const u = await User.findById(req.uid);
  if (!u || !u.subs.length) return res.status(400).json({ error: "Este dispositivo no está suscripto" });
  await notify(u, "⏰ Planner de Mati", "¡Las notificaciones funcionan!");
  res.json({ ok: true });
});

async function notify(u, title, body) {
  const payload = JSON.stringify({ title, body });
  const dead = [];
  await Promise.all((u.subs || []).map(async s => {
    try { await webpush.sendNotification(s, payload); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) dead.push(s.endpoint); else console.error("push:", e.statusCode || e.message); }
  }));
  if (dead.length) await User.updateOne({ _id: u._id }, { $pull: { subs: { endpoint: { $in: dead } } } });
}

function localNow(tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short"
  }).formatToParts(new Date()).map(x => [x.type, x.value]));
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  const h = p.hour === "24" ? "00" : p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, mins: (+h) * 60 + (+p.minute), dow };
}
const toMins = t => { const x = String(t || "").split(":"); return (+x[0]) * 60 + (+x[1]); };

// Revisa qué recordatorios/alarmas vencieron y avisa (ventana de 10 min por si se salteó algún minuto).
async function checkReminders() {
  let sentCount = 0;
  const users = await User.find({ "subs.0": { $exists: true } });
  for (const u of users) {
    let tz = u.tz; try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch (e) { tz = "America/Argentina/Buenos_Aires"; }
    const now = localNow(tz), d = u.data || {}, sent = {};
    Object.keys(u.sent || {}).forEach(k => { if (k.includes(now.date)) sent[k] = true; });
    const due = t => { const diff = now.mins - toMins(t); return diff >= 0 && diff <= 10; };
    const send = [];
    (d.items || []).forEach(i => {
      const k = `r:${i.id}:${i.date}:${i.time}`;
      if (i.alarm && i.time && !i.done && i.date === now.date && due(i.time) && !sent[k]) { sent[k] = true; send.push(["📝 Recordatorio", `${i.text} (${i.time})`]); }
    });
    (d.alarms || []).forEach(a => {
      const k = `a:${a.id}:${now.date}:${a.time}`;
      if (a.on && a.time && due(a.time) && (!a.days || !a.days.length || a.days.includes(now.dow)) && !sent[k]) { sent[k] = true; send.push(["⏰ " + (a.label || "Alarma"), a.time]); }
    });
    if (send.length) {
      for (const [t, b] of send) await notify(u, t, b);
      await User.updateOne({ _id: u._id }, { $set: { sent } });
      sentCount += send.length;
    }
  }
  return { checked: users.length, sent: sentCount };
}

// En Vercel no hay proceso permanente: un servicio externo (o Vercel Cron en Pro) llama a esta ruta cada minuto.
app.get("/api/cron", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(500).json({ error: "Falta la variable CRON_SECRET" });
  const key = (req.headers.authorization || "").replace("Bearer ", "") || req.query.key;
  if (key !== secret) return res.status(401).json({ error: "No autorizado" });
  try { res.json(await checkReminders()); }
  catch (e) { console.error("cron:", e.message); res.status(500).json({ error: e.message }); }
});

module.exports = app;

// Solo cuando se corre en tu compu con "node server.js"
if (require.main === module) {
  ready().then(() => {
    cron.schedule("* * * * *", () => checkReminders().catch(e => console.error("cron:", e.message)));
    const port = process.env.PORT || 3000;
    app.listen(port, () => console.log("Planner en http://localhost:" + port));
  }).catch(e => { console.error(e.message); process.exit(1); });
}
