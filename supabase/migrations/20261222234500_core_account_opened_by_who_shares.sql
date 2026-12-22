-- Nexgen OS — core: the account of a participant is opened by whoever shares.
--
-- `participants.user_id` is the account of a participant: that person reads
-- it and everything under it. shares.manage opens one (docs/access.md), and
-- invite_participant() asks for it. The column is also one of the table,
-- which data.write writes: a key that imports data held it too. Opening,
-- changing or closing an account now asks for shares.manage on the
-- organisation, however the row is written: account_sharing_required.
--
-- Taking an invitation (invitation_take()) runs as its definer, outside row
-- level security, and is unchanged; so is what the service role writes.

set search_path = nexgen, extensions;

create or replace function participants_account_check()
returns trigger
language plpgsql
set search_path = nexgen, extensions, pg_temp
as $$
begin
  if row_security_active('nexgen.participants') and not has_capability('organisation', new.organisation_id, 'shares.manage') then
    raise exception 'account_sharing_required: the account of a participant is opened, changed or closed by whoever holds shares.manage on its organisation'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

comment on function participants_account_check() is
  'BEFORE INSERT / UPDATE on participants, when the account (user_id) is written: whoever writes it under row level security holds shares.manage on the organisation (account_sharing_required).';

create trigger participants_account_insert before insert on participants
  for each row when (new.user_id is not null) execute function participants_account_check();
create trigger participants_account_update before update of user_id on participants
  for each row when (new.user_id is distinct from old.user_id) execute function participants_account_check();
