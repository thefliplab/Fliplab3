// FlipLab 3.0 — tell the coach when a family claims an opening (called by claim_take() in the database).
// Only ever sends one fixed alert per won claim (notified flag), so it is safe without a login.
// v8 (Nov 25): Flip Lab alert = text to Steve's 513 phone (the 234 phone is the SMSGate sender, so texting it never arrived) + email to thefliplab@yahoo.com.
// v12 (Dec 13): alert email now goes through Resend (same From/Reply-To as send-email) instead of Yahoo SMTP.
import { createClient } from "jsr:@supabase/supabase-js@2";

const ALERT_TEXT_TO = "+15134432674";
const ALERT_EMAIL_TO = "thefliplab@yahoo.com";
const FROM = Deno.env.get("FLIPLAB_FROM") || "Coach Steve – Flip Lab <coachsteve@fliplabcoachsteve.com>";
const REPLY_TO = Deno.env.get("FLIPLAB_REPLY_TO") || "coachsteve@fliplabcoachsteve.com";

Deno.serve(async (req) => {
  const { token } = await req.json().catch(() => ({}));
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: c } = await db.from("claim_links").update({ notified: true }).eq("token", token || "").eq("status", "won").eq("notified", false).select().maybeSingle();
  if (!c) return new Response(JSON.stringify({ ok: true, skipped: true }));
  const { data: g } = await db.from("gyms").select("slug").eq("id", c.gym_id).maybeSingle();   // alerts go out from Steve's phone / email → Flip Lab only
  if (g?.slug !== "fliplab") return new Response(JSON.stringify({ ok: true, skipped: "not Flip Lab" }));
  const date = new Date(c.slot_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const msg = `FlipLab: ${c.student_name} claimed ${c.day.slice(0, 3)} ${date} ${c.time} (this week only).`;
  const out: Record<string, unknown> = {};

  // 1) Text to Steve's 513 phone
  const u = Deno.env.get("SMSGATE_USER"), pw = Deno.env.get("SMSGATE_PASS");
  if (u && pw) {
    try {
      const r = await fetch("https://api.sms-gate.app/3rdparty/v1/message", { method: "POST",
        headers: { Authorization: "Basic " + btoa(u + ":" + pw), "Content-Type": "application/json" },
        body: JSON.stringify({ textMessage: { text: msg }, phoneNumbers: [ALERT_TEXT_TO] }) });
      out.text = r.ok;
    } catch (e) { out.text = false; out.textError = String((e as Error)?.message || e).slice(0, 200); }
  } else out.text = "texting not set up";

  // 2) Email to thefliplab@yahoo.com via Resend
  const key = Deno.env.get("RESEND_API_KEY");
  const subject = `Spot claimed: ${c.student_name} ${c.day.slice(0, 3)} ${date} ${c.time}`;
  let ok = false, error: string | null = null;
  if (key) {
    try {
      const r = await fetch("https://api.resend.com/emails", { method: "POST",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ from: FROM, to: [ALERT_EMAIL_TO], reply_to: REPLY_TO, subject, text: msg }) });
      if (r.ok) ok = true; else error = `Resend ${r.status}: ${(await r.text()).slice(0, 250)}`;
    } catch (e) { error = String((e as Error)?.message || e).slice(0, 300); }
  } else error = "Email isn't set up";
  out.email = ok;
  await db.from("email_log").insert({ gym_id: c.gym_id, to_email: ALERT_EMAIL_TO, student_id: c.student_id || null, family_name: null,
    subject, body: msg, status: ok ? "Sent" : "Failed", error, batch: "claim-alert" });

  return new Response(JSON.stringify({ ok: true, ...out }));
});
