// FlipLab 3.0 — send email. Flip Lab: through Resend.com as "Coach Steve – Flip Lab" <coachsteve@fliplabcoachsteve.com>, replies to thefliplab@yahoo.com (Dec 12: Yahoo allowed only 9 per login).
// Other gyms: only through their OWN connected email (email-connect, SMTP).
// Called by the admin page (signed-in user; verify_jwt on).
//   { messages: [{ to, subject, text, student_id?, family? }], batch? }  → up to 25 per call. Flip Lab (Resend): 0.6s apart; one failed email doesn't stop the rest.
//   Other gyms (SMTP): ONE login, 4s apart; any error stops the call (no re-login), rest marked Failed → { sent, failed, stopped }
//   Each email logged to email_log (status Sent / Failed).
// Secrets: RESEND_API_KEY (Flip Lab). Optional FLIPLAB_FROM, FLIPLAB_REPLY_TO.
// SMTP uses port 465 (Supabase blocks 25 and 587).
import { createClient } from "jsr:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const okEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Claim links (Openings) become buttons in the gym's main color: "Mon Nov 9 at 4:00 PM: <link>" → BOOK MON NOV 9 · 4:00 PM; a link inside a sentence → BOOK THIS SPOT. Plain-text part keeps the links.
// Dec 14: short website links (fliplabcoachsteve.com/c/CODE, Communicate make-ups) are buttons too → PICK A TIME
const CLAIM = /(https?:\/\/[^\s<]+\/claim\.html\?t=[^\s<]+|https?:\/\/(?:www\.)?fliplabcoachsteve\.com\/c\/[^\s<]+)/;
const btn = (u: string, label: string, color: string) => `<a href="${u}" style="display:block;text-align:center;background:${color};color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:13px;border-radius:6px;margin:10px 0;letter-spacing:.5px">${label}</a>`;
const link = (s: string) => s.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
const toHtml = (t: string, color = "#1D9E75") => {
  let n = 0;
  const out = esc(t).split("\n").map((line) => {
    const m = line.match(CLAIM);
    if (!m) return link(line) + "<br>";
    const short = !/claim\.html/.test(m[1]); if (!short) n++;
    const before = line.slice(0, m.index).trim(), after = line.slice(m.index! + m[1].length).trim();
    const day = before.match(/^((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b.*):$/);
    if (day && !after) return btn(m[1], "BOOK " + day[1].toUpperCase().replace(" AT ", " · "), color);
    return (before ? before + "<br>" : "") + btn(m[1], short ? "PICK A TIME" : "BOOK THIS SPOT", color) + (after ? link(after) + "<br>" : "");
  }).join("");
  return `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5">${out}${n > 1 ? '<div style="font-size:12px;color:#999999;margin-top:6px">You can book one of these times.</div>' : ""}</div>`;
};
const HOSTS: Record<string, string> = { gmail: "smtp.gmail.com", yahoo: "smtp.mail.yahoo.com", aol: "smtp.aol.com" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errOf = (e: unknown) => String((e as Error)?.message || e).slice(0, 300);

// Resend.com (Flip Lab). Returns "" when sent, or the error text.
// Dec 14: List-Unsubscribe header (helps Yahoo/Gmail keep it out of spam) + a short footer. Unsubscribe = email to coachsteve@ → Steve's Yahoo.
const UNSUB = "<mailto:coachsteve@fliplabcoachsteve.com?subject=Unsubscribe>";
const FOOT_T = "\n\n--\nFlip Lab with Coach Steve · fliplabcoachsteve.com\nDon't want these emails? Reply with \"unsubscribe\".";
const FOOT_H = '<div style="font-family:Arial,sans-serif;font-size:12px;color:#999999;margin-top:18px;border-top:1px solid #eeeeee;padding-top:8px">Flip Lab with Coach Steve · fliplabcoachsteve.com<br>Don\'t want these emails? Reply with "unsubscribe".</div>';
async function resendSend(key: string, mail: { from: string; reply_to: string; to: string; subject: string; text: string; html: string }) {
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: mail.from, to: [mail.to], reply_to: mail.reply_to, subject: mail.subject, text: mail.text + FOOT_T, html: mail.html + FOOT_H, headers: { "List-Unsubscribe": UNSUB } }),
    });
    if (r.ok) return "";
    const b = await r.json().catch(() => ({}));
    return `Resend ${r.status}: ${b?.message || b?.name || "error"}`.slice(0, 300);
  } catch (e) { return errOf(e); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const user = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
  const { data: gyms } = await user.from("gyms").select("id,name,slug").limit(1);           // RLS: only the signed-in owner's gym
  if (!gyms?.length) return json({ error: "Not signed in" }, 401);
  const gym = gyms[0].id;
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const isFL = gyms[0].slug === "fliplab";
  // Flip Lab → Resend (secret RESEND_API_KEY). Other gyms → only their OWN connected email (email-connect); never Steve's.
  let from = "", pw: string | undefined, host = "", name = gyms[0].name;
  const rkey = Deno.env.get("RESEND_API_KEY") || "";
  const flFrom = Deno.env.get("FLIPLAB_FROM") || "Coach Steve – Flip Lab <coachsteve@fliplabcoachsteve.com>";
  const flReply = Deno.env.get("FLIPLAB_REPLY_TO") || "thefliplab@yahoo.com";
  if (isFL) { name = "Flip Lab"; if (!rkey) return json({ error: "Email isn't set up yet" }, 500); }
  else {
    const { data: cr } = await db.rpc("gym_email_get", { p_gym: gym });
    const c = (cr || [])[0];
    if (!c) return json({ error: "Connect your email in Settings first" }, 403);
    from = c.address; pw = c.pw; host = HOSTS[c.provider] || "";
    if (!pw || !host) return json({ error: "Email isn't set up yet" }, 500);
  }
  const { messages = [], batch = null } = await req.json().catch(() => ({}));
  const { data: gs } = await db.from("gym_settings").select("value").eq("gym_id", gym).eq("key", "settings").maybeSingle();
  const color = /^#[0-9a-f]{6}$/i.test(gs?.value?.color || "") ? gs!.value.color : "#1D9E75";

  // Other gyms (SMTP): ONE login per call, 4s apart. Any error → stop, no automatic re-login; rest marked Failed (Resend later).
  const connect = () => new SMTPClient({ connection: { hostname: host, port: 465, tls: true, auth: { username: from, password: pw! } } });
  const close = async (c: SMTPClient | null) => { try { await c?.close(); } catch (_) { /* already closed */ } };
  let client: SMTPClient | null = null, stopped = "";

  const results = [];
  for (const [i, m] of messages.slice(0, 25).entries()) {
    const to = String(m.to || "").trim();
    let ok = false, error: string | undefined;
    const subject = m.subject || name, text = m.text || "", html = toHtml(text, color);
    if (!okEmail(to) || !m.text) error = "Bad email address or empty message";
    else if (stopped) error = stopped;
    else if (isFL) {
      if (i > 0) await sleep(600);     // Resend allows a few per second
      error = (await resendSend(rkey, { from: flFrom, reply_to: flReply, to, subject, text, html })) || undefined;
      ok = !error;
      if (error && /\b(401|403)\b/.test(error)) stopped = "Email service key problem. Tell Claude.";
    } else {
      if (i > 0) await sleep(4000);   // go easy on the mail server
      try { if (!client) client = connect(); await client.send({ from: `${name} <${from}>`, to, subject, content: text, html } as never); ok = true; }
      catch (e) {
        error = errOf(e);
        stopped = /auth/i.test(error) ? "Mail server is blocking logins for now. Resend in 30 min." : "Mail server stopped this send. Tap Resend.";
        await close(client); client = null;
      }
    }
    await db.from("email_log").insert({ gym_id: gym, to_email: to || "(none)", student_id: m.student_id || null, family_name: m.family || null,
      subject, body: text, status: ok ? "Sent" : "Failed", error: error || null, batch });
    results.push({ to, ok, error, family: m.family || null });
  }
  await close(client);
  return json({ sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, stopped: stopped || null, results });
});
