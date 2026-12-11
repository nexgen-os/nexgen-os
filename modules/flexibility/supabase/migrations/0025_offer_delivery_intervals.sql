-- Nexgen OS — module `flexibility` 0.25.0: what an offer delivered, interval
-- by interval, the power asked against the power delivered (decision 0058).
--
-- `offer_delivery()` gives the party an offer is made to one figure of the
-- pool over all its activations. A balance responsible party reconciles its
-- position period by period, so it also needs the report of delivery on the
-- grid it settles on: in each interval, the power asked of the pool and the
-- power the pool delivered against its baseline, and the gap between them.
--
-- Every figure is already written once, interval by interval, in the
-- settlement of each activation (`results.intervals`, at the step it was
-- settled with, `inputs.step`): this is a read, a sum computed each time it
-- is asked for (decision 0065). Nothing new is stored, and a settlement
-- computed again is read as it is now. Checked once by `offer_read()`,
-- then read as its owner, as `offer_delivery()` is: no device, no
-- participant, no activation id.

set search_path = nexgen, extensions;

create or replace function flexibility.offer_delivery_intervals(
  p_offer_id  uuid,
  p_method    text default 'meter_before_meter_after'
)
returns table (
  offer_id        uuid,
  direction       text,
  interval_start  timestamptz,
  interval_end    timestamptz,
  activations     integer,
  devices         integer,
  requested_kw    double precision,
  delivered_kw    double precision,
  ramped_kw       double precision,
  deviation_kw    double precision,
  realisation     double precision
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
         i.at,
         i.at + (s.inputs->>'step')::interval,
         count(distinct a.id)::integer,
         count(distinct a.device_id)::integer,
         sum(a.requested_kw)::double precision,
         sum((i.v->>'delivered_kw')::double precision),
         sum((i.v->>'ramped_kw')::double precision),
         sum((i.v->>'delivered_kw')::double precision) - sum(a.requested_kw)::double precision,
         sum((i.v->>'delivered_kw')::double precision) / nullif(sum(a.requested_kw)::double precision, 0)
    from flexibility.offers o
    join flexibility.activations a on a.offer_id = o.id
    join flexibility.settlements s on s.activation_id = a.id and s.method = p_method
    cross join lateral (
      select (e->>'at')::timestamptz at, e v
        from jsonb_array_elements(s.results->'intervals') e
    ) i
   where o.id = p_offer_id
   group by o.id, o.direction, i.at, (s.inputs->>'step')::interval
   order by i.at, 4;
end;
$$;

comment on function flexibility.offer_delivery_intervals(uuid, text) is
  'What an offer delivered, interval by interval, read each time from the settlements of one baseline method (meter_before_meter_after by default) of the activations asked under it: for each interval they were settled on (its start and end, UTC, at the step of the settlement), the activations settled and their devices, the power asked of them (kW, in the direction of the offer), the power delivered against the baseline and the power reachable at the ramp each device declares (kW), the deviation (delivered less asked, kW) and the realisation (delivered over asked). An activation not yet settled gives no interval. One figure of a pool, never a household, read by whoever reads the offer (offer_read(): data.read or flexibility.read). Nothing is stored. Refuses offer_not_found (also for an offer the person cannot read), baseline_method_unknown.';

grant execute on function flexibility.offer_delivery_intervals(uuid, text) to authenticated, service_role;

update modules
   set version = '0.25.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
