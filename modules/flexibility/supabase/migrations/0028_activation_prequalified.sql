-- Nexgen OS — module `flexibility` 0.28.0: an order under an offer is never
-- more than the capacity prequalified when it runs (decision 0058).
--
-- An offer on a product whose market prequalifies the pool is held to the
-- capacity granted when it is submitted or accepted (0.24.0). The system
-- operator may lower that capacity, or withdraw it, after the offer was
-- accepted: it closes the prequalification and opens a lower one, or opens
-- none. The offer stayed as it was, and so did what could be asked under
-- it: an order could ask the pool, at a quarter hour the operator no longer
-- prequalified it for, the whole volume accepted earlier.
--
-- Now every activation under an offer on such a product is checked, with
-- the activations under the offer whose command still holds at the same
-- instant (`flexibility.offer_asked_kw()`), against the capacity that holds
-- over its own period (`flexibility.prequalified_kw()`): more, or none, is
-- refused `offer_not_prequalified`, with the power asked, the power already
-- asked and the capacity. An order on the offer (`activate_offer()`) is all
-- or none, as each of its shares is checked. The offer itself is left as
-- it is: what the operator granted is the operator's to say, and an
-- activation already kept is not checked again.
--
-- One trigger, `activations_prequalified`, beside `activations_offer` and
-- `activations_power`; it runs after them, under the lock of the offer the
-- first one takes. Nothing is stored and nothing is copied: the capacity
-- stays written once, on each prequalification, the volume once, on the
-- offer (decision 0065). No table, no column.

set search_path = nexgen, extensions;

create or replace function flexibility.activations_prequalified()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  o          flexibility.offers%rowtype;
  v_granted  numeric;
  v_asked    numeric;
begin
  if new.offer_id is null then
    return new;
  end if;
  select o2.* into o
    from flexibility.offers o2
    join flexibility.products f on f.code = o2.product_code
   where o2.id = new.offer_id
     and f.prequalification_required;
  if not found then
    return new;
  end if;
  v_granted := flexibility.prequalified_kw(o.participant_id, o.product_code, o.direction, new.start_at, new.end_at);
  v_asked := flexibility.offer_asked_kw(o.id, new.start_at, new.end_at, new.id);
  if v_granted is null or v_asked + new.requested_kw > v_granted then
    raise exception 'offer_not_prequalified: % kW asked of offer % from % to %, % kW already asked, the participant is prequalified for % kW',
      new.requested_kw, o.id, new.start_at, new.end_at, v_asked, coalesce(v_granted, 0)
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

comment on function flexibility.activations_prequalified() is
  'BEFORE INSERT / UPDATE on activations: an activation under an offer on a product that asks a prequalification is refused offer_not_prequalified when it would ask, with the activations under the offer that still hold at the same instant (flexibility.offer_asked_kw()), more than the capacity the participant that offers is prequalified for over its period (flexibility.prequalified_kw()), or when none holds — a prequalification lowered or withdrawn after the offer was accepted holds what is asked from then on.';

create trigger activations_prequalified before insert or update of offer_id, start_at, end_at, requested_kw
  on flexibility.activations for each row execute function flexibility.activations_prequalified();

update modules
   set version = '0.28.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, nor asked more than the capacity prequalified when the order runs, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and interval by interval, asked against delivered, and the share of each participant in it, and what they gave month by month, device by device and over all the offers of a participant.'
 where code = 'flexibility';
