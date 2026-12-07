-- Nexgen OS — module `flexibility` 0.16.0: the party an offer is made to
-- reads the offer, never a household (decision 0058).
--
-- The balance responsible party, or the trading desk, an offer is made to
-- plans and settles on the pool: its capacity, its forecast quarter hour by
-- quarter hour, what it delivered. Until now these figures were read under
-- row level security as whoever reads the devices of the pool, so the party
-- they are for had to be a member of the organisation that offers and read
-- every household with them.
--
-- A capability of the module says the narrower thing: `flexibility.read`,
-- read the offers of a participant and the figures of their pool. A key
-- issued with it alone (`create_api_key(organisation, name,
-- '{flexibility.read}')`, delegated to the group that offers when it should
-- reach that pool only) is the access of the party an offer is made to:
--
--   * it reads the rows of `flexibility.offers`, and nothing else of the
--     organisation: no participant, no device, no series, no activation;
--   * `offer_capacity()`, `offer_forecast()` and `offer_delivery()` answer
--     it: they read the devices and the activations of the pool as their
--     owner, once `flexibility.offer_read()` has found the offer readable,
--     with `data.read` as before or with `flexibility.read`;
--   * `offer_shares()`, the figures of each household, stays a read under
--     row level security: it gives that key nothing;
--   * its capabilities all end in `.read`, so the key runs read only.
--
-- No table, no column: one capability, one policy, one check written once
-- and read by the three functions. The bodies are those of 0011, 0012 and
-- 0015, their check of the offer replaced by `offer_read()`.

set search_path = nexgen, extensions;

insert into capabilities (code, area, description) values
  ('flexibility.read', 'flexibility', 'Read the offers of a participant and the figures of their pool — capacity, forecast, delivery — never a household: the access of the party an offer is made to.');

-- The presets that issue keys or work for whoever offers; a viewer and the
-- account of a participant already read the offers with data.read.
insert into role_capabilities (role, capability) values
  ('owner', 'flexibility.read'),
  ('editor', 'flexibility.read');

create policy flexibility_offers_flexibility_read on flexibility.offers
  for select to authenticated
  using (row_has_capability(organisation_id, null, participant_id, 'flexibility.read'));

-- The one check of the three reads: the offer, when the person reads it — the
-- shape of series_for_read() in the core.
create or replace function flexibility.offer_read(p_offer_id uuid)
returns flexibility.offers
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o flexibility.offers%rowtype;
begin
  select * into o from flexibility.offers where id = p_offer_id;
  if not found
     or not (caller_bypasses_rls()
             or row_has_capability(o.organisation_id, null, o.participant_id, 'data.read')
             or row_has_capability(o.organisation_id, null, o.participant_id, 'flexibility.read')) then
    raise exception 'offer_not_found: %', p_offer_id using errcode = 'no_data_found';
  end if;
  return o;
end;
$$;

comment on function flexibility.offer_read(uuid) is
  'The offer, when the signed-in person reads it: with data.read on its participant, as whoever reads the devices of its pool, or with flexibility.read, as the party it is made to; a role that bypasses row level security reads it. The check offer_capacity(), offer_forecast() and offer_delivery() read before they read the pool as their owner. Refuses offer_not_found (also for an offer the person cannot read).';

grant execute on function flexibility.offer_read(uuid) to authenticated, service_role;

create or replace function flexibility.offer_capacity(p_offer_id uuid)
returns table (offer_id uuid, direction text, devices integer, capacity_kw numeric, volume_kw numeric)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  perform flexibility.offer_read(p_offer_id);
  return query
  select o.id, o.direction, count(od.device_id)::integer,
         case when bool_and(coalesce(od.max_kw, case o.direction when 'up' then d.power_up_kw else d.power_down_kw end) is not null)
              then coalesce(sum(least(od.max_kw, case o.direction when 'up' then d.power_up_kw else d.power_down_kw end)), 0)
         end,
         o.volume_kw
    from flexibility.offers o
    left join flexibility.offer_devices od on od.offer_id = o.id
    left join flexibility.devices d on d.id = od.device_id
   where o.id = p_offer_id
   group by o.id, o.direction, o.volume_kw;
end;
$$;

create or replace function flexibility.offer_delivery(
  p_offer_id  uuid,
  p_method    text default 'meter_before_meter_after'
)
returns table (
  offer_id             uuid,
  direction            text,
  currency             text,
  activations          integer,
  devices              integer,
  settled              integer,
  requested_kwh        double precision,
  adjusted_kwh         double precision,
  realisation          double precision,
  realisation_at_ramp  double precision,
  remuneration         double precision
)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
begin
  perform flexibility.offer_read(p_offer_id);
  if p_method is null or p_method not in ('meter_before_meter_after') then
    raise exception 'baseline_method_unknown: %', p_method using errcode = 'invalid_parameter_value';
  end if;

  return query
  select o.id,
         o.direction,
         -- The currency of the country of the product, written once there.
         c.currency::text,
         count(a.id)::integer,
         count(distinct a.device_id)::integer,
         count(s.id)::integer,
         sum((s.results->>'requested_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'requested_kwh')::double precision), 0),
         sum((s.results->>'adjusted_kwh')::double precision) / nullif(sum((s.results->>'ramped_kwh')::double precision), 0),
         sum((s.results->>'remuneration')::double precision)
    from flexibility.offers o
    left join flexibility.products f on f.code = o.product_code
    left join countries c on c.code = f.country
    left join flexibility.activations a on a.offer_id = o.id
    left join flexibility.settlements s on s.activation_id = a.id and s.method = p_method
   where o.id = p_offer_id
   group by o.id, o.direction, c.currency;
end;
$$;

create or replace function flexibility.offer_forecast(
  p_offer_id  uuid,
  p_step      interval default '15 minutes'
)
returns table (bucket timestamptz, devices integer, capacity_kw numeric, asked_kw numeric,
               available_kw numeric, available_kwh numeric, cumulative_kwh numeric)
language plpgsql
stable
security definer
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o  flexibility.offers%rowtype;
begin
  o := flexibility.offer_read(p_offer_id);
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

grant execute on function flexibility.offer_capacity(uuid) to authenticated, service_role;
grant execute on function flexibility.offer_delivery(uuid, text) to authenticated, service_role;
grant execute on function flexibility.offer_forecast(uuid, interval) to authenticated, service_role;

update modules
   set version = '0.16.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, read by the party an offer is made to with flexibility.read and never a household, the activations asked of them while they take part, one by one or as one order on the offer split over its devices, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
