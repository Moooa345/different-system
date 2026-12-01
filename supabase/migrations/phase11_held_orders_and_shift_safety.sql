-- Persistent held POS invoices shared by all active staff.
create table if not exists public.held_orders (
  id uuid primary key default gen_random_uuid(),
  items jsonb not null check (jsonb_typeof(items) = 'array'),
  customer_name text,
  note text,
  subtotal numeric(12,2) not null check (subtotal >= 0),
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_by_name text not null,
  shift_id uuid references public.shifts(id) on delete set null,
  created_at timestamptz not null default now(),
  customer_phone text,
  payment_method text not null default 'cash' check (payment_method in ('cash', 'instapay')),
  discount_mode text check (discount_mode is null or discount_mode in ('amount', 'final')),
  discount_input text
);

create index if not exists held_orders_created_at_idx on public.held_orders (created_at desc);
create index if not exists held_orders_created_by_idx on public.held_orders (created_by);
alter table public.held_orders enable row level security;
drop policy if exists "Active staff read held orders" on public.held_orders;
create policy "Active staff read held orders" on public.held_orders
  for select to authenticated using (public.is_staff());
drop policy if exists "Active staff create held orders" on public.held_orders;
create policy "Active staff create held orders" on public.held_orders
  for insert to authenticated with check (public.is_staff() and created_by = auth.uid());
drop policy if exists "Active staff delete held orders" on public.held_orders;
create policy "Active staff delete held orders" on public.held_orders
  for delete to authenticated using (public.is_staff());
grant select, insert, delete on public.held_orders to authenticated;
revoke all on public.held_orders from anon, public;
revoke update on public.held_orders from authenticated;
do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'held_orders') then
    alter publication supabase_realtime add table public.held_orders;
  end if;
end $$;

-- Allow active staff to see the identity and time of the single register-blocking shift.
create or replace function public.get_open_shift_status()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_result jsonb;
begin
  if not public.is_staff() then raise exception 'Staff access required'; end if;
  select jsonb_build_object(
    'shift_id', s.id,
    'cashier_id', s.cashier_id,
    'cashier_name', coalesce(nullif(s.cashier_name, ''), s.cashier_id::text),
    'opened_at', s.opened_at
  ) into v_result
  from public.shifts s
  where s.status = 'open'
  order by s.opened_at desc
  limit 1;
  return v_result;
end $$;
revoke all on function public.get_open_shift_status() from public, anon;
grant execute on function public.get_open_shift_status() to authenticated;

-- Owner recovery for forgotten/orphaned open shifts. Cash count is optional;
-- when omitted, the final cash variance remains null instead of being fabricated.
create or replace function public.force_close_cashier_shift(
  p_shift_id uuid,
  p_actual_closing_cash numeric default null,
  p_notes text default null
)
returns public.shifts language plpgsql security definer set search_path = '' as $$
declare
  v_shift public.shifts%rowtype;
  v_expected numeric(12,2);
  v_closed_at timestamptz := now();
  v_diff integer;
  v_grace integer := 0;
begin
  if not public.is_owner() then raise exception 'Owner access required'; end if;
  if p_actual_closing_cash is not null and p_actual_closing_cash < 0 then
    raise exception 'Closing cash must be non-negative';
  end if;

  perform pg_advisory_xact_lock(hashtext('different-store-register-shift'));
  select * into v_shift from public.shifts where id = p_shift_id for update;
  if not found or v_shift.status <> 'open' then raise exception 'Open shift not found'; end if;

  select coalesce(st.grace_minutes, 0) into v_grace
  from public.shift_templates st where st.id = v_shift.template_id;
  v_grace := coalesce(v_grace, 0);

  select v_shift.opening_cash_egp
    + coalesce((select sum(o.total_egp) from public.orders o
      where o.shift_id = p_shift_id and o.payment_method = 'cash'
        and o.status not in ('cancelled', 'returned')), 0)
    - coalesce((select sum(r.refund_amount) from public.product_returns r
      where r.shift_id = p_shift_id and r.refund_method = 'cash'), 0)
    into v_expected;

  if v_shift.scheduled_end_at is not null then
    v_diff := trunc(extract(epoch from (v_closed_at - v_shift.scheduled_end_at)) / 60)::integer;
  end if;

  update public.shifts set
    status = 'closed',
    closed_at = v_closed_at,
    expected_cash_egp = v_expected,
    actual_closing_cash_egp = p_actual_closing_cash,
    cash_variance_egp = case when p_actual_closing_cash is null then null else p_actual_closing_cash - v_expected end,
    checkout_diff_minutes = v_diff,
    checkout_status = case when v_diff is null then null when v_diff > v_grace then 'overtime' when v_diff < -v_grace then 'early_leave' else 'on_time' end,
    notes = coalesce(nullif(trim(p_notes), ''), 'Force closed by owner')
  where id = p_shift_id returning * into v_shift;
  return v_shift;
end $$;
revoke all on function public.force_close_cashier_shift(uuid, numeric, text) from public, anon;
grant execute on function public.force_close_cashier_shift(uuid, numeric, text) to authenticated;

-- Keep the open-shift block in force even if a client bypasses its warning.
create or replace function public.set_staff_account_active(p_user_id uuid, p_is_active boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare v_target public.staff_accounts%rowtype;
begin
  if not public.is_owner() then raise exception 'Owner access required'; end if;
  if p_user_id is null or p_is_active is null then raise exception 'Staff account and active state are required'; end if;
  perform pg_advisory_xact_lock(hashtext('different-store-staff-owner-guard'));
  select * into v_target from public.staff_accounts s where s.user_id = p_user_id for update;
  if not found then raise exception 'Staff account not found'; end if;
  if v_target.user_id = auth.uid() and v_target.is_active and not p_is_active then raise exception 'Cannot deactivate own staff account'; end if;
  if v_target.role = 'owner' and v_target.is_active and not p_is_active
     and (select count(*) from public.staff_accounts s where s.role = 'owner' and s.is_active) <= 1 then
    raise exception 'Cannot deactivate the last active owner';
  end if;
  if v_target.role = 'cashier' and v_target.is_active and not p_is_active
     and exists (select 1 from public.shifts s where s.cashier_id = p_user_id and s.status = 'open') then
    raise exception 'Cannot deactivate cashier with an open shift';
  end if;
  update public.staff_accounts set is_active = p_is_active, updated_at = now() where user_id = p_user_id;
end $$;
revoke all on function public.set_staff_account_active(uuid, boolean) from public, anon;
grant execute on function public.set_staff_account_active(uuid, boolean) to authenticated;

create or replace function public.delete_staff_account_safe(p_user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_target public.staff_accounts%rowtype;
begin
  if not public.is_owner() then raise exception 'Owner access required'; end if;
  if p_user_id is null then raise exception 'Staff account is required'; end if;
  perform pg_advisory_xact_lock(hashtext('different-store-staff-owner-guard'));
  select * into v_target from public.staff_accounts s where s.user_id = p_user_id for update;
  if not found then raise exception 'Staff account not found'; end if;
  if v_target.user_id = auth.uid() then raise exception 'Cannot delete own staff account'; end if;
  if v_target.role = 'owner' and v_target.is_active
     and (select count(*) from public.staff_accounts s where s.role = 'owner' and s.is_active) <= 1 then
    raise exception 'Cannot delete the last active owner';
  end if;
  if v_target.role = 'cashier' and exists (
    select 1 from public.shifts s where s.cashier_id = p_user_id and s.status = 'open'
  ) then raise exception 'Cannot delete cashier with an open shift'; end if;
  if exists (select 1 from public.shifts s where s.cashier_id = p_user_id)
     or exists (select 1 from public.orders o where o.cashier_id = p_user_id or o.created_by = p_user_id) then
    raise exception 'Cannot delete staff account with sales or shift history';
  end if;
  delete from public.staff_accounts where user_id = p_user_id;
end $$;
revoke all on function public.delete_staff_account_safe(uuid) from public, anon;
grant execute on function public.delete_staff_account_safe(uuid) to authenticated;
