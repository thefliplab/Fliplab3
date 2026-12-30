// FlipLab 3.0 — Parent portal actions (verify_jwt ON; caller must be a logged-in portal parent).
// Everything is worked out here with the same week logic as the admin page (week.ts = copy of /week.js),
// so parents only ever get their own kids' lessons — never other families' data.
//   { action: 'load' }                                   → { kids, cancel_hrs, weeks: [{ ws, items: [...] }] }  (this week + 3)
//   { action: 'options', lesson_id, ws }                 → { slots: [{ day, time }] }  open times that week, same coach
//   { action: 'cancel',  lesson_id, ws, ok_late? }       → { ok } | { late: true }  (late = under cancel_hrs; parent must confirm)
//   { action: 'move',    lesson_id, ws, day, time }      → { ok }
//   { action: 'extra_options', student_id }              → { weeks: [{ ws, slots: [{ day, time, date }] }], price, coach }  30-min one-time openings, main coach, this + next week; used:true = already has one that week (limit 1)
//   { action: 'extra_book', student_id, ws, day, time, ok_once } → { ok }  saved as a one-week Add (drop-in), never weekly
//     newer portal sends who:1 on both: options also returns kids [{ id, first_name, used: [ws] }], shared_price and per week join [{ day, time, date, first_name }]
//     (times a brother/sister already booked, no other family in them); book with both:1 = every kid in one Shared slot, one alert, same extra.both → undo removes all
//   { action: 'undo',    ex_id }                         → { ok }  (only the parent's own change, before the lesson)
// Siblings who share a lesson (newer portal sends pair:1): options also returns partners [{ lesson_id, student_id, first_name }] and slots a
// brother/sister already moved to (join: name). cancel / move with both:1 change every sibling in that lesson together (one alert);
// the rows share extra.both, and undo puts all of them back. Never touches another family's kid.
//   { action: 'classes' }                                → { classes, clinics }  the kids' weekly classes (enrolled / waitlisted) + upcoming clinics
//   { action: 'rsvp', schedule_id, student_id, ws, answer } → { ok }  answer 'yes' | 'no' | null (no text to Steve; shows on Schedule)
//   { action: 'class_enroll', schedule_id, student_id }  → { ok }  waitlisted kid takes an open spot right away
//   { action: 'waitlist_leave', schedule_id, student_id } → { ok }
//   { action: 'clinic_signup', schedule_id, student_id } → { ok }
//   { action: 'messages', before? }                      → { list: [{ me, body, at, portal }], more }  newest first, 20 per page, after msgs_cleared_at
//   { action: 'clear_msgs' }                             → { ok }  hides messages in the portal only
//   { action: 'message', body }                          → { ok }  saved to text_log IN "Unread" (extra.via 'Portal'); max 10/hour
//   { action: 'account' }                                → { since, kids: [{ id, ..., owed, owed_items, payments, levels, waiver }], policy_text, waiver_text, cancel_hrs, contact }
//   { action: 'family_save', student_id, ...fields }     → { ok, relogin? }  parent fields go to every kid; kid fields to that kid; texts Steve
//   { action: 'waiver_sign', student_id, signature, photo } → { ok }  adds a waivers row; texts Steve
//   { action: 'wl_save', student_id, open, times: ['Monday 5:30 PM', …] } → { ok }  waitlist families: edit preferred days/times; texts Steve
// Waitlist portal (newer portal sends wl:1): kids on the waitlist (inactive sign-ups too) can log in. When EVERY kid is a waitlist kid
// (open waitlist row, no weekly lesson) load returns mode 'waitlist' + wl info; they can only book one-time lessons from cancellations
// (extra_options / extra_book, same limit 1 per kid per week), edit their waitlist days/times, message, and use Account.
// Every change texts gym_settings 'portal_notify' (Steve's 214 phone) through SMSGate and is saved in schedule_exceptions
// with extra.by = 'parent' (Dashboard shows them).
// Other gyms: alerts are emailed to the coach's OWN connected email (never Steve's phone); "Coach Steve" in replies → their coach;
// settings.portal_off / settings.portal_hide (tabs: lessons, classes, skills, message, account) turn the portal or tabs off.
import { createClient } from "jsr:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";
import { buildWeek, timeVal, DAYS, priceFor, coversTime, lapsTime } from "./week.ts";
const HOSTS: Record<string, string> = { gmail: "smtp.gmail.com", yahoo: "smtp.mail.yahoo.com", aol: "smtp.aol.com" };
const TAB_OF: Record<string, string> = { options: "lessons", cancel: "lessons", move: "lessons", undo: "lessons", extra_options: "lessons", extra_book: "lessons",
  classes: "classes", rsvp: "classes", class_enroll: "classes", waitlist_leave: "classes", clinic_signup: "classes",
  messages: "message", message: "message", clear_msgs: "message", skill_request: "skills", family_save: "account", waiver_sign: "account" };

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const p10 = (p: unknown) => String(p || "").replace(/\D/g, "").slice(-10);
const TZ = "America/New_York";
const SHORT: Record<string, string> = { Monday: "Mon", Tuesday: "Tue", Wednesday: "Wed", Thursday: "Thu", Friday: "Fri", Saturday: "Sat", Sunday: "Sun" };
const addDays = (ymd: string, n: number) => { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// New York "now" as YYYY-MM-DD + minutes since midnight
function nyNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, min: +p.hour * 60 + +p.minute };
}
const mondayOf = (ymd: string) => { const d = new Date(ymd + "T12:00:00Z"), w = (d.getUTCDay() + 6) % 7; return addDays(ymd, -w); };
const dateOf = (ws: string, day: string) => addDays(ws, DAYS.indexOf(day));
// Minutes from now until a lesson (NY time); negative = already started
function minsUntil(ws: string, day: string, time: string) {
  const n = nyNow(), d = dateOf(ws, day);
  const days = Math.round((Date.parse(d) - Date.parse(n.ymd)) / 864e5);
  return days * 1440 + timeVal(time) - n.min;
}
const nice = (ws: string, day: string, time: string) => { const d = new Date(dateOf(ws, day) + "T12:00:00Z"); return `${SHORT[day]} ${d.getUTCMonth() + 1}/${d.getUTCDate()} ${time}`; };
const mdIn = (md: string, a: string, b: string) => a <= b ? md >= a && md <= b : md >= a || md <= b;

// Regular slots (first season) count all year; other covering seasons ADD slots unless one is marked "replaces" (vacation).
const weekSeasonIds = (seasons: any[], md: string): string[] | null => {
  if (!seasons.length) return null;
  const cover = seasons.filter(x => mdIn(md, x.start_md, x.end_md)).sort((a, c) => (c.sort || 0) - (a.sort || 0));
  const rep = cover.find(x => x.replaces); if (rep) return [rep.id];
  const base = [...seasons].sort((a, c) => (a.sort || 0) - (c.sort || 0))[0];
  return [base.id, ...cover.filter(x => x.id !== base.id).map(x => x.id)];
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const URL_ = Deno.env.get("SUPABASE_URL")!;
  const userC = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
  const { data: u } = await userC.auth.getUser();
  if (!u?.user) return json({ error: "Please log in again." }, 401);
  const db = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const b = await req.json().catch(() => ({}));
  let { data: acct } = await db.from("parent_accounts").select("gym_id,phone").eq("user_id", u.user.id).maybeSingle();
  // Admin view (look only): Flip Lab owner, logged in to admin, viewing one family by phone
  let VIEW = false;
  if (!acct && b.view_phone) {
    const { data: own } = await userC.rpc("is_platform_owner");
    const { data: g } = await db.from("gyms").select("id").eq("slug", "fliplab").maybeSingle();
    if (own !== true || !g) return json({ error: "Please log in again." }, 401);
    acct = { gym_id: g.id, phone: p10(b.view_phone) };
    VIEW = true;
    if (!["load", "options", "extra_options", "classes", "messages", "account"].includes(b.action)) return json({ error: "Look only in admin view." });
  }
  if (!acct) return json({ error: "Please log in again." }, 401);
  const gym = acct.gym_id;

  // The parent's kids
  const { data: st } = await db.from("students").select("id,first_name,last_name,parent_phone,parent_name,parent_email,active,dob,emergency_name,emergency_phone,skill_level,extra").eq("gym_id", gym).ilike("parent_phone", `%${acct.phone.slice(-4)}%`);
  const famAll = (st || []).filter(s => p10(s.parent_phone) === acct!.phone);
  const { data: wlRows } = famAll.length ? await db.from("waitlist").select("id,student_id,status,signup_date,preferred_days,preferred_times,open_to_anything,extra")
    .eq("gym_id", gym).in("student_id", famAll.map(k => k.id)).in("status", ["Waitlist", "Drop-In"]) : { data: [] };
  const onWl = new Set((wlRows || []).map(w => w.student_id));
  const kids = famAll.filter(s => s.active !== false || (b.wl && onWl.has(s.id)));
  const kidIds = new Set(kids.map(k => k.id));
  if (!kids.length) return json({ error: "No students found for this phone." });
  const isTest = [...kidIds].every(id => id.startsWith("TEST-"));

  const { data: setRow } = await db.from("gym_settings").select("value").eq("gym_id", gym).eq("key", "settings").maybeSingle();
  const cancelHrs = +(setRow?.value?.cancel_hrs) || 24;
  // Flip Lab vs other gyms
  const { data: gymRow } = await db.from("gyms").select("slug,name").eq("id", gym).maybeSingle();
  const FL = gymRow?.slug === "fliplab";
  let COACH = "Coach Steve", COACH_RAW = "";
  if (!FL) {
    const { data: co } = await db.from("coaches").select("name").eq("gym_id", gym).eq("active", true).order("created_at").limit(1).maybeSingle();
    COACH_RAW = String(co?.name || "");
    COACH = co?.name ? (/^coach\b/i.test(co.name) ? co.name : "Coach " + co.name) : "your coach";
  }
  const J = (o: any, st = 200) => {
    if (!FL && o && typeof o.error === "string") o = { ...o, error: o.error.replace(/Text Coach Steve/g, "Contact " + COACH).replace(/text Coach Steve/g, "contact " + COACH).replace(/Coach Steve/g, COACH) };
    return json(o, st);
  };
  const HIDE: string[] = FL ? [] : (Array.isArray(setRow?.value?.portal_hide) ? setRow.value.portal_hide : []);
  if (!FL && setRow?.value?.portal_off) return J({ error: "portal_off" });
  if (TAB_OF[b.action] && HIDE.includes(TAB_OF[b.action])) return J({ error: "That part of the portal is turned off." });
  // Prices: Flip Lab = week.ts defaults; other gyms = their own Settings prices (never Flip Lab's)
  const GP = FL ? null : (setRow?.value?.prices || null);
  const pf = (dur: string, type: string) => { const t = type === "Shared" ? "Shared" : "Solo"; return (GP && GP[t] && (GP[t][dur] || GP[t]["30 min"])) || priceFor(dur, t); };

  // All lessons (needed for Shared counting + who holds a slot) and one week's changes
  const { data: lessons } = await db.from("private_lessons").select("*").eq("gym_id", gym).not("status", "in", '("Cancelled","Dropped")');
  // Waitlist mode: every kid is on the waitlist and has no weekly lesson that's still running
  const today = nyNow().ymd;
  const weekly = (id: string) => (lessons || []).some(l => l.student_id === id && (!l.end_date || String(l.end_date) > today));
  const WL = !!b.wl && kids.every(k => onWl.has(k.id) && !weekly(k.id));
  if (WL && !["load", "extra_options", "extra_book", "undo", "messages", "message", "clear_msgs", "account", "family_save", "waiver_sign", "wl_save"].includes(b.action))
    return J({ error: "That isn't open for waitlist families. Text Coach Steve." });
  async function week(ws: string) {
    const { data: exs } = await db.from("schedule_exceptions").select("*").eq("gym_id", gym).eq("week_start", ws).not("status", "in", '("Deleted","Expired")');
    const rows = buildWeek(lessons || [], exs || [], ws, addDays(ws, 6)) as any[];
    if (GP) rows.forEach(p => {   // re-price automatic Solo/Shared prices with the gym's own prices
      if (p.extra?.SpecialPrice === "Yes" || !p.price) return;
      const t = p.lesson_type === "Shared" ? "Shared" : "Solo", d = p.duration || "30 min";
      if (p.price === priceFor(d, t)) p.price = pf(d, t);
    });
    return { exs: exs || [], rows };
  }
  const thisMon = mondayOf(nyNow().ymd);
  const validWs = (ws: string) => typeof ws === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ws) && ws >= thisMon && ws <= addDays(thisMon, 21) && mondayOf(ws) === ws;
  const myLesson = (id: string) => (lessons || []).find(l => l.id === id && kidIds.has(l.student_id));

  // Days off (admin Schedule → Days off): rows overlapping week ws. coach null = all coaches.
  async function daysOff(ws: string) {
    const { data } = await db.from("days_off").select("coach,start_date,end_date").eq("gym_id", gym).lte("start_date", addDays(ws, 6)).gte("end_date", ws);
    return data || [];
  }
  const isOff = (offs: any[], date: string, coach: string) => offs.some(o => date >= o.start_date && date <= o.end_date && (!o.coach || !coach || coach === "TBD" || o.coach === coach || o.coach.replace(/^coach\s+/i, "") === coach.replace(/^coach\s+/i, "")));

  async function openSlots(ws: string, coach: string, rows: any[]) {
    const [{ data: slots }, { data: seasons }, offs] = await Promise.all([
      db.from("available_slots").select("id,day,time,coach,active,is_summer,season_id,extra").eq("gym_id", gym).eq("active", true),
      db.from("seasons").select("*").eq("gym_id", gym), daysOff(ws)]);
    const md = ws.slice(5, 10);
    const ids = weekSeasonIds(seasons || [], md);
    const live = rows.filter(p => p.status !== "Cancelled"), seen = new Set<string>();
    const sameCoach = (a: string, c: string) => !a || !c || a === c || a.replace(/^coach\s+/i, "") === c.replace(/^coach\s+/i, "");
    return (slots || []).slice().sort((a, c) => ids ? ids.indexOf(a.season_id || (a.is_summer ? "fliplab:summer" : "fliplab:school")) - ids.indexOf(c.season_id || (c.is_summer ? "fliplab:summer" : "fliplab:school")) : 0).filter(s => {
      const sSe = s.season_id || (s.is_summer ? "fliplab:summer" : "fliplab:school");
      if (ids && !ids.includes(sSe)) return false;
      if (!!(s.extra?.test) !== isTest) return false;                 // test slots only for test students (and only those)
      if (!sameCoach(s.coach, coach)) return false;
      const k = s.day + "|" + s.time; if (seen.has(k)) return false;
      if (minsUntil(ws, s.day, s.time) <= 60) return false;            // past or starting within the hour
      if (isOff(offs, dateOf(ws, s.day), s.coach)) return false;       // coach's days off (vacation) — never an opening
      if (live.some(p => p.day === s.day && coversTime(p, s.time) && (!p.coach || p.coach === "TBD" || sameCoach(p.coach, s.coach)))) return false;
      seen.add(k); return true;
    }).sort((a, c) => DAYS.indexOf(a.day) - DAYS.indexOf(c.day) || timeVal(a.time) - timeVal(c.time)).map(s => ({ day: s.day, time: s.time }));
  }

  async function notify(text: string) {
    if (!FL) {   // other gyms: email the coach from their own connected email
      const { data: cr } = await db.rpc("gym_email_get", { p_gym: gym });
      const c = (cr || [])[0];
      if (!c || !HOSTS[c.provider]) return;
      try {
        const client = new SMTPClient({ connection: { hostname: HOSTS[c.provider], port: 465, tls: true, auth: { username: c.address, password: c.pw } } });
        await client.send({ from: `${gymRow?.name || "Parent portal"} <${c.address}>`, to: c.address, subject: text.slice(0, 90), content: text });
        await client.close();
      } catch (_e) { /* alert email is best effort; the change still shows on Dashboard / Messages */ }
      return;
    }
    const { data: n } = await db.from("gym_settings").select("value").eq("gym_id", gym).eq("key", "portal_notify").maybeSingle();
    const to = p10(typeof n?.value === "string" ? n.value : n?.value?.phone);
    const usr = Deno.env.get("SMSGATE_USER"), pw = Deno.env.get("SMSGATE_PASS");
    if (to.length !== 10 || !usr || !pw) return;
    await fetch("https://api.sms-gate.app/3rdparty/v1/message", { method: "POST", headers: { Authorization: "Basic " + btoa(usr + ":" + pw), "Content-Type": "application/json" },
      body: JSON.stringify({ textMessage: { text }, phoneNumbers: ["+1" + to], withDeliveryReport: false }) }).catch(() => {});
  }
  const kidName = (id: string) => { const k = kids.find(x => x.id === id); return k ? `${k.first_name} ${k.last_name || ""}`.trim() : "A student"; };

  // ---------- load ----------
  if (b.action === "load") {
    const weeks = [];
    for (let i = 0; i < 4; i++) {
      const ws = addDays(thisMon, i * 7), { exs, rows } = await week(ws);
      const items = rows.filter(p => kidIds.has(p.student_id)).map(p => {
        const baseId = p.exType === "Add" ? null : p.id;
        const ex = baseId ? exs.find(e => e.lesson_id === baseId && e.type !== "Add") : exs.find(e => "EX_ONLY_" + e.id === p.id || p.id.endsWith("_EX_" + e.id));
        const mins = minsUntil(ws, p.day, p.time);
        const mine = !!ex && ex.extra?.by === "parent";
        return { id: p.id, student_id: p.student_id, day: p.day, time: p.time, date: dateOf(ws, p.day), coach: p.coach, duration: p.duration, lesson_type: p.lesson_type,
          status: p.status, kind: p.exType || "", past: mins <= 0,
          can_change: !!baseId && (!ex || ex.type === "PriceOverride") && mins > 0 && p.status !== "Cancelled",
          undo_id: mine && ex.status === "Active" && minsUntil(ws, ex.base_day || p.bday, ex.base_time || p.btime) > 0 && (p.exType !== "Move" || mins > 0) ? ex.id : null,
          undo_both: mine && !!ex.extra?.both && exs.some(e => e.id !== ex.id && e.status === "Active" && e.extra?.both === ex.extra.both && kidIds.has(e.student_id)),
          late: !!ex?.extra?.late, from: p.exType === "Move" ? { day: p.bday, time: p.btime } : null };
      }).filter(it => it.kind !== "MoveOrigin").sort((a, c) => a.date.localeCompare(c.date) || timeVal(a.time) - timeVal(c.time));
      weeks.push({ ws, items });
    }
    const S0 = setRow?.value || {};
    let wl = null;
    if (WL) {   // waitlist info per kid + every slot time per day (for editing their days/times)
      const { data: slots } = await db.from("available_slots").select("day,time,extra").eq("gym_id", gym).eq("active", true);
      const byDay: Record<string, string[]> = {};
      (slots || []).filter(x => !(x.extra?.test) || isTest).forEach(x => { (byDay[x.day] ||= []); if (!byDay[x.day].includes(x.time)) byDay[x.day].push(x.time); });
      Object.values(byDay).forEach(a => a.sort((x, y) => timeVal(x) - timeVal(y)));
      wl = { slot_times: Object.fromEntries(DAYS.filter(d => byDay[d]).map(d => [d, byDay[d]])),
        kids: kids.map(k => { const w = (wlRows || []).filter(x => x.student_id === k.id).sort((a, c) => String(a.signup_date || "").localeCompare(String(c.signup_date || "")))[0] || {} as any;
          return { student_id: k.id, since: w.signup_date || null, open: !!w.open_to_anything,
            times: String(w.preferred_times || "").split(",").map((x: string) => x.trim()).filter(Boolean),
            looking: w.extra?.LessonFormat ? String(w.extra.LessonFormat) : "" }; }) };
    }
    return J({ mode: WL ? "waitlist" : "", wl, kids: kids.map(k => ({ id: k.id, first_name: k.first_name, last_name: k.last_name })), cancel_hrs: cancelHrs, weeks,
      gym: FL ? null : { coach: COACH, hide: HIDE, text: String(S0.c_text || "").replace(/\D/g, "").slice(-10), email: S0.c_email || "" } });
  }

  // ---------- options / cancel / move: one of the parent's weekly lessons in one week ----------
  if (["options", "cancel", "move"].includes(b.action)) {
    const L = myLesson(String(b.lesson_id || "")), ws = String(b.ws || "");
    if (!L || !validWs(ws)) return J({ error: "That lesson can't be changed here. Text Coach Steve." });
    const { exs, rows } = await week(ws);
    const p = rows.find(r => r.id === L.id);
    if (!p || p.status === "Cancelled") return J({ error: "That lesson isn't on for that week." });
    const old = exs.find(e => e.lesson_id === L.id && e.type !== "Add");
    if (old && old.type !== "PriceOverride") return J({ error: "That week was already changed. Text Coach Steve." });
    const mins = minsUntil(ws, p.day, p.time);
    if (mins <= 0) return J({ error: "That lesson already started." });
    const late = mins < cancelHrs * 60;

    // Brothers/sisters in this same lesson that week (own kids only, nothing changed yet that week)
    const sibs = b.pair && !old ? rows.filter(r => r.id !== p.id && r.student_id !== p.student_id && kidIds.has(r.student_id) && !r.exType && r.status !== "Cancelled"
      && r.day === p.day && r.time === p.time && r.coach === p.coach && myLesson(r.id)) : [];
    // Open times, plus the time a brother/sister from this lesson already moved to (only if no other family is in it)
    const moveSlots = async () => {
      const open: any[] = (await openSlots(ws, p.coach, rows))
        // a 45/60 min lesson only fits where the time it runs into is free too
        .filter(s => !rows.some(x => x.status !== "Cancelled" && x.id !== p.id && x.day === s.day && (!x.coach || x.coach === "TBD" || x.coach === p.coach) && lapsTime(x, s.time, p.duration)));
      if (!b.pair) return open;
      for (const r of rows) {
        if (r.exType !== "Move" || r.status === "Cancelled" || r.student_id === p.student_id || !kidIds.has(r.student_id) || r.coach !== p.coach || r.bday !== p.day || r.btime !== p.time) continue;
        if (minsUntil(ws, r.day, r.time) <= 60 || open.some(s => s.day === r.day && s.time === r.time)) continue;
        if (rows.some(x => x.status !== "Cancelled" && x.day === r.day && x.time === r.time && (!x.coach || x.coach === "TBD" || x.coach === r.coach) && (!kidIds.has(x.student_id) || x.student_id === p.student_id))) continue;
        open.unshift({ day: r.day, time: r.time, join: kids.find(k => k.id === r.student_id)?.first_name || "" });
      }
      return open;
    };

    // Shared lesson: what a kid pays alone that week (week.ts bills a lone lesson as Solo). Skipped for special prices.
    const mates = rows.filter(r => r.id !== p.id && r.status !== "Cancelled" && r.day === p.day && r.time === p.time && r.coach === p.coach);
    const solo = b.pair && p.lesson_type === "Shared" && mates.length && ![p, ...sibs].some(r => r.extra?.SpecialPrice === "Yes") ? pf(p.duration || "30 min", "Solo") : null;
    if (b.action === "options") return J({ slots: await moveSlots(), late, cancel_hrs: cancelHrs,
      ...(b.pair ? { solo, mates: mates.length, partners: sibs.map(r => ({ lesson_id: r.id, student_id: r.student_id, first_name: kids.find(k => k.id === r.student_id)?.first_name || "" })) } : {}) });
    if (b.both && !sibs.length) return J({ error: "Those lessons changed. Close this and try again." });

    const base = { gym_id: gym, lesson_id: L.id, student_id: L.student_id, student_name: L.student_name, coach: p.coach, base_day: p.day, base_time: p.time,
      week_start: ws, original_date: dateOf(ws, p.day), status: "Active", created_at: new Date().toISOString() };
    const group = b.both ? sibs : [], tag = group.length ? { both: crypto.randomUUID() } : {};
    const who = [L.student_id, ...group.map(r => r.student_id)].map(kidName).join(" + ");
    // One row per kid, saved together (all or nothing)
    const forAll = (o: any) => [base, ...group.map(r => ({ ...base, lesson_id: r.id, student_id: r.student_id, student_name: myLesson(r.id).student_name }))]
      .map(x => ({ ...x, ...o, id: crypto.randomUUID(), extra: { by: "parent", late, phone: acct!.phone, ...tag } }));
    if (b.action === "cancel") {
      if (late && !b.ok_late) return J({ late: true, cancel_hrs: cancelHrs });
      if (old) {   // a price change doesn't matter once cancelled
        const { error: oe } = await db.from("schedule_exceptions").update({ status: "Deleted" }).eq("id", old.id);
        if (oe) return J({ error: "Couldn't save. Try again." }, 500);
      }
      const { error } = await db.from("schedule_exceptions").insert(forAll({ type: "Cancel", notes: "Cancelled by parent (portal)" + (late ? " — LATE" : "") }));
      if (error) return J({ error: "Couldn't save. Try again." }, 500);
      await notify(`Parent portal: ${who} CANCELLED ${nice(ws, p.day, p.time)}${late ? ` — LATE (under ${cancelHrs} hrs)` : ""}`);
      return J({ ok: true });
    }
    // move
    const day = String(b.day || ""), time = String(b.time || "");
    if (old) return J({ error: "That week has a special price. Text Coach Steve to move it." });
    const ok = (await moveSlots()).some(s => s.day === day && s.time === time);
    if (!ok) return J({ error: "That time was just taken. Pick another." });
    const { error } = await db.from("schedule_exceptions").insert(forAll({ type: "Move", new_day: day, new_time: time, new_coach: p.coach,
      notes: "Moved by parent (portal)" + (late ? " — LATE" : "") }));
    if (error) return J({ error: "Couldn't save. Try again." }, 500);
    await notify(`Parent portal: ${who} MOVED ${nice(ws, p.day, p.time)} → ${nice(ws, day, time)}${late ? " (late notice)" : ""}`);
    return J({ ok: true });
  }

  // ---------- extra one-time lesson (30 min, main coach only, this week + next) ----------
  if (["extra_options", "extra_book"].includes(b.action)) {
    const { data: cs } = await db.from("cal_settings").select("main_coach").eq("gym_id", gym).maybeSingle();
    const main = FL ? String(cs?.main_coach || "Coach Steve") : COACH_RAW;
    const sid = String(b.student_id || "");
    if (!kidIds.has(sid)) return J({ error: "Pick a student." });
    const wk2 = [thisMon, addDays(thisMon, 7)];
    // Limit: 1 portal extra lesson per kid per week (cancelled ones don't count)
    const { data: had } = await db.from("schedule_exceptions").select("week_start,student_id").eq("gym_id", gym).in("student_id", [...kidIds])
      .eq("type", "Add").eq("status", "Active").eq("extra->>extra_lesson", "true").in("week_start", wk2);
    const usedBy = (id: string) => new Set((had || []).filter(x => x.student_id === id).map(x => String(x.week_start)));
    const usedWk = usedBy(sid);
    // One-time lessons a brother/sister already has that week, with nobody from another family in them → this kid can join
    const joinSlots = (ws: string, rows: any[], notId = "") => {
      const on = rows.filter(r => r.status !== "Cancelled"), out: any[] = [];
      for (const r of on) {
        if (r.exType !== "Add" || !kidIds.has(r.student_id) || r.student_id === notId || r.coach !== main || minsUntil(ws, r.day, r.time) <= 60) continue;
        const here = on.filter(x => x.day === r.day && x.time === r.time && (!x.coach || x.coach === "TBD" || x.coach === r.coach));
        if (here.some(x => !kidIds.has(x.student_id) || x.student_id === notId) || out.some(s => s.day === r.day && s.time === r.time)) continue;
        out.push({ day: r.day, time: r.time, date: dateOf(ws, r.day), student_id: r.student_id, first_name: here.map(x => kids.find(k => k.id === x.student_id)?.first_name || "").join(" + ") });
      }
      return out;
    };
    if (b.action === "extra_options") {
      const weeks = [];
      for (const ws of wk2) {
        if (!b.who && usedWk.has(ws)) { weeks.push({ ws, slots: [], used: true }); continue; }
        const { rows } = await week(ws);
        weeks.push({ ws, slots: (await openSlots(ws, main, rows)).map(s => ({ ...s, date: dateOf(ws, s.day) })), ...(b.who ? { join: joinSlots(ws, rows) } : {}) });
      }
      return J({ weeks, price: pf("30 min", "Solo"), coach: main, cancel_hrs: cancelHrs,
        ...(b.who ? { shared_price: pf("30 min", "Shared"), kids: kids.map(k => ({ id: k.id, first_name: k.first_name, used: [...usedBy(k.id)] })) } : {}) });
    }
    const ws = String(b.ws || ""), day = String(b.day || ""), time = String(b.time || "");
    if (!wk2.includes(ws)) return J({ error: "Pick this week or next week." });
    if (!b.ok_once) return J({ error: "Check the box to confirm this is one time only." });
    const ids = b.both && kids.length > 1 ? kids.map(k => k.id) : [sid];
    const had1 = ids.filter(id => usedBy(id).has(ws));
    if (had1.length) return J({ error: `${ids.length > 1 ? had1.map(kidName).join(" and ") + " already" : "Already"} booked an extra lesson that week. Text Coach Steve if you need another.` });
    const { rows } = await week(ws);
    const join = b.who && ids.length === 1 && joinSlots(ws, rows, sid).some(s => s.day === day && s.time === time);
    if (!join && !(await openSlots(ws, main, rows)).some(s => s.day === day && s.time === time)) return J({ error: "That time was just taken. Pick another." });
    const tag = ids.length > 1 ? { both: crypto.randomUUID() } : {}, who = ids.map(kidName).join(" + ");
    const { error } = await db.from("schedule_exceptions").insert(ids.map(id => ({ gym_id: gym, id: crypto.randomUUID(), type: "Add", lesson_id: null,
      student_id: id, student_name: kidName(id), coach: main, base_day: day, base_time: time, new_day: day, new_time: time, new_coach: main,
      week_start: ws, original_date: dateOf(ws, day), status: "Active", lesson_type: ids.length > 1 || join ? "Shared" : "Solo", created_at: new Date().toISOString(),
      notes: WL ? "One-time lesson booked by waitlist parent (portal)" : "One-time extra lesson booked by parent (portal)",
      extra: { by: "parent", extra_lesson: true, phone: acct.phone, ...(WL ? { waitlist: true } : {}), ...tag } })));
    if (error) return J({ error: "Couldn't save. Try again." }, 500);
    await notify(WL ? `Parent portal (waitlist): ${who} BOOKED A ONE-TIME lesson ${nice(ws, day, time)} (30 min)`
      : `Parent portal: ${who} BOOKED A ONE-TIME extra lesson ${nice(ws, day, time)} (30 min${ids.length > 1 ? ", together" : join ? ", sharing" : ""})`);
    return J({ ok: true });
  }

  // ---------- classes + clinics ----------
  const fmtP = (p: string) => p.length === 10 ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` : p;
  const minsUntilDate = (ymd: string, time: string) => minsUntil(mondayOf(ymd), DAYS[(new Date(ymd + "T12:00:00Z").getUTCDay() + 6) % 7], time || "11:59 PM");
  const money = (c: any) => +String(c.price || "").replace(/[^0-9.]/g, "") || +(setRow?.value?.class_price) || 20;
  async function classInfo() {
    const [{ data: cs }, { data: en }] = await Promise.all([
      db.from("class_schedule").select("id,class_name,kind,day,time,duration,coach,price,max_students,clinic_date,age_group,active,ended_at,extra").eq("gym_id", gym).eq("active", true).is("ended_at", null),
      db.from("class_enrollments").select("id,schedule_id,student_id,status,enroll_date").eq("gym_id", gym).neq("status", "Dropped")]);
    const enr = en || [];
    const roster = (id: string) => enr.filter(e => e.schedule_id === id && e.status !== "Waitlisted");
    const wait = (id: string) => enr.filter(e => e.schedule_id === id && e.status === "Waitlisted").sort((a, c) => String(a.enroll_date || "").localeCompare(String(c.enroll_date || "")) || a.id.localeCompare(c.id));
    // a waitlisted kid can take a spot if their place in line fits in the open spots
    const canEnroll = (c: any, sid: string) => { const max = +c.max_students || 0, pos = wait(c.id).findIndex(e => e.student_id === sid) + 1;
      return pos > 0 && (!max || pos <= max - roster(c.id).length); };
    const all = (cs || []).filter(c => !!(c.extra?.test) === isTest || c.kind !== "clinic");   // test clinics only for test families (and only those)
    return { cs: all.filter(c => c.kind !== "clinic"), clin: all.filter(c => c.kind === "clinic"), enr, roster, wait, canEnroll };
  }
  // the next 4 class weeks (skips this week once the class has started)
  const classWeeks = (c: any) => { const out: string[] = []; for (let i = 0; i < 5 && out.length < 4; i++) { const ws = addDays(thisMon, i * 7); if (minsUntil(ws, c.day, c.time) > 0) out.push(ws); } return out; };

  if (b.action === "classes") {
    const I = await classInfo();
    const mine = I.cs.filter(c => I.enr.some(e => e.schedule_id === c.id && kidIds.has(e.student_id)));
    const wss = [...new Set(mine.flatMap(classWeeks))];
    const [{ data: rs }, { data: off }] = wss.length ? await Promise.all([
      db.from("class_rsvp").select("schedule_id,student_id,week_start,answer").eq("gym_id", gym).in("week_start", wss).in("student_id", [...kidIds]),
      db.from("class_week_off").select("schedule_id,week_start").eq("gym_id", gym).in("week_start", wss)]) : [{ data: [] }, { data: [] }];
    const classes = mine.flatMap(c => I.enr.filter(e => e.schedule_id === c.id && kidIds.has(e.student_id)).map(e => {
      const waiting = e.status === "Waitlisted", max = +c.max_students || 0;
      return { id: c.id, student_id: e.student_id, name: c.class_name, day: c.day, time: c.time, duration: c.duration, coach: c.coach, price: money(c),
        status: waiting ? "waitlist" : "enrolled", spots: max ? Math.max(0, max - I.roster(c.id).length) : null,
        pos: waiting ? I.wait(c.id).findIndex(x => x.student_id === e.student_id) + 1 : null, can_enroll: waiting && I.canEnroll(c, e.student_id),
        weeks: waiting ? [] : classWeeks(c).map(ws => ({ ws, date: dateOf(ws, c.day), off: (off || []).some(o => o.schedule_id === c.id && o.week_start === ws),
          answer: ((rs || []).find(r => r.schedule_id === c.id && r.student_id === e.student_id && r.week_start === ws) || {}).answer || null })) };
    }));
    const up = I.clin.filter(c => c.clinic_date && minsUntilDate(c.clinic_date, c.time) > 0).sort((a, c) => a.clinic_date.localeCompare(c.clinic_date));
    const { data: ck } = up.length ? await db.from("clinic_kids").select("schedule_id,student_id,paid").eq("gym_id", gym).in("schedule_id", up.map(c => c.id)) : { data: [] };
    const clinics = up.map(c => { const max = +c.max_students || 0, n = (ck || []).filter(k => k.schedule_id === c.id).length;
      return { id: c.id, name: c.class_name, date: c.clinic_date, time: c.time, duration: c.duration, coach: c.coach, ages: c.age_group, price: money(c),
        spots: max ? Math.max(0, max - n) : null, signed: (ck || []).filter(k => k.schedule_id === c.id && kidIds.has(k.student_id)).map(k => ({ student_id: k.student_id, paid: !!k.paid })) }; });
    return J({ classes, clinics });
  }

  if (["rsvp", "class_enroll", "waitlist_leave", "clinic_signup"].includes(b.action)) {
    const sid = String(b.student_id || ""), cid = String(b.schedule_id || "");
    if (!kidIds.has(sid)) return J({ error: "That can't be changed here. Text Coach Steve." });
    const I = await classInfo(), kid = kids.find(k => k.id === sid)!;
    const nm = kidName(sid);

    if (b.action === "clinic_signup") {
      const c = I.clin.find(x => x.id === cid);
      if (!c || !c.clinic_date || minsUntilDate(c.clinic_date, c.time) <= 0) return J({ error: "That clinic isn't open for sign-up. Text Coach Steve." });
      const { data: ck } = await db.from("clinic_kids").select("student_id").eq("gym_id", gym).eq("schedule_id", c.id);
      if ((ck || []).some(k => k.student_id === sid)) return J({ ok: true });
      const max = +c.max_students || 0;
      if (max && (ck || []).length >= max) return J({ error: "Sorry, that clinic just filled up. Text Coach Steve." });
      const { error } = await db.from("clinic_kids").insert({ gym_id: gym, schedule_id: c.id, kid_name: nm, student_id: sid, parent_name: kid.parent_name || null,
        phone: fmtP(acct.phone), email: kid.parent_email || null, amount: money(c), paid: false, notes: "Signed up in parent portal" });
      if (error) return J({ error: "Couldn't save. Try again." }, 500);
      const d = new Date(c.clinic_date + "T12:00:00Z");
      await notify(`Parent portal: ${nm} SIGNED UP for ${c.class_name} clinic (${d.getUTCMonth() + 1}/${d.getUTCDate()}) — ${(ck || []).length + 1}${max ? "/" + max : ""} kids`);
      return J({ ok: true });
    }

    const c = I.cs.find(x => x.id === cid), e = I.enr.find(x => x.schedule_id === cid && x.student_id === sid);
    if (!c || !e) return J({ error: "That can't be changed here. Text Coach Steve." });
    const when = `${SHORT[c.day] || c.day} ${c.time}`;

    if (b.action === "rsvp") {
      const ws = String(b.ws || ""), ans = b.answer === "yes" || b.answer === "no" ? b.answer : null;
      if (e.status === "Waitlisted" || !classWeeks(c).includes(ws)) return J({ error: "That class can't be changed now. Text Coach Steve." });
      const { data: off } = await db.from("class_week_off").select("schedule_id").eq("gym_id", gym).eq("schedule_id", cid).eq("week_start", ws);
      if ((off || []).length) return J({ error: "There's no class that week." });
      const { data: cur } = await db.from("class_rsvp").select("once").eq("gym_id", gym).eq("schedule_id", cid).eq("student_id", sid).eq("week_start", ws).maybeSingle();
      const { error } = await db.from("class_rsvp").upsert({ gym_id: gym, schedule_id: cid, student_id: sid, student_name: nm, week_start: ws, answer: ans,
        once: cur?.once || false, source: "portal", updated_at: new Date().toISOString() }, { onConflict: "gym_id,schedule_id,student_id,week_start" });
      if (error) return J({ error: "Couldn't save. Try again." }, 500);
      return J({ ok: true });
    }
    if (b.action === "class_enroll") {
      if (e.status !== "Waitlisted") return J({ ok: true });
      if (!I.canEnroll(c, sid)) return J({ error: "Sorry, that spot was just taken." });
      const { error } = await db.from("class_enrollments").update({ status: "Enrolled", enroll_date: nyNow().ymd }).eq("id", e.id);
      if (error) return J({ error: "Couldn't save. Try again." }, 500);
      const max = +c.max_students || 0;
      await notify(`Parent portal: ${nm} ENROLLED in ${c.class_name} (${when}) from the waitlist — ${I.roster(cid).length + 1}${max ? "/" + max : ""} kids`);
      return J({ ok: true });
    }
    // waitlist_leave
    if (e.status !== "Waitlisted") return J({ error: "To stop the class, text Coach Steve." });
    const { error } = await db.from("class_enrollments").update({ status: "Dropped", notes: "Left waitlist (parent portal)" }).eq("id", e.id);
    if (error) return J({ error: "Couldn't save. Try again." }, 500);
    await notify(`Parent portal: ${nm} LEFT the waitlist for ${c.class_name} (${when})`);
    return J({ ok: true });
  }

  // ---------- undo the parent's own change ----------
  if (b.action === "undo") {
    const { data: ex } = await db.from("schedule_exceptions").select("*").eq("gym_id", gym).eq("id", String(b.ex_id || "")).eq("status", "Active").maybeSingle();
    if (!ex || ex.extra?.by !== "parent" || !kidIds.has(ex.student_id) || ex.extra?.days_off) return J({ error: "That can't be undone here. Text Coach Steve." });
    if ((ex.type === "Cancel" || ex.type === "Move") && isOff(await daysOff(ex.week_start), dateOf(ex.week_start, ex.base_day), ex.coach)) return J({ error: "That day is a day off. Text Coach Steve." });
    if (minsUntil(ex.week_start, ex.base_day, ex.base_time) <= 0 || (ex.type === "Move" && minsUntil(ex.week_start, ex.new_day, ex.new_time) <= 0)) return J({ error: "Too late to undo. Text Coach Steve." });
    if (ex.type === "Add" && minsUntil(ex.week_start, ex.new_day, ex.new_time) < cancelHrs * 60) return J({ error: `Under ${cancelHrs} hours away. Text Coach Steve to cancel.` });
    // Siblings changed together go back together
    let grp: any[] = [ex];
    if (b.pair && ex.extra?.both) {
      const { data: more } = await db.from("schedule_exceptions").select("*").eq("gym_id", gym).eq("week_start", ex.week_start).eq("status", "Active").eq("extra->>both", ex.extra.both);
      grp = [ex, ...(more || []).filter(e => e.id !== ex.id && kidIds.has(e.student_id) && !e.extra?.days_off)];
    }
    const grpKids = new Set(grp.map(e => e.student_id));
    // Getting the old spot back: make sure nobody took it meanwhile (Openings / drop-in)
    if (ex.type === "Cancel" || ex.type === "Move") {
      // taken = another kid was dropped in / moved into the old spot that week (regular shared partners were there already)
      const { rows } = await week(ex.week_start);
      const taken = rows.some(p => p.status !== "Cancelled" && p.day === ex.base_day && p.time === ex.base_time && !grpKids.has(p.student_id) && (p.exType === "Add" || p.exType === "Move"));
      if (taken) return J({ error: "Someone already took that spot. Text Coach Steve." });
    }
    const { error: ue } = await db.from("schedule_exceptions").update({ status: "Deleted" }).in("id", grp.map(e => e.id));
    if (ue) return J({ error: "Couldn't undo. Try again or text Coach Steve." }, 500);
    await notify(`Parent portal: ${[...grpKids].map(kidName).join(" + ")} UNDID their ${ex.type === "Cancel" ? "cancel" : ex.type === "Add" ? "one-time extra lesson" : "move"} — back on ${nice(ex.week_start, ex.base_day, ex.base_time)}`);
    return J({ ok: true });
  }

  // ---------- messages (thread with Coach Steve = text_log rows for this phone) ----------
  if (b.action === "messages") {   // newest first, 20 per page; b.before = received_at of the oldest one shown
    const { data: pa } = await db.from("parent_accounts").select("msgs_cleared_at").eq("user_id", u.user.id).maybeSingle();
    let q = db.from("text_log").select("direction,body,status,received_at,extra").eq("gym_id", gym).eq("phone", acct.phone)
      .not("status", "in", '("Deleted","Portal code","Failed")').order("received_at", { ascending: false }).limit(21);
    if (pa?.msgs_cleared_at) q = q.gt("received_at", pa.msgs_cleared_at);
    if (b.before) q = q.lt("received_at", String(b.before));
    const { data: m } = await q;
    const rows = m || [];
    return J({ more: rows.length > 20, list: rows.slice(0, 20).map(r => ({ me: r.direction === "IN", body: r.body, at: r.received_at, portal: r.extra?.via === "Portal" })) });
  }
  if (b.action === "clear_msgs") {   // hides them in the portal only; Steve's Messages tab keeps everything
    const { error } = await db.from("parent_accounts").update({ msgs_cleared_at: new Date().toISOString() }).eq("user_id", u.user.id);
    return J(error ? { error: "Couldn't clear. Try again." } : { ok: true });
  }
  if (b.action === "message") {
    const body = String(b.body || "").trim().slice(0, 1000);
    if (!body) return J({ error: "Type a message first." });
    const { count } = await db.from("text_log").select("id", { count: "exact", head: true }).eq("gym_id", gym).eq("phone", acct.phone).eq("direction", "IN")
      .eq("extra->>via", "Portal").gte("received_at", new Date(Date.now() - 3600e3).toISOString());
    if ((count || 0) >= 10) return J({ error: "That's a lot of messages this hour. Please text Coach Steve instead." });
    const first = kids[0];
    const { error } = await db.from("text_log").insert({ gym_id: gym, direction: "IN", phone: acct.phone, body, status: "Unread", student_id: first.id,
      family_name: first.parent_name, received_at: new Date().toISOString(), extra: { line: "Portal", via: "Portal", kids: kids.map(k => k.first_name) } });
    if (error) return J({ error: "Couldn't send. Try again." });
    await notify(`Parent portal message from ${first.parent_name || "a parent"} (${kids.map(k => k.first_name).join(" & ")}): ${body}`.slice(0, 600));
    return J({ ok: true });
  }

  // ---------- account: balance owed, payments, skills, family info, waiver ----------
  if (b.action === "account") {
    const SINCE = "2026-11-02";   // 3.0 went live this week — older 2.0 weeks never count as owed
    const S = setRow?.value || {};
    const ids = [...kidIds];
    const [{ data: cal }, { data: pays }, { data: att }, { data: catt }, { data: cls }, { data: lv }, { data: sk }, { data: ss }, { data: wv }] = await Promise.all([
      db.from("cal_settings").select("main_coach").eq("gym_id", gym).maybeSingle(),
      db.from("payments").select("id,student_id,lesson_id,amount,method,date,week_start,lesson_type,extra").eq("gym_id", gym).in("student_id", ids).order("date", { ascending: false }).limit(500),
      db.from("attendance").select("lesson_id,week_start,status").eq("gym_id", gym).in("student_id", ids).gte("week_start", SINCE).in("status", ["Cancelled", "Absent"]),
      db.from("class_attendance").select("schedule_id,student_id,week_start,status").eq("gym_id", gym).in("student_id", ids).gte("week_start", SINCE).eq("status", "Attended"),
      db.from("class_schedule").select("id,class_name,day,time,price").eq("gym_id", gym),
      db.from("skill_levels").select("id,code,name,sort").eq("gym_id", gym).order("sort"),
      db.from("skills").select("id,level_id,name,sort").eq("gym_id", gym).eq("active", true).order("sort"),
      db.from("student_skills").select("student_id,skill_id,checked_at").eq("gym_id", gym).in("student_id", ids),
      db.from("waivers").select("student_id,parent_name,signature,signed_at,photo_permission").eq("gym_id", gym).in("student_id", ids).order("signed_at", { ascending: false })]);
    const { data: xs } = await db.from("student_extra_skills").select("student_id,name,tag,status,created_at").eq("gym_id", gym).in("student_id", ids).neq("status", "Not now").order("created_at");
    const main = FL ? String(cal?.main_coach || "") : "";
    const allPay = pays || [];
    const priceNum = (p: any) => parseFloat(String(p.price || "").replace(/[^0-9.]/g, "")) || +String(pf(p.duration || "30 min", p.lesson_type === "Shared" ? "Shared" : "Solo")).replace(/[^0-9.]/g, "");
    const paidOf = (id: string, ws: string) => allPay.filter(x => x.lesson_id === id && x.week_start === ws)
      .reduce((t, x) => ({ amt: t.amt + (+x.amount || 0), adj: t.adj || x.extra?.Adjusted === "Yes" }), { amt: 0, adj: false });
    const owedBy: Record<string, { label: string; amt: number }[]> = {}; ids.forEach(id => owedBy[id] = []);
    const add = (sid: string, label: string, price: number, id: string, ws: string) => {
      const pd = paidOf(id, ws), owe = pd.adj ? pd.amt : price, bal = Math.round((owe - pd.amt) * 100) / 100;
      if (bal > 0) owedBy[sid].push({ label, amt: bal });
    };
    const md = (ymd: string) => { const d = new Date(ymd + "T12:00:00Z"); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`; };
    for (let ws = SINCE; ws <= addDays(thisMon, 7); ws = addDays(ws, 7)) {   // +1 week so a late cancel for next week shows right away
      const { exs, rows } = await week(ws);
      const skip = new Set((att || []).filter(a => a.week_start === ws).map(a => a.lesson_id));
      rows.filter(p => kidIds.has(p.student_id) && (minsUntil(ws, p.day, p.time) <= 0 || p.status === "Cancelled")).forEach(p => {
        const kid = kids.find(k => k.id === p.student_id)!;
        if ((main && p.coach && p.coach !== main) || kid.extra?.Trade === "Yes") return;   // other coach's lesson / trade family
        const key = p.id.startsWith("EX_ONLY_") ? `ATT_${p.student_id}_${p.day}_${p.time}_${ws}` : p.id;
        const when = `${SHORT[p.day] || p.day} ${md(dateOf(ws, p.day))}`;
        if (p.status === "Cancelled") {   // late cancel from the portal = full lesson price
          const ex = exs.find(e => e.lesson_id === p.id && e.type === "Cancel");
          if (p.exType === "Cancel" && ex?.extra?.late) add(p.student_id, `${when} late cancel`, priceNum(p), p.id, ws);
          return;
        }
        if (skip.has(key) && paidOf(p.id, ws).amt <= 0) return;
        add(p.student_id, `${when} lesson`, priceNum(p), p.id, ws);
      });
      (catt || []).filter(a => a.week_start === ws).forEach(a => {
        const c = (cls || []).find(x => x.id === a.schedule_id); if (!c) return;
        add(a.student_id, `${SHORT[c.day] || c.day} ${md(dateOf(ws, c.day))} ${c.class_name || "class"}`, money(c), `CLS_${c.id}_${a.student_id}_${ws}`, ws);
      });
    }
    const out = kids.map(k => {
      const mine = new Set((ss || []).filter(x => x.student_id === k.id).map(x => x.skill_id));
      const w = (wv || []).find(x => x.student_id === k.id);
      const items = owedBy[k.id];
      return { id: k.id, first_name: k.first_name, last_name: k.last_name, dob: k.dob, skill_level: k.skill_level,
        parent_name: k.parent_name, parent_phone: p10(k.parent_phone), parent_email: k.parent_email, emergency_name: k.emergency_name, emergency_phone: p10(k.emergency_phone),
        owed: Math.round(items.reduce((t, x) => t + x.amt, 0) * 100) / 100, owed_items: items,
        payments: allPay.filter(x => x.student_id === k.id).slice(0, 50).map(x => ({ date: x.date, amount: +x.amount || 0, method: x.method, type: x.lesson_type })),
        levels: (lv || []).map(l => ({ code: l.code, name: l.name, current: l.code === k.skill_level,
          skills: (sk || []).filter(s => s.level_id === l.id).map(s => ({ name: s.name, done: mine.has(s.id) })) })),
        extras: (xs || []).filter(x => x.student_id === k.id).map(x => ({ name: x.name, tag: x.tag, status: x.status })),
        waiver: w ? { parent_name: w.parent_name, signature: w.signature, signed_at: w.signed_at, photo: w.photo_permission } : null };
    });
    return J({ since: SINCE, kids: out, cancel_hrs: cancelHrs, policy_text: S.policy_text || "", waiver_text: S.waiver_text || "",
      contact: { text: S.c_text || "", email: S.c_email || "", venmo: S.c_venmo || "", zelle: S.c_zelle || "" } });
  }

  // ---------- parent asks Coach to work on an extra skill (shows in admin only, no text) ----------
  if (b.action === "skill_request") {
    const sid = String(b.student_id || ""), kid = kids.find(k => k.id === sid);
    if (!kid) return J({ error: "That can't be done here. Text Coach Steve." });
    const name = String(b.name ?? "").trim().slice(0, 80), note = String(b.note ?? "").trim().slice(0, 200);
    const tag = ["Cheer", "Dance"].includes(String(b.tag)) ? String(b.tag) : null;
    if (!name) return J({ error: "Enter a skill name first." });
    const { count } = await db.from("student_extra_skills").select("id", { count: "exact", head: true }).eq("gym_id", gym).eq("student_id", sid).eq("status", "Requested");
    if ((count || 0) >= 3) return J({ error: `${kid.first_name} has 3 open requests. Wait for Coach Steve to answer them first.` });
    const { error } = await db.from("student_extra_skills").insert({ gym_id: gym, student_id: sid, name, note: note || null, tag, status: "Requested", source: "parent" });
    if (error) return J({ error: "Couldn't send. Try again." });
    return J({ ok: true });
  }

  if (b.action === "family_save") {
    const sid = String(b.student_id || "");
    const kid = kids.find(k => k.id === sid);
    if (!kid) return J({ error: "That can't be changed here. Text Coach Steve." });
    const t = (v: unknown, n = 120) => String(v ?? "").trim().slice(0, n);
    const phone = p10(b.parent_phone), ePhone = p10(b.emergency_phone);
    if (phone.length !== 10) return J({ error: "Enter a 10-digit phone number." });
    if (b.emergency_phone && ePhone.length !== 10) return J({ error: "Enter a 10-digit emergency phone, or leave it blank." });
    const email = t(b.parent_email);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return J({ error: "That email doesn't look right." });
    const dob = t(b.dob, 10);
    if (dob && (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || dob > nyNow().ymd || dob < "1990-01-01")) return J({ error: "Check the birthday." });
    if (!t(b.first_name) || !t(b.parent_name)) return J({ error: "Names can't be blank." });
    const fam = { parent_name: t(b.parent_name), parent_phone: fmtP(phone), parent_email: email || null, emergency_name: t(b.emergency_name) || null, emergency_phone: ePhone ? fmtP(ePhone) : null };
    const me = { first_name: t(b.first_name), last_name: t(b.last_name) || null, dob: dob || null };
    // what changed (for the text to Steve)
    const was: Record<string, unknown> = { ...kid, parent_phone: fmtP(p10(kid.parent_phone)), emergency_phone: kid.emergency_phone ? fmtP(p10(kid.emergency_phone)) : null };
    const LBL: Record<string, string> = { parent_name: "parent", parent_phone: "phone", parent_email: "email", emergency_name: "emergency name", emergency_phone: "emergency phone", first_name: "first name", last_name: "last name", dob: "birthday" };
    const diff = Object.entries({ ...fam, ...me }).filter(([k, v]) => String(was[k] ?? "") !== String(v ?? "")).map(([k, v]) => `${LBL[k]} ${was[k] || "(blank)"} → ${v || "(blank)"}`);
    if (!diff.length) return J({ ok: true });
    const { error: e1 } = await db.from("students").update(me).eq("gym_id", gym).eq("id", sid);
    const { error: e2 } = await db.from("students").update(fam).eq("gym_id", gym).in("id", [...kidIds]);
    if (e1 || e2) return J({ error: "Couldn't save. Try again." }, 500);
    let relogin = false;
    if (phone !== acct.phone) {   // new phone = new login; keep their code, they log in again with the new number
      const { data: taken } = await db.from("parent_accounts").select("id").eq("gym_id", gym).eq("phone", phone).maybeSingle();
      if (!taken) await db.from("parent_accounts").update({ phone, user_id: null }).eq("user_id", u.user.id);
      relogin = true;
    }
    await notify(`Parent portal: ${kidName(sid)} family info changed — ${diff.join("; ")}`.slice(0, 600));
    return J({ ok: true, relogin });
  }

  if (b.action === "wl_save") {
    const sid = String(b.student_id || "");
    const w = (wlRows || []).filter(x => x.student_id === sid).sort((a, c) => String(a.signup_date || "").localeCompare(String(c.signup_date || "")))[0];
    if (!kidIds.has(sid) || !w) return J({ error: "That can't be changed here. Text Coach Steve." });
    const open = !!b.open;
    const times = open ? [] : [...new Set((Array.isArray(b.times) ? b.times : []).map((x: unknown) => String(x).trim()).filter((x: string) => /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) \d{1,2}:\d{2} [AP]M$/.test(x)))].slice(0, 80) as string[];
    if (!open && !times.length) return J({ error: "Pick at least one time, or tick \"Open to any day and time\"." });
    times.sort((a, c) => DAYS.indexOf(a.split(" ")[0]) - DAYS.indexOf(c.split(" ")[0]) || timeVal(a.split(" ").slice(1).join(" ")) - timeVal(c.split(" ").slice(1).join(" ")));
    const days = [...new Set(times.map(x => x.split(" ")[0]))].join(", ");
    const { error } = await db.from("waitlist").update({ open_to_anything: open, preferred_days: open ? null : days, preferred_times: open ? null : times.join(", "),
      extra: { ...(w.extra || {}), portal_edit: new Date().toISOString() } }).eq("id", w.id);
    if (error) return J({ error: "Couldn't save. Try again." }, 500);
    await notify(`Parent portal (waitlist): ${kidName(sid)} changed waitlist times → ${open ? "open to any day and time" : days}`);
    return J({ ok: true });
  }

  if (b.action === "waiver_sign") {
    const sid = String(b.student_id || ""), sig = String(b.signature || "").trim().slice(0, 120);
    const kid = kids.find(k => k.id === sid);
    if (!kid) return J({ error: "That can't be signed here. Text Coach Steve." });
    if (sig.length < 3) return J({ error: "Type your full name to sign." });
    const photo = b.photo === "No" ? "No" : "Yes";
    const { error } = await db.from("waivers").insert({ id: "WV_" + crypto.randomUUID(), gym_id: gym, student_id: sid, parent_name: kid.parent_name || sig,
      signature: sig, signed_at: new Date().toISOString(), photo_permission: photo, extra: { via: "Portal", phone: acct.phone } });
    if (error) return J({ error: "Couldn't save. Try again." }, 500);
    await notify(`Parent portal: waiver SIGNED for ${kidName(sid)} by ${sig} (photos: ${photo})`);
    return J({ ok: true });
  }

  return J({ error: "Unknown action" }, 400);
});
