-- MT Truck & Trailer Repair — locked approval records
-- Paste this whole thing into Supabase → SQL Editor → New query → Run. Run it once.
-- After this, approval records can be ADDED and READ, but never changed or deleted
-- (not from the app, not from the anon key, and not from the dashboard).

create table if not exists public.approval_records (
  id            bigserial primary key,
  created_at    timestamptz not null default now(),
  kind          text,          -- 'signed' (approval link), 'inspection', 'manual' (shop recorded)
  request_id    bigint,
  wo_id         integer,
  wo_ticket     text,
  customer      text,
  vehicle       text,
  signer_name   text,
  signature     text,          -- signature picture (data URL)
  items         jsonb,         -- [{job, detail, price, decision}]
  total         numeric,
  user_agent    text,
  lang          text,
  note          text,
  record_hash   text
);

create index if not exists approval_records_wo_idx on public.approval_records (wo_id);

-- On insert: server sets the time (can't be faked from a phone) and a fingerprint of the record.
create or replace function public.approval_records_stamp() returns trigger
language plpgsql as $$
begin
  new.created_at := now();
  new.record_hash := encode(sha256(convert_to(
      coalesce(new.kind,'') || '|' || coalesce(new.request_id::text,'') || '|' ||
      coalesce(new.wo_ticket,'') || '|' || coalesce(new.customer,'') || '|' ||
      coalesce(new.vehicle,'') || '|' || coalesce(new.signer_name,'') || '|' ||
      coalesce(new.items::text,'') || '|' || coalesce(new.total::text,'') || '|' ||
      coalesce(new.signature,'') || '|' || new.created_at::text, 'UTF8')), 'hex');
  return new;
end $$;

drop trigger if exists approval_records_stamp_trg on public.approval_records;
create trigger approval_records_stamp_trg before insert on public.approval_records
  for each row execute function public.approval_records_stamp();

-- Block every change and delete, for everyone.
create or replace function public.approval_records_block() returns trigger
language plpgsql as $$
begin
  raise exception 'Approval records are locked and cannot be changed or deleted';
end $$;

drop trigger if exists approval_records_no_change on public.approval_records;
create trigger approval_records_no_change before update or delete on public.approval_records
  for each row execute function public.approval_records_block();

drop trigger if exists approval_records_no_truncate on public.approval_records;
create trigger approval_records_no_truncate before truncate on public.approval_records
  for each statement execute function public.approval_records_block();

-- Permissions: the app may only add and read.
alter table public.approval_records enable row level security;
drop policy if exists "approval add" on public.approval_records;
drop policy if exists "approval read" on public.approval_records;
create policy "approval add"  on public.approval_records for insert to anon, authenticated with check (true);
create policy "approval read" on public.approval_records for select to anon, authenticated using (true);
revoke update, delete, truncate on public.approval_records from anon, authenticated;
grant select, insert on public.approval_records to anon, authenticated;
grant usage, select on sequence public.approval_records_id_seq to anon, authenticated;
