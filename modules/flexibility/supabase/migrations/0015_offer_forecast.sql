-- Nexgen OS — module `flexibility` 0.15.0: the flexibility an offer can still
-- give, quarter hour by quarter hour, over its window (decision 0058).
--
-- The party an offer is made to plans on a grid: before it asks an order, it
-- reads, bucket by bucket, how much power the pool can still give in the
-- direction of the offer and the energy that makes. A forecast is a read,
-- never a limit and never stored (decision 0065): each time it is asked, it
-- sums, over the devices of the offer whose participant, and each group up to
-- the one that offers, takes part on the days of the bucket
-- (`flexibility.participation_gaps()`), what each can give — the lesser of
-- what the offer allows of it and what it declares, as
-- `flexibility.offer_capacity()` reads it — less what is already asked of it
-- in that direction over the bucket, under this offer, another or none, never
-- below zero. An activation whose command was dismissed or failed holds
-- nothing. One device that says neither what it can give nor what the offer
-- allows of it leaves the bucket undecided, null, rather than a figure too
-- small.

set search_path = nexgen, extensions;

create or replace function flexibility.offer_forecast(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (bucket timestamptz, devices integer, capacity_kw numeric, asked_kw numeric,
               available_kw numeric, available_kwh numeric, cumulative_kwh numeric)
language plpgsql
stable
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
begin
  select * into o from flexibility.offers where id = p_offer_id;
  if not found then
    raise exception 'offer_not_found: %', p_offer_id using errcode = 'no_data_found';
  end if;
  if p_step is null or p_step <= interval '0' or p_step >= interval '1 day'
     or extract(year from p_step) <> 0 or extract(month from p_step) <> 0
     or extract(epoch from (o.window_end - o.window_start))::numeric % extract(epoch from p_step)::numeric <> 0 then
    raise exception 'step_unsupported: % does not divide the window of offer % from % to %', p_step, o.id, o.window_start, o.window_end
      using errcode = 'invalid_parameter_value';
  end if;

  return query
  with buckets as (
    select b from generate_series(o.window_start, o.window_end - p_step, p_step) b
  ),
  part as (
    -- What each device that takes part in the bucket can give, and what is already asked of it.
    select bk.b,
           least(od.max_kw, case o.direction when 'up' then fd.power_up_kw else fd.power_down_kw end) cap,
           coalesce((select sum(a.requested_kw
                                * extract(epoch from (least(a.end_at, bk.b + p_step) - greatest(a.start_at, bk.b)))::numeric
                                / extract(epoch from p_step)::numeric)
                       from flexibility.activations a
                       left join actions.actions c on c.id = a.command_id
                      where a.device_id = od.device_id
                        and a.direction = o.direction
                        and a.start_at < bk.b + p_step and a.end_at > bk.b
                        and coalesce(c.status, 'proposed') not in ('dismissed', 'failed')), 0) asked
      from buckets bk
      cross join flexibility.offer_devices od
      join flexibility.devices fd on fd.id = od.device_id
     where od.offer_id = o.id
       and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, bk.b, bk.b + p_step))
  ),
  sums as (
    select bk.b,
           count(p.b)::integer n,
           case when bool_or(p.b is not null and p.cap is null) then null else coalesce(sum(p.cap), 0) end cap,
           coalesce(sum(p.asked), 0) asked,
           case when bool_or(p.b is not null and p.cap is null) then null else coalesce(sum(greatest(p.cap - p.asked, 0)), 0) end avail
      from buckets bk
      left join part p on p.b = bk.b
     group by bk.b
  )
  select s.b, s.n, s.cap, s.asked, s.avail,
         s.avail * extract(epoch from p_step)::numeric / 3600,
         case when bool_and(s.avail is not null) over w
              then sum(s.avail * extract(epoch from p_step)::numeric / 3600) over w end
    from sums s
  window w as (order by s.b)
   order by s.b;
end;
$$;

comment on function flexibility.offer_forecast(uuid, interval) is
  'The flexibility an offer can still give over its window, bucket by bucket of the step (15 minutes by default, dated at its start, UTC): the devices of the offer that take part in the bucket (their participant and each group up to the one that offers, flexibility.participation_gaps()), the power they can give in the direction of the offer (kW, the lesser of offer_devices.max_kw and what each declares, as flexibility.offer_capacity()), the power already asked of them in that direction over the bucket (kW, its mean, under any offer or none; an activation whose command was dismissed or failed holds nothing), the power still available (kW, device by device, never below zero), its energy over the bucket (kWh) and the energy cumulated from the start of the window (kWh). Null where a device says neither what it can give nor what the offer allows of it, and in the cumulated energy from there on. A forecast, not a limit: read each time, stored nowhere. Refuses offer_not_found (also for an offer the person cannot read), step_unsupported (a step of a day or more, or one that does not divide the window), and time_zone_required (a period without a time zone).';

grant execute on function flexibility.offer_forecast(uuid, interval) to authenticated, service_role;

update modules
   set version = '0.15.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, the activations asked of them while they take part, one by one or as one order on the offer split over its devices, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
