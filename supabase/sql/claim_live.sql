-- Self-updating claim links (Dec 27, 2026). Same open-time rules as openSlots() in portal-act + buildWeek() in week.js.
-- Change those rules there → change them here too.

-- Every day + time that has someone in it that week (weekly lessons, moves, one-time adds).
create or replace function public.claim_busy(p_gym uuid, p_ws date)
returns table(day text, "time" text, coach text) language sql stable security definer set search_path to 'public' as $$
  with ex as (select * from schedule_exceptions where gym_id = p_gym and week_start = p_ws and coalesce(status, '') not in ('Deleted', 'Expired')),
  last_ex as (select distinct on (lesson_id) * from ex where lesson_id is not null order by lesson_id, created_at desc),
  base as (select l.* from private_lessons l where l.gym_id = p_gym and coalesce(l.status, '') not in ('Cancelled', 'Dropped')
    and (l.start_date is null or l.start_date <= p_ws + 6) and (l.end_date is null or l.end_date > p_ws)
    and not (coalesce(l.extra->>'EveryOther', '') <> '' and mod(abs(round((p_ws - (l.extra->>'EveryOther')::date) / 7.0))::int, 2) = 1))
  select b.day, b.time, b.coach from base b left join last_ex e on e.lesson_id = b.id where coalesce(e.type, '') not in ('Cancel', 'Move')
  union all
  select coalesce(nullif(e.new_day, ''), b.day), coalesce(nullif(e.new_time, ''), b.time), coalesce(nullif(e.new_coach, ''), b.coach)
    from base b join last_ex e on e.lesson_id = b.id where e.type = 'Move'
  union all
  select e.new_day, e.new_time, coalesce(nullif(e.new_coach, ''), e.coach) from ex e where e.type = 'Add'
$$;

create or replace function public.claim_same_coach(a text, b text) returns boolean language sql immutable as $$
  select coalesce(a, '') in ('', 'TBD') or coalesce(b, '') in ('', 'TBD') or regexp_replace(a, '^coach\s+', '', 'i') = regexp_replace(b, '^coach\s+', '', 'i')
$$;

-- Open times that week for one coach: slots on the Slots tab, nobody in them, not a day off, more than an hour away.
create or replace function public.claim_open_slots(p_gym uuid, p_ws date, p_coach text)
returns table(day text, "time" text, slot_date date) language sql stable security definer set search_path to 'public' as $$
  with md as (select to_char(p_ws, 'MM-DD') v),
  se as (select s.*, case when s.start_md <= s.end_md then md.v between s.start_md and s.end_md else md.v >= s.start_md or md.v <= s.end_md end covers
    from seasons s, md where s.gym_id = p_gym),
  rep as (select id from se where covers and replaces order by sort desc nulls last limit 1),
  ids as (select id from rep
    union select id from se where covers and not exists (select 1 from rep)
    union (select id from se where not exists (select 1 from rep) order by coalesce(sort, 0) limit 1)),
  busy as (select * from claim_busy(p_gym, p_ws)),
  sl as (select distinct a.day, a.time, p_ws + array_position(array['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], a.day) - 1 d
    from available_slots a
    where a.gym_id = p_gym and a.active and coalesce(a.extra->>'test', '') in ('', 'false') and claim_same_coach(a.coach, p_coach)
      and a.time ~* '^\d{1,2}:\d{2}\s*[ap]m$'
      and (not exists (select 1 from se) or coalesce(a.season_id, case when a.is_summer then 'fliplab:summer' else 'fliplab:school' end) in (select id from ids))
      and not exists (select 1 from busy b where b.day = a.day and b.time = a.time and claim_same_coach(b.coach, a.coach)))
  select sl.day, sl.time, sl.d from sl
  where sl.d + sl.time::time > (now() at time zone 'America/New_York') + interval '60 minutes'
    and not exists (select 1 from days_off o where o.gym_id = p_gym and sl.d between o.start_date and o.end_date and claim_same_coach(o.coach, p_coach))
$$;

-- What a multi-time link shows right now. Null = one-spot or unknown link → the page uses claim_info as before.
create or replace function public.claim_live(t text) returns json language plpgsql stable security definer set search_path to 'public' as $$
declare c claim_links; w claim_links; g text; n int; o json;
begin
  select * into c from claim_links where token = t;
  if not found or position('_' in c.batch_id) = 0 then return null; end if;
  select count(*) into n from claim_links x where x.gym_id = c.gym_id and split_part(x.batch_id, '_', 1) = split_part(c.batch_id, '_', 1)
    and x.waitlist_id is not distinct from c.waitlist_id and (c.waitlist_id is not null or x.student_id = c.student_id);
  if n < 2 then return null; end if;
  select * into w from claim_links x where x.gym_id = c.gym_id and split_part(x.batch_id, '_', 1) = split_part(c.batch_id, '_', 1) and x.status = 'won'
    and x.waitlist_id is not distinct from c.waitlist_id and (c.waitlist_id is not null or x.student_id = c.student_id) limit 1;
  select name into g from gyms where id = c.gym_id;
  if w.token is not null then
    o := json_build_array(json_build_object('token', w.day || '|' || w.time, 'day', w.day, 'date', to_char(w.slot_date, 'Mon FMDD'), 'time', w.time, 'coach', w.coach, 'price', w.price, 'state', 'won'));
  else
    select coalesce(json_agg(json_build_object('token', s.day || '|' || s.time, 'day', s.day, 'date', to_char(s.slot_date, 'Mon FMDD'), 'time', s.time,
      'coach', c.coach, 'price', c.price, 'state', 'open') order by s.slot_date, s.time::time), '[]'::json) into o
      from claim_open_slots(c.gym_id, c.week_start::date, c.coach) s;
  end if;
  return json_build_object('live', true, 'gym', g, 'first', split_part(coalesce(c.student_name, ''), ' ', 1), 'opts', o);
end $$;

-- Book a time from a multi-time link. Checks the real schedule again first.
create or replace function public.claim_live_take(t text, p_day text, p_time text) returns json language plpgsql security definer set search_path to 'public' as $$
declare c claim_links; r claim_links; s record; v json; pre text;
begin
  v := claim_live(t);
  if v is null then return json_build_object('state', 'missing'); end if;
  select * into c from claim_links where token = t;
  perform pg_advisory_xact_lock(hashtext('claim' || c.gym_id::text || c.week_start));
  pre := split_part(c.batch_id, '_', 1);
  if exists (select 1 from claim_links x where x.gym_id = c.gym_id and split_part(x.batch_id, '_', 1) = pre and x.status = 'won'
    and x.waitlist_id is not distinct from c.waitlist_id and (c.waitlist_id is not null or x.student_id = c.student_id)) then return json_build_object('state', 'used'); end if;
  select * into s from claim_open_slots(c.gym_id, c.week_start::date, c.coach) o where o.day = p_day and o.time = p_time;
  if not found then return json_build_object('state', 'taken'); end if;
  select * into r from claim_links x where x.gym_id = c.gym_id and split_part(x.batch_id, '_', 1) = pre and x.day = p_day and x.time = p_time
    and x.waitlist_id is not distinct from c.waitlist_id and (c.waitlist_id is not null or x.student_id = c.student_id) limit 1;
  if r.token is null then   -- a time that opened after the send
    r := c; r.token := substr(replace(gen_random_uuid()::text, '-', ''), 1, 12); r.batch_id := pre || '_' || p_day || replace(p_time, ' ', '');
    r.day := p_day; r.time := p_time; r.slot_date := s.slot_date; r.status := 'open'; r.claimed_at := null; r.notified := false;
    insert into claim_links select r.*;
  end if;
  insert into schedule_exceptions (gym_id, lesson_id, student_id, student_name, coach, base_day, base_time, week_start, original_date, type,
      new_day, new_time, new_coach, status, notes, lesson_type, created_at, extra)
    values (c.gym_id, 'BASE_' || c.student_id || '_' || p_day, c.student_id, c.student_name, c.coach, '', '', c.week_start::date, s.slot_date, 'Add',
      p_day, p_time, c.coach, 'Active', case when c.waitlist_id is null then 'Make-up (from Communicate)' else 'Claimed from text link' end, 'Solo', now(),
      jsonb_build_object('ClaimToken', r.token) || case when c.waitlist_id is null and c.price is not null then jsonb_build_object('Price', '$' || replace(c.price, '$', '')) else '{}'::jsonb end);
  update claim_links set status = 'won', claimed_at = now(), notified = false where token = r.token;
  update claim_links set status = 'lost' where gym_id = c.gym_id and batch_id = r.batch_id and token <> r.token and status = 'open';
  update claim_links x set status = 'used' where x.gym_id = c.gym_id and x.status = 'open' and split_part(x.batch_id, '_', 1) = pre
    and x.waitlist_id is not distinct from c.waitlist_id and (c.waitlist_id is not null or x.student_id = c.student_id);
  perform net.http_post(url := 'https://angmtyojkwlrefxpcgoa.supabase.co/functions/v1/claim-notify',
    headers := '{"Content-Type":"application/json"}'::jsonb, body := json_build_object('token', r.token)::jsonb);
  return json_build_object('state', 'won');
end $$;

revoke execute on function public.claim_busy(uuid, date), public.claim_open_slots(uuid, date, text) from public, anon, authenticated;
grant execute on function public.claim_live(text), public.claim_live_take(text, text, text) to anon, authenticated;

-- One-spot links (claim_take): a lesson MOVED into the time now counts as taken too (before: only one-time adds).
-- Edits the live function in place so nothing else in it changes; stops if the expected line isn't there.
do $do$
declare d text := pg_get_functiondef('public.claim_take(text)'::regprocedure); n text;
begin
  n := replace(d, 'week_start = c.week_start::date and type = ''Add''', 'week_start = c.week_start::date and type in (''Add'', ''Move'')');
  if n = d then raise exception 'claim_take: line not found, nothing changed'; end if;
  execute n;
end $do$;
