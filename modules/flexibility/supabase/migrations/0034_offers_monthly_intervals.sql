-- Nexgen OS — module `flexibility` 0.34.0: the quarter hours each device
-- type was a member and available, month by month over the offers of a
-- participant.
--
-- A pool is settled by period, month by month over every offer of the month
-- (`offers_monthly()`). The quarter hours its devices were members and
-- available were read offer by offer over its window
-- (`offer_intervals_by_type()`), never on the month the settlement reads.
--
-- `flexibility.offer_device_buckets(offer, step)` is the one place the
-- window of an offer is cut in buckets and each device it pools is read in
-- each of them: the buckets it is a member (`participation_gaps()`) and what
-- the offer may ask of it there (`offer_device_kw()`). It is read by the
-- module only, never by the API roles. `offer_intervals_by_type()` now sums
-- its rows, and
-- `flexibility.offers_monthly_intervals(participant, from, to, step)` sums
-- them per month and device type over the offers of a participant — a
-- household, or a group for the households it holds — for the buckets that
-- start in the period: the offers and the devices with a member bucket, the
-- device-buckets members and those available (null when a device of the type
-- says nothing in a bucket it is a member). A month is cut in the time zone
-- of the participant of each device, as `offers_monthly()` cuts it. Read by
-- whoever reads the offers of the participant (`data.read`, or
-- `flexibility.read`, the key of the party they are made to), never a
-- household. Read each time, stored nowhere: no table, no column (decision
-- 0065).

set search_path = nexgen, extensions;

create or replace function flexibility.offer_device_buckets(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (device_id uuid, bucket timestamptz, kw numeric)
language plpgsql
stable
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
  select od.device_id, bk.b, flexibility.offer_device_kw(o.id, od.device_id, bk.b, bk.b + p_step)
    from generate_series(o.window_start, o.window_end - p_step, p_step) bk(b)
    cross join flexibility.offer_devices od
   where od.offer_id = o.id
     and not exists (select 1 from flexibility.participation_gaps(od.device_id, o.participant_id, bk.b, bk.b + p_step));
end;
$$;

comment on function flexibility.offer_device_buckets(uuid, interval) is
  'The buckets of the step (15 minutes by default, dated at their start) of the window of an offer in which each device it pools is a member (its participant and each group up to the one that offers take part and the one that offers still holds it, flexibility.participation_gaps()), with what the offer may ask of it over the bucket (flexibility.offer_device_kw(), null when none of the three layers says). The one place the window of an offer is cut for its members, read by offer_intervals_by_type() and offers_monthly_intervals(); for the module, not the API roles. Refuses offer_not_found, step_unsupported, time_zone_required.';

revoke execute on function flexibility.offer_device_buckets(uuid, interval) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function flexibility.offer_device_buckets(uuid, interval) to service_role';
  end if;
end;
$$;

create or replace function flexibility.offer_intervals_by_type(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (device_type text, devices integer, intervals integer,
               member_intervals integer, available_intervals integer)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
begin
  o := flexibility.offer_read(p_offer_id);
  return query
  with part as (select * from flexibility.offer_device_buckets(o.id, p_step))
  select d.device_type::text,
         count(distinct od.device_id)::integer,
         (extract(epoch from (o.window_end - o.window_start)) / extract(epoch from p_step))::integer,
         count(p.device_id)::integer,
         case when bool_or(p.device_id is not null and p.kw is null) then null
              else count(p.device_id) filter (where p.kw > 0)::integer end
    from flexibility.offer_devices od
    join devices d on d.id = od.device_id
    left join part p on p.device_id = od.device_id
   where od.offer_id = o.id
   group by d.device_type
   order by d.device_type;
end;
$$;

create or replace function flexibility.offers_monthly_intervals(
  p_participant_id  uuid,
  p_from            timestamptz,
  p_to              timestamptz,
  p_step            interval default '15 minutes'
)
returns table (
  month                date,
  device_type          text,
  offers               integer,
  devices              integer,
  member_intervals     integer,
  available_intervals  integer
)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  v_organisation_id  uuid;
  v_device_id        uuid;
begin
  select p.organisation_id into v_organisation_id from participants p where p.id = p_participant_id;
  if v_organisation_id is null
     or not (caller_bypasses_rls()
             or row_has_capability(v_organisation_id, null, p_participant_id, 'data.read')
             or row_has_capability(v_organisation_id, null, p_participant_id, 'flexibility.read')) then
    raise exception 'participant_not_found: %', p_participant_id using errcode = 'no_data_found';
  end if;
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'period_invalid: from % to %', p_from, p_to using errcode = 'invalid_parameter_value';
  end if;

  -- A month is cut in the time zone of the participant of each device.
  select od.device_id into v_device_id
    from flexibility.offers o
    join flexibility.offer_devices od on od.offer_id = o.id
    left join participants dp on dp.id = participant_of('device', od.device_id)
   where o.participant_id = p_participant_id
     and o.window_start < p_to and o.window_end > p_from
     and dp.time_zone is null
   limit 1;
  if v_device_id is not null then
    raise exception 'time_zone_required: the months of % are cut in the time zone of its participant', v_device_id
      using errcode = 'invalid_parameter_value';
  end if;

  return query
  select (date_trunc('month', b.bucket at time zone dp.time_zone))::date,
         d.device_type::text,
         count(distinct o.id)::integer,
         count(distinct b.device_id)::integer,
         count(*)::integer,
         case when bool_or(b.kw is null) then null
              else count(*) filter (where b.kw > 0)::integer end
    from flexibility.offers o
    cross join lateral flexibility.offer_device_buckets(o.id, p_step) b
    join devices d on d.id = b.device_id
    join participants dp on dp.id = participant_of('device', b.device_id)
   where o.participant_id = p_participant_id
     and o.window_start < p_to and o.window_end > p_from
     and b.bucket >= p_from and b.bucket < p_to
   group by 1, 2
   order by 1, 2;
end;
$$;

comment on function flexibility.offers_monthly_intervals(uuid, timestamptz, timestamptz, interval) is
  'The quarter hours each device type was a member and available over the offers of a participant — a household, or a group for the households it holds — month by month, for the buckets of the step (15 minutes by default) of their windows that start in the period: per month (cut in the time zone of the participant of each device) and device type (devices.device_type), the offers and the devices with a bucket they are members, the device-buckets members (flexibility.participation_gaps()) and those in which the offer may ask the device something (flexibility.offer_device_kw() above zero); available null when a device of the type says none of the three in a bucket it is a member. The months of offer_intervals_by_type(), read from the same buckets (flexibility.offer_device_buckets()). A figure of the pool, never a household, read by whoever reads the offers of the participant (data.read or flexibility.read). Nothing is stored. Refuses participant_not_found (also for a participant the person cannot read), period_invalid, step_unsupported (a step that does not divide the window of one of the offers), time_zone_required.';

grant execute on function flexibility.offers_monthly_intervals(uuid, timestamptz, timestamptz, interval) to authenticated, service_role;

update modules
   set version = '0.34.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, with the notice it needs, never asked more at once than it can give, and the power they can give together, now, as a whole and device type by device type, and quarter hour by quarter hour over the window, with the quarter hours each device type was a member and available, offer by offer and month by month over the offers of a participant, with what giving it costs the households at the price the indicators read, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device, over all the offers of a participant and participant by participant.'
 where code = 'flexibility';
