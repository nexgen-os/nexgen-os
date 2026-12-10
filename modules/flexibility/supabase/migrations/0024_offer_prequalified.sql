-- Nexgen OS — module `flexibility` 0.24.0: an offer on a product that asks a
-- prequalification never offers more than the capacity prequalified
-- (decision 0058).
--
-- Of the four layers of limits on what a pool gives — what each device
-- declares, what its household allows (0.22.0), what the offer allows of
-- each device, what the market may ask — the last was the volume of the
-- offer (0.21.0), checked against the orders but against nothing above it.
-- A market that buys a reserve first prequalifies the pool: the system
-- operator tests what it delivers and grants a capacity, for a product and
-- a direction, from a date and often until one. An offer could carry any
-- volume, whatever was granted.
--
-- Now:
--
--   * a product says whether its market asks a prequalification
--     (`flexibility.products.prequalification_required`, false unless its
--     pack says so: a country decides it, written once on the product);
--   * `flexibility.prequalifications` keeps what the system operator
--     granted the participant that offers — a household, or a group for the
--     households it holds — for a product and a direction: the capacity
--     (kW), the period it holds, the reference the operator gave it. A
--     capacity changed is a new row, the earlier one closed: the history is
--     kept;
--   * `flexibility.prequalified_kw(participant, product, direction, start,
--     end)` gives the capacity granted over a whole period, null when no
--     prequalification covers it;
--   * an offer submitted or accepted on such a product whose volume is more
--     than that capacity over its window, or which has none, is refused
--     `offer_not_prequalified`, with the volume and the capacity. A draft is
--     not checked: it is prepared before the test.
--
-- The volume stays written once, on the offer; the capacity once, on the
-- prequalification; neither is copied into the other (decision 0065).

set search_path = nexgen, extensions;

alter table flexibility.products
  add column prequalification_required boolean not null default false;

comment on column flexibility.products.prequalification_required is
  'Whether the market of the product asks the pool to be prequalified before it offers: an offer submitted or accepted is then held to the capacity granted (flexibility.prequalifications). Written by the pack of the country, false unless it says so.';

create table flexibility.prequalifications (
  id               uuid primary key default gen_random_uuid(),
  -- Copied from the participant by trigger, for row level security.
  organisation_id  uuid not null references organisations(id) on delete cascade,
  participant_id   uuid not null references participants(id) on delete cascade,
  product_code     text not null references flexibility.products(code),
  direction        text not null,
  capacity_kw      numeric(12, 3) not null,
  valid_from       timestamptz not null,
  valid_to         timestamptz,
  reference        text not null,
  created_at       timestamptz not null default now(),
  constraint prequalifications_direction check (direction in ('up', 'down')),
  constraint prequalifications_capacity check (capacity_kw > 0),
  constraint prequalifications_period check (valid_to is null or valid_to > valid_from),
  constraint prequalifications_reference check (length(trim(reference)) > 0)
);

comment on table flexibility.prequalifications is
  'What a system operator granted the participant that offers — a household, or a group for the households it holds — for a product and a direction: the capacity it may offer (kW), from when and until when, and the reference the operator gave it. A capacity changed is a new row, the earlier one closed. Read by flexibility.prequalified_kw().';

create index prequalifications_participant_idx on flexibility.prequalifications (participant_id, product_code, direction);

create or replace function flexibility.prequalifications_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  new.organisation_id := (select organisation_id from participants where id = new.participant_id);
  return new;
end;
$$;

comment on function flexibility.prequalifications_check() is
  'BEFORE INSERT / UPDATE on prequalifications: copies the organisation of the participant.';

create trigger prequalifications_check before insert or update of participant_id on flexibility.prequalifications
  for each row execute function flexibility.prequalifications_check();
call secure_table('flexibility.prequalifications', null, 'participant_id');

create or replace function flexibility.prequalified_kw(
  p_participant_id  uuid,
  p_product_code    text,
  p_direction       text,
  p_start_at        timestamptz,
  p_end_at          timestamptz
)
returns numeric
language sql
stable
set search_path = nexgen, extensions, pg_temp
as $$
  select max(q.capacity_kw)
    from flexibility.prequalifications q
   where q.participant_id = p_participant_id
     and q.product_code = p_product_code
     and q.direction = p_direction
     and q.valid_from <= p_start_at
     and (q.valid_to is null or q.valid_to >= p_end_at);
$$;

comment on function flexibility.prequalified_kw(uuid, text, text, timestamptz, timestamptz) is
  'The capacity a participant is prequalified for, for a product and a direction, from a start to an end, kW: the largest of its prequalifications that hold over the whole period; null when none does (two that follow each other are not joined). Read each time from the prequalifications the person reads, stored nowhere.';

grant execute on function flexibility.prequalified_kw(uuid, text, text, timestamptz, timestamptz) to authenticated, service_role;

create or replace function flexibility.offers_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
declare
  p          flexibility.products%rowtype;
  v_country  char(2);
  v_granted  numeric;
begin
  new.organisation_id := (select organisation_id from participants where id = new.participant_id);
  select * into p from flexibility.products where code = new.product_code;
  if not found then
    -- The foreign key refuses an unknown product.
    return new;
  end if;
  v_country := flexibility.offer_country(new.participant_id);
  if p.country is distinct from v_country then
    raise exception 'offer_product_country: % is a product of %, the participant is in %',
      new.product_code, p.country, v_country using errcode = 'check_violation';
  end if;
  if p.direction is not null and p.direction <> new.direction then
    raise exception 'offer_direction_invalid: % buys %, the offer is %', new.product_code, p.direction, new.direction using errcode = 'check_violation';
  end if;
  if p.min_volume_kw is not null and new.volume_kw < p.min_volume_kw then
    raise exception 'offer_volume_invalid: % kW offered, % asks % kW at least', new.volume_kw, new.product_code, p.min_volume_kw using errcode = 'check_violation';
  end if;
  -- The capacity the market granted, once the offer leaves the draft.
  if p.prequalification_required and new.status in ('submitted', 'accepted') then
    v_granted := flexibility.prequalified_kw(new.participant_id, new.product_code, new.direction, new.window_start, new.window_end);
    if v_granted is null or new.volume_kw > v_granted then
      raise exception 'offer_not_prequalified: % kW offered % on % from % to %, the participant is prequalified for % kW',
        new.volume_kw, new.direction, new.product_code, new.window_start, new.window_end, coalesce(v_granted, 0)
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

comment on function flexibility.offers_check() is
  'BEFORE INSERT / UPDATE on offers: copies the organisation of the participant, and refuses offer_product_country (a product of another country than the participant''s, or for a group its project''s: flexibility.offer_country()), offer_direction_invalid (a direction the product does not buy), offer_volume_invalid (less than the minimum volume of the product), offer_not_prequalified (an offer submitted or accepted on a product that asks a prequalification, with more volume over its window than the capacity the participant was granted, flexibility.prequalified_kw(), or none).';

-- The check runs as well when an offer is submitted or accepted, or moves its window.
drop trigger offers_check on flexibility.offers;

create trigger offers_check before insert or update of participant_id, product_code, direction, volume_kw, status, window_start, window_end
  on flexibility.offers for each row execute function flexibility.offers_check();

update modules
   set version = '0.24.0',
       description = 'What a device can be asked upwards and downwards from its operating point, with the same id, the power a generator can give up interval by interval, read from its production series, the offers that pool the devices of a participant, or of the participants a group holds, each up to the power the offer may ask of it and the power its household allows, never asked more at once than it can give, and the power they can give together, now and quarter hour by quarter hour over the window, for a product of its pack, never asked more at once than the volume offered, never offering more than the capacity the market prequalified when its product asks it, read by the party an offer is made to with flexibility.read and never a household, which asks its orders with flexibility.order and reads where they stand, the activations asked of them while they take part and are held by the group that offers, one by one or as one order on the offer split over its devices, each carried out as a command, the commands still waiting dismissed when a household leaves or moves to another group, what each delivered against a named baseline and was paid, what an offer delivered over its activations and the share of each participant in it, and what they gave month by month.'
 where code = 'flexibility';
