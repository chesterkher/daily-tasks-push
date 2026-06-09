import express from "express";
import cors from "cors";
import webpush from "web-push";
import cron from "node-cron";
import { readFileSync, writeFileSync, existsSync } from "fs";

// ── VAPID (fresh matched pair) ────────────────────────────────
const VAPID_PUBLIC  = process.env.VAPID_PUBLIC  || "BONXHgDd0ULnEILC7Llp9--cPW1mfyc7tUEtXq9d32FfnKJ1G1chkxJzvAoTVL9Lpy64jGTjmo95qsF6wVun81k";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE || "f_sycJ6gCME6n43IEvHUjvfSyuYAsAhvkyYKFfgbdNw";
const VAPID_EMAIL   = "mailto:chester@dailytasks.app";
const PORT          = process.env.PORT || 3000;

webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC, VAPID_PRIVATE);

// ── Data store ────────────────────────────────────────────────
const DATA_FILE = "./data.json";
function load() {
  if (!existsSync(DATA_FILE)) return { subscription:null, tasks:[], projects:[], archive:[] };
  try { return JSON.parse(readFileSync(DATA_FILE,"utf8")); }
  catch { return { subscription:null, tasks:[], projects:[], archive:[] }; }
}
function save(data) { writeFileSync(DATA_FILE, JSON.stringify(data,null,2)); }
let store = load();

// ── Express ───────────────────────────────────────────────────
const app = express();
app.use(cors({ origin:"*" }));
app.use(express.json({ limit:"2mb" }));

app.get("/", (req,res) => res.json({ status:"ok", message:"Daily Tasks Push Server ✓", hasSubscription: !!store.subscription }));

app.get("/test", async (req,res) => {
  if (!store.subscription) return res.json({ error:"No subscription stored — open app and tap Allow first" });
  try {
    await webpush.sendNotification(store.subscription, JSON.stringify({ title:"🔔 Test Notification", body:"Push server is working!", type:"test", taskId:null }));
    res.json({ ok:true, message:"Test notification sent!" });
  } catch(err) { res.json({ error: err.message, statusCode: err.statusCode }); }
});

app.post("/subscribe", (req,res) => {
  const { subscription } = req.body;
  if (!subscription?.endpoint) return res.status(400).json({ error:"No subscription" });
  store.subscription = subscription;
  save(store);
  console.log("✓ Subscribed:", subscription.endpoint.slice(-30));
  res.json({ ok:true });
});

app.post("/sync", (req,res) => {
  const { tasks, projects, archive } = req.body;
  if (tasks     !== undefined) store.tasks    = tasks;
  if (projects  !== undefined) store.projects = projects;
  if (archive   !== undefined) store.archive  = archive;
  save(store);
  res.json({ ok:true, taskCount: store.tasks.length });
});

// ── Push helper ───────────────────────────────────────────────
async function push(payload) {
  if (!store.subscription) return console.log("No subscription stored");
  try {
    await webpush.sendNotification(store.subscription, JSON.stringify(payload));
    console.log(`✓ Push: ${payload.title}`);
  } catch(err) {
    console.error("Push failed:", err.statusCode, err.message);
    if (err.statusCode===410||err.statusCode===404) { store.subscription=null; save(store); }
  }
}

// ── All tasks flat ────────────────────────────────────────────
function allTasks() {
  const pt = (store.projects||[]).flatMap(p=>(p.tasks||[]).map(t=>({...t,projectId:p.id})));
  return [...(store.tasks||[]), ...pt];
}

// ── Recurrence helper ─────────────────────────────────────────
function shouldFire(task, now) {
  const r = task.recurrence;
  if (!r||r.type==="none") return false;
  if (r.endDate&&new Date(r.endDate)<now) return false;
  const day = now.getDay();
  switch(r.type){
    case "daily":    return true;
    case "weekdays": return day>=1&&day<=5;
    case "weekends": return day===0||day===6;
    case "weekly":   return r.days?.length ? r.days.includes(day) : new Date(task.createdAt).getDay()===day;
    case "biweekly": return Math.floor((now-new Date(task.createdAt))/86400000)%14===0;
    case "monthly":  return new Date(task.createdAt).getDate()===now.getDate();
    case "yearly":   { const c=new Date(task.createdAt); return c.getMonth()===now.getMonth()&&c.getDate()===now.getDate(); }
    case "custom":   { const iv=r.unit==="weeks"?r.interval*7:r.unit==="months"?r.interval*30:r.interval; return Math.floor((now-new Date(task.createdAt))/86400000)%iv===0; }
    default: return false;
  }
}

// ── Weekly bounds ─────────────────────────────────────────────
function weekBounds(now) {
  const day=now.getDay();
  const mon=new Date(now); mon.setDate(now.getDate()-(day===0?6:day-1)); mon.setHours(0,0,0,0);
  const sun=new Date(mon); sun.setDate(mon.getDate()+6); sun.setHours(23,59,59,999);
  return {mon,sun};
}

// ═══════════════════════════════════════════════════════════════
// CRON SCHEDULES — all KL time (UTC+8)
// ═══════════════════════════════════════════════════════════════

// Check-ins: 8am, 1pm, 9pm
const CHECKINS = [
  { cron:"0 8 * * *",  title:"Good morning ☀️",    body:"Anything to tackle today?" },
  { cron:"0 13 * * *", title:"Hey, it's 1pm 🌤",   body:"Got anything new to jot down?" },
  { cron:"0 21 * * *", title:"Evening wind-down 🌙", body:"Anything to note before tomorrow?" },
];
CHECKINS.forEach(ci => cron.schedule(ci.cron, () => {
  push({ title:ci.title, body:ci.body, type:"checkin", taskId:null });
}, { timezone:"Asia/Kuala_Lumpur" }));

// 8pm — remind tasks added today
cron.schedule("0 20 * * *", () => {
  const today = new Date().toDateString();
  const pending = allTasks().filter(t => !t.done && new Date(t.createdAt).toDateString()===today);
  if (!pending.length) return;
  pending.slice(0,3).forEach(t => push({ title:"🌙 Evening Reminder", body:t.text, type:"evening", taskId:t.id }));
}, { timezone:"Asia/Kuala_Lumpur" });

// 8am — remind tasks from yesterday
cron.schedule("0 8 * * *", () => {
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate()-1);
  const yStr = yesterday.toDateString();
  const pending = allTasks().filter(t => !t.done && new Date(t.createdAt).toDateString()===yStr);
  if (!pending.length) return;
  pending.slice(0,3).forEach(t => push({ title:"☀️ Morning Reminder", body:t.text, type:"morning", taskId:t.id }));
}, { timezone:"Asia/Kuala_Lumpur" });

// Sunday 5pm — weekly summary
cron.schedule("0 17 * * 0", () => {
  const now = new Date();
  const {mon,sun} = weekBounds(now);
  const done = (store.archive||[]).filter(a => { const d=new Date(a.completedAt); return d>=mon&&d<=sun; });
  const n = done.length;
  push({ title:"📊 Weekly Review", body:n>0?`You completed ${n} task${n!==1?"s":""} this week! Tap to review.`:"New week, fresh start. Let's make it count! 💪", type:"weekly_summary", taskId:null });
}, { timezone:"Asia/Kuala_Lumpur" });

// Every minute — one-time reminders, snooze, recurrence
cron.schedule("* * * * *", () => {
  const now = new Date();
  const h = now.getHours(), m = now.getMinutes();
  allTasks().filter(t=>!t.done).forEach(t => {
    // One-time reminder
    if (t.oneTimeReminder && !t.oneTimeReminderFired) {
      const rt = new Date(t.oneTimeReminder);
      if (rt.toDateString()===now.toDateString() && rt.getHours()===h && rt.getMinutes()===m) {
        push({ title:"🔔 Reminder", body:t.text, type:"onetime", taskId:t.id });
        // Mark fired
        if (!t.projectId) store.tasks = store.tasks.map(x=>x.id===t.id?{...x,oneTimeReminderFired:true}:x);
        else store.projects = store.projects.map(p=>({...p,tasks:p.tasks.map(x=>x.id===t.id?{...x,oneTimeReminderFired:true}:x)}));
        save(store);
      }
    }
    // Snooze
    if (t.snoozedUntil) {
      const su = new Date(t.snoozedUntil);
      if (su.getHours()===h && su.getMinutes()===m && su.toDateString()===now.toDateString()) {
        push({ title:"⏰ Snooze's Up!", body:t.text, type:"snooze", taskId:t.id });
      }
    }
    // Recurrence
    if (t.recurrence?.type!=="none" && t.recurrence?.reminderTime) {
      const [rh,rm] = t.recurrence.reminderTime.split(":").map(Number);
      if (h===rh && m===rm && shouldFire(t,now)) {
        push({ title:`🔁 ${t.recurrence.label||"Recurring Reminder"}`, body:t.text, type:"recurrence", taskId:t.id });
      }
    }
  });
});

app.listen(PORT, () => {
  console.log(`✓ Push server on port ${PORT}`);
  console.log(`✓ VAPID configured`);
  console.log(`✓ All schedules active (KL UTC+8)`);
});
