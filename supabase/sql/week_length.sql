-- 45/60 min lessons hold the half hour they run into (claim links + public sign-up). Run together with the week-length page + functions.
-- One-week length lives in schedule_exceptions.extra.Duration (same rule as week.js: coversTime).
create or replace function public.lesson_covers(p_start text, p_dur text, p_slot text)
returns boolean language plpgsql immutable set search_path to 'public' as $f$
declare a time; b time; m int := coalesce(nullif(substring(coalesce(p_dur, '') from '^\s*(\d+)'), '')::int, 30);
begin
  if p_start = p_slot then return true; end if;
  a := p_start::time; b := p_slot::time;
  return b > a and extract(epoch from (b - a)) / 60 < m;
exception when others then return false;
end $f$;
revoke all on function public.lesson_covers(text, text, text) from public, anon, authenticated;

-- Same columns as before; a longer lesson also returns the 15-minute marks it runs through, so exact-time checks see them as busy
create or replace function public.claim_busy(p_gym uuid, p_ws date)
returns table(day text, "time" text, coach text) language sql stable security definer set search_path to 'public' as $f$
  with ex as (select * from schedule_exceptions where gym_id = p_gym and week_start = p_ws and coalesce(status, '') not in ('Deleted', 'Expired')),
  last_ex as (select distinct on (lesson_id) * from ex where lesson_id is not null order by lesson_id, created_at desc),
  base as (select l.* from private_lessons l where l.gym_id = p_gym and coalesce(l.status, '') not in ('Cancelled', 'Dropped')
    and (l.start_date is null or l.start_date <= p_ws + 6) and (l.end_date is null or l.end_date > p_ws)
    and not (coalesce(l.extra->>'EveryOther', '') <> '' and mod(abs(round((p_ws - (l.extra->>'EveryOther')::date) / 7.0))::int, 2) = 1)),
  busy as (
    select b.day, b.time, b.coach, coalesce(e.extra->>'Duration', b.duration) dur from base b left join last_ex e on e.lesson_id = b.id where coalesce(e.type, '') not in ('Cancel', 'Move')
    union all
    select coalesce(nullif(e.new_day, ''), b.day), coalesce(nullif(e.new_time, ''), b.time), coalesce(nullif(e.new_coach, ''), b.coach), coalesce(e.extra->>'Duration', b.duration)
      from base b join last_ex e on e.lesson_id = b.id where e.type = 'Move'
    union all
    select e.new_day, e.new_time, coalesce(nullif(e.new_coach, ''), e.coach), coalesce(e.extra->>'Duration', b.duration)
      from ex e left join base b on b.id = e.lesson_id where e.type = 'Add')
  select day, time, coach from busy
  union all
  select y.day, to_char(y.time::time + make_interval(mins => n), 'FMHH12:MI AM'), y.coach
    from busy y cross join generate_series(15, 105, 15) n
    where y.time ~* '^\d{1,2}:\d{2}\s*[ap]m$' and n < coalesce(nullif(substring(coalesce(y.dur, '') from '^\s*(\d+)'), '')::int, 30) and y.dur !~ '^\s*30\M'
$f$;

-- Small edits inside the existing functions; stops if the text isn't found exactly once
do $do$
declare r record; d text;
begin
  for r in select * from (values
    ('claim_take', $a$new_day = c.day and new_time = c.time and coalesce(new_coach, coach, '') = coalesce(c.coach, '')) then$a$,
      $b$new_day = c.day and new_time = c.time and coalesce(new_coach, coach, '') = coalesce(c.coach, ''))
     or exists (select 1 from claim_busy(c.gym_id, c.week_start::date) b where b.day = c.day and b.time = c.time and claim_same_coach(b.coach, c.coach)) then$b$),
    ('signup_slots', $a$pl.day=s.day and pl.time=s.time) as taken$a$, $b$pl.day=s.day and lesson_covers(pl.time,pl.duration,s.time)) as taken$b$),
    ('signup_register', $a$if not joining and exists(select 1 from private_lessons pl where pl.gym_id=g and signup_live(pl) and pl.day=sl.day and pl.time=sl.time and$a$,
      $b$if not joining and exists(select 1 from private_lessons pl where pl.gym_id=g and signup_live(pl) and pl.day=sl.day and lesson_covers(pl.time,pl.duration,sl.time) and$b$)
  ) v(fn, a, b) loop
    d := pg_get_functiondef(('public.' || r.fn)::regproc);
    if position(r.b in d) > 0 then continue; end if;   -- already done
    if (length(d) - length(replace(d, r.a, ''))) / length(r.a) <> 1 then raise exception 'week_length: % changed, edit by hand', r.fn; end if;
    execute replace(d, r.a, r.b);
  end loop;
end $do$;
