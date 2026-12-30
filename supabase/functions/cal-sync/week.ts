// @ts-nocheck
// FlipLab 3.0 shared week logic — used by index.html AND the cal-sync edge function (supabase/functions/cal-sync/week.ts is a copy + exports).
// Change it here, then re-copy to the edge function (see supabase/functions/cal-sync/README.md).
const runsBetween = (l, from, to) => { const st = l.start_date && l.start_date > from ? l.start_date : from; return (!l.end_date || l.end_date > st) && (!to || !l.start_date || l.start_date <= to); };
const DAYS = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
function timeVal(t) {
  const m = String(t || '').trim().match(/^(\d{1,2}):?(\d{2})?\s*([AaPp])?/); if (!m) return 9999;
  let h = +m[1] % 12; if (m[3] && /p/i.test(m[3])) h += 12; return h * 60 + (+m[2] || 0);
}
const PRICING = { Solo: { '30 min': '$40', '45 min': '$60', '60 min': '$80' }, Shared: { '30 min': '$30', '45 min': '$45', '60 min': '$60' } };
const priceFor = (dur, type) => (PRICING[type] || PRICING.Solo)[dur] || (PRICING[type] || PRICING.Solo)['30 min'];
const minsOf = d => parseInt(d) || 30;
// Is this lesson going on at that time? (a 45/60 min lesson also holds the half hour it runs into)
const coversTime = (p, time) => { if (p.time === time) return true; const a = timeVal(p.time), b = timeVal(time); return a < 9999 && b < 9999 && b > a && b < a + minsOf(p.duration); };
// Do two lessons on the same day overlap?
const lapsTime = (p, time, dur) => coversTime(p, time) || coversTime({ time, duration: dur }, p.time);
const isSpecial = p => (p.extra || {}).SpecialPrice === 'Yes';
// One-week length (exception extra.Duration): regular price for that length; a ★ special price is scaled (e.g. $25 for 30 min → $50 for 60)
const weekLen = (p, d) => { const was = p.duration || '30 min'; if (!d) return p;
  return { ...p, baseDur: was, duration: d, ...(d === was ? {} : { price: isSpecial(p) ? scalePrice(p.price, was, d) : priceFor(d, p.lesson_type === 'Shared' ? 'Shared' : 'Solo') }) }; };
const scalePrice = (price, from, to) => '$' + Math.round((parseFloat(String(price || '').replace(/[^0-9.]/g, '')) || 0) * minsOf(to) / minsOf(from) * 100) / 100;
function applyExceptions(lessons, exs) {
  const map = {}, addRows = [], attached = {}, out = [];
  exs.forEach(e => { if (e.lesson_id) map[e.lesson_id] = e; if (e.type === 'Add') addRows.push(e); });
  lessons.forEach(src => {
    const p = { ...src, exType: '', bday: src.day, btime: src.time }, ex = map[p.id];
    if (!ex) return out.push(p);
    const dur = (ex.extra || {}).Duration, q = weekLen(p, dur);
    if (ex.type === 'Cancel') return out.push({ ...p, status: 'Cancelled', exType: 'Cancel' });
    if (ex.type === 'Move') {
      out.push({ ...p, status: 'Cancelled', exType: 'MoveOrigin' });
      attached[ex.id] = true;
      // A one-week move can also change the lesson type (e.g. Shared → Solo when filling an empty slot) — price follows unless ★ special
      const t = ex.lesson_type, typ = t ? { lesson_type: t, typeSet: true, ...(isSpecial(p) ? {} : { price: priceFor(q.duration || '30 min', t) }) } : {};
      return out.push({ ...q, day: ex.new_day || p.day, time: ex.new_time || p.time, coach: ex.new_coach || p.coach, ...typ, exType: 'Move' });
    }
    if (ex.type === 'PriceOverride' && dur && !ex.lesson_type) return out.push({ ...q, exType: 'Length' });   // only the length changed this week
    if (ex.type === 'PriceOverride') return out.push({ ...q, lesson_type: ex.lesson_type || 'Solo', price: dur && isSpecial(p) ? q.price : priceFor(q.duration || '30 min', ex.lesson_type || 'Solo'), exType: 'PriceOverride' });
    if (ex.type === 'Add') {
      out.push(p); attached[ex.id] = true;
      return out.push({ ...q, id: p.id + '_EX_' + ex.id, day: ex.new_day || p.day, time: ex.new_time || p.time, coach: ex.new_coach || p.coach, exType: 'Add' });
    }
    out.push(p);
  });
  addRows.forEach(e => {
    if (attached[e.id]) return;
    out.push({ id: 'EX_ONLY_' + e.id, student_id: e.student_id, student_name: e.student_name, coach: e.new_coach || e.coach,
      day: e.new_day || '', time: e.new_time || '', bday: e.new_day || '', btime: e.new_time || '', duration: (e.extra || {}).Duration || '30 min', status: 'Confirmed', lesson_type: e.lesson_type || 'Solo',
      notes: e.notes, pair_id: '', exType: 'Add', ...((e.extra || {}).Price ? { price: e.extra.Price, extra: { SpecialPrice: 'Yes' } } : {}) });
  });
  // Auto "Shared" when 2+ active lessons share a day+time with the same coach (unless a PriceOverride kept it Solo)
  const cnt = {};
  out.forEach(p => { if (p.status !== 'Cancelled') { const k = p.day + '|' + p.time + '|' + (p.coach || ''); cnt[k] = (cnt[k] || 0) + 1; } });
  // Same as 2.0 getPrivates: a shared slot always uses the Shared price (stored price is ignored)
  out.forEach(p => { if (p.status !== 'Cancelled' && p.exType !== 'PriceOverride' && cnt[p.day + '|' + p.time + '|' + (p.coach || '')] >= 2) { p.lesson_type = 'Shared'; if (!isSpecial(p)) p.price = priceFor(p.duration || '30 min', 'Shared'); } });
  // Alone in the slot → Solo price: a Shared lesson left by itself (partner cancelled, moved, or dropped) always bills as Solo.
  // Only a type picked in the pop-up (PriceOverride / Move type) overrides this.
  out.forEach(p => { if (p.status !== 'Cancelled' && p.lesson_type === 'Shared' && p.exType !== 'PriceOverride' && !p.typeSet && cnt[p.day + '|' + p.time + '|' + (p.coach || '')] === 1) { p.lesson_type = 'Solo'; if (!isSpecial(p)) p.price = priceFor(p.duration || '30 min', 'Solo'); } });
  return out;
}

// One week's lessons as they really are: weekly lessons running that week + that week's changes (Cancel / Move / Add / PriceOverride).
// lessons = private_lessons not Cancelled/Dropped; exs = schedule_exceptions for week_start ws not Deleted/Expired; we = Sunday of the week.
// Every-other-week lessons: extra.EveryOther = a Monday (YYYY-MM-DD) it runs; it runs every 2nd week from there.
const offWeek = (p, ws) => { const a = (p.extra || {}).EveryOther; return !!a && Math.abs(Math.round((Date.parse(ws) - Date.parse(a)) / 6048e5)) % 2 === 1; };
function buildWeek(lessons, exs, ws, we) {
  const base = lessons.filter(p => !(p.start_date && p.start_date > we) && !(p.end_date && p.end_date <= ws) && !offWeek(p, ws));
  return applyExceptions(base, exs);
}
export { applyExceptions, buildWeek, timeVal, DAYS, runsBetween, priceFor, isSpecial, coversTime, lapsTime };
