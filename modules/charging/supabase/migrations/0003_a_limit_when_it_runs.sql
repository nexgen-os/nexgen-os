-- Nexgen OS — module `charging` 0.5.0: a limit is kept from the instant it runs.
--
-- The setpoint series of a charger says what its station accepted. A charging
-- profile accepted ahead of its start had its first limit stored at the
-- instant of the answer: 4 kW from 22:00, accepted at 10:00, read as 4 kW all
-- day. A recurring profile was laid on the first day of its recurrence: once
-- that day was past, its last limit was stored whatever the hour. And a profile
-- not valid yet was stored as if it were.
--
-- charging.report() now lays a recurring profile on the recurrence running at
-- the answer, or on the next one when the duration of that one is over, reads
-- nothing before valid_from, and stores the first limit when it starts to
-- hold. A recurrence is 24 hours, or seven times 24, as the station counts it
-- (OCPP). The command is acknowledged at the instant of the answer, as before.
-- Nothing stored changes; no signature does.

set search_path = nexgen, extensions;

create or replace function charging.report(p_action_id uuid, p_at timestamptz, p_failure text default null)
returns void
language plpgsql
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  pr      charging.profiles%rowtype;
  v_every interval;
  v_from  timestamptz;
  v_start timestamptz;
  v_at    timestamptz[];
  v_val   double precision[];
  v_day   date;
begin
  select * into pr from charging.profiles where action_id = p_action_id;
  if not found then
    raise exception 'profile_not_found: action % carries no charging profile', p_action_id using errcode = 'no_data_found';
  end if;
  if p_failure is not null then
    perform actions.report(p_action_id, p_at, p_failure);
    return;
  end if;
  -- The profile holds from the answer, or from its validity when that is later.
  v_from := greatest(p_at, pr.valid_from);
  -- A relative profile starts then; a recurring one is stored for the
  -- recurrence running then, or the next one once its duration is over.
  v_start := case when pr.kind = 'relative' then v_from else pr.starts_at end;
  if pr.kind = 'recurring' and v_start < v_from then
    v_every := case pr.recurrency when 'daily' then interval '24 hours' else interval '168 hours' end;
    v_start := v_start + floor(extract(epoch from v_from - v_start) / extract(epoch from v_every))::integer * v_every;
    if v_start + make_interval(secs => pr.duration_s) <= v_from then
      v_start := v_start + v_every;
    end if;
  end if;
  select array_agg(greatest(t.at, v_from) order by t.at), array_agg(t.value order by t.at)
    into v_at, v_val
    from (select v_start + make_interval(secs => (e->>'start_s')::double precision) as at,
                 lead(v_start + make_interval(secs => (e->>'start_s')::double precision)) over (order by (e->>'start_s')::double precision) as next_at,
                 (e->>'limit')::double precision / case pr.rate_unit when 'W' then 1000 else 1 end as value
            from jsonb_array_elements(pr.periods) e) t
   where t.next_at is null or t.next_at > v_from;
  -- The command stores its value when the first limit starts to hold; it is
  -- acknowledged, and done, at the answer.
  perform actions.report(p_action_id, v_at[1]);
  if v_at[1] > p_at then
    v_day := day_at('device', pr.device_id, p_at);
    update actions.actions
       set acknowledged_at = p_at, actual_start = least(actual_start, v_day), actual_end = greatest(least(actual_start, v_day), v_day)
     where id = p_action_id;
  end if;
  perform store(pr.series_id, v_at, v_val);
end;
$$;

comment on function charging.report(uuid, timestamptz, text) is
  'What a charger answered to a charging profile: accepted at an instant, its command is done and the periods still to come are stored in its setpoint series (kW or A), each when it starts, the one running at that instant from that instant; nothing before the profile starts or is valid, a recurring one on the recurrence running then, or the next; with a failure (refused, not supported, timeout), the command failed and says why. Refuses profile_not_found, and what actions.report() refuses.';

update nexgen.modules set version = '0.5.0' where code = 'charging';
