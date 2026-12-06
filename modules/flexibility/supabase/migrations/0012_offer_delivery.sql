-- Nexgen OS — module `flexibility` 0.12.0: what an offer delivered, the sum
-- over the activations asked under it (decision 0058).
--
-- The party an offer is made to settles with whoever offers one figure of a
-- pool, never a household: how many activations it asked under the offer,
-- of how many devices, how many are settled, the energy asked and adjusted,
-- the realisation rate and the remuneration. Every figure is already written
-- once — the activation, its settlement of a named baseline, the price of
-- the offer, the currency of the country of its product — so this is a read,
-- a total computed each time it is asked for (decision 0065): nothing new is
-- stored, and a settlement computed again is read as it is now.

set search_path = nexgen, extensions;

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
security invoker
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if not exists (select 1 from flexibility.offers o where o.id = p_offer_id) then
    raise exception 'offer_not_found: %', p_offer_id using errcode = 'no_data_found';
  end if;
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

comment on function flexibility.offer_delivery(uuid, text) is
  'What an offer delivered, read each time from the activations asked under it and their settlements of one baseline method (meter_before_meter_after by default): its direction, the currency of the country of its product, the activations asked and the devices they were asked of, the activations settled, the energy asked and adjusted of the settled ones (kWh), the realisation rate (energy adjusted over energy asked) and against the ramp each device declares, and the remuneration at the price of the offer. One figure of a pool, never a household. Nothing is stored. Refuses offer_not_found (also for an offer the person cannot read), baseline_method_unknown.';

grant execute on function flexibility.offer_delivery(uuid, text) to authenticated, service_role;

update modules
   set version = '0.12.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it, and the power they can give together, for a product of its pack in a window, the activations asked of them while they take part, each carried out as a command, what each delivered against a named baseline and was paid, what an offer delivered over its activations, and what they gave month by month.'
 where code = 'flexibility';
