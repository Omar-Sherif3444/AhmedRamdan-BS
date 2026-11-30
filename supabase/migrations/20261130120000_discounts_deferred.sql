-- Discounts, an editable final total, and deferred payment (credit) with later collections.
--
-- Money model after this migration:
--   visits.list_amount      what the chosen services cost in the catalogue (system total)
--   visits.discount_pct     0, 15 or 25 — only when the operator picked one
--   visits.discount_amount  list_amount * pct, rounded to piastres
--   visits.amount           the final agreed amount (discounted, or typed by the operator)
--   visits.method           cash | wallet: received at the visit
--                           deferred: owed; NOT money received
--   collections             money later received against a deferred visit, dated when it was received
--
-- Income (money actually received) = cash/wallet visits on their visit day
--                                  + collections on their collection day.
-- Deferred visits never count as income until collected, and each collection counts exactly once.

-- 1. Visit money columns. Existing visits had no discount, so their system total is their amount.
alter table visits add column if not exists list_amount numeric(10, 2);
alter table visits add column if not exists discount_pct smallint not null default 0;
alter table visits add column if not exists discount_amount numeric(10, 2) not null default 0;
update visits set list_amount = amount where list_amount is null;
alter table visits drop constraint if exists visits_discount_pct_check;
alter table visits add constraint visits_discount_pct_check check (discount_pct in (0, 15, 25));
alter table visits drop constraint if exists visits_discount_amount_check;
alter table visits add constraint visits_discount_amount_check check (discount_amount >= 0);

-- 2. Collections against deferred visits. Append-only: a collection is never edited or deleted.
create table if not exists collections (
  id uuid primary key default gen_random_uuid(),
  -- restrict: a visit with collected money can never be deleted out from under its history.
  visit_id uuid not null references visits (id) on delete restrict,
  amount numeric(10, 2) not null check (amount > 0),
  method pay_method not null check (method in ('cash', 'wallet')),
  paid_at timestamptz not null default now(),
  recorded_by uuid references staff (id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists collections_visit_idx on collections (visit_id);
create index if not exists collections_paid_at_idx on collections (paid_at desc);

alter table collections enable row level security;
-- Owner only. The shop account sees daily sums through daily_totals(), never this table.
drop policy if exists "owner reads collections" on collections;
create policy "owner reads collections" on collections for select to authenticated using (is_owner());
alter publication supabase_realtime add table collections;

-- 3. New visits may be paid in cash, by wallet, or deferred.
create or replace function check_new_method(p_method pay_method) returns void language plpgsql immutable as $$
begin
  if p_method is null or p_method not in ('cash', 'wallet', 'deferred') then raise exception 'invalid_method'; end if;
end $$;

-- 4. register_visit: optional discount and an optional operator-typed final amount.
--    The system total always comes from the catalogue; the discount is applied once, to that total;
--    a typed amount replaces the discounted total (it is the agreed figure, never discounted again).
drop function if exists register_visit(text, text, text, uuid, uuid[], numeric, pay_method, boolean);
create function register_visit(
  p_seat text, p_name text, p_phone text, p_employee uuid, p_services uuid[],
  p_amount numeric, p_method pay_method, p_expect_next boolean, p_discount smallint default 0
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_seat seats;
  v_phone text := norm_phone(p_phone);
  v_customer uuid;
  v_visit uuid;
  v_name text := trim(coalesce(p_name, ''));
  v_list numeric;
  v_pct smallint := coalesce(p_discount, 0);
  v_disc numeric;
  v_amount numeric;
  v_first uuid;
  v_n int;
begin
  if not is_staff() then raise exception 'forbidden' using errcode = '42501'; end if;
  perform check_new_method(p_method);
  if v_pct not in (0, 15, 25) then raise exception 'invalid_input'; end if;
  if not exists (select 1 from staff where id = p_employee and active) then raise exception 'invalid_employee'; end if;

  if p_services is null or cardinality(p_services) = 0 then raise exception 'invalid_input'; end if;
  select sum(price) into v_list from services where id = any (p_services) and active;
  if v_list is null then raise exception 'invalid_input'; end if;
  select id into v_first from services where id = p_services[1] and active;
  if v_first is null then raise exception 'invalid_input'; end if;

  v_disc := round(v_list * v_pct / 100.0, 2);
  -- The agreed amount: typed by the operator, otherwise the discounted system total.
  v_amount := coalesce(nullif(p_amount, 0), v_list - v_disc);
  if v_amount <= 0 then raise exception 'invalid_input'; end if;

  if v_name = '' then
    select count(*) + 1 into v_n from visits
    where started_at >= date_trunc('day', now() at time zone 'Africa/Cairo');
    v_name := 'عميل ' || v_n;
  end if;

  select * into v_seat from seats where id = p_seat for update;
  if v_seat.id is null or v_seat.status not in ('available', 'reserved') then raise exception 'seat_unavailable'; end if;

  if v_phone <> '' then select id into v_customer from customers where phone = v_phone; end if;
  if v_customer is null then
    select id into v_customer from customers
    where lower(trim(name)) = lower(v_name) and (v_phone = '' or phone = '') limit 1;
  end if;
  if v_customer is null then
    insert into customers (name, phone) values (v_name, v_phone) returning id into v_customer;
  elsif v_phone <> '' then
    update customers set phone = v_phone where id = v_customer and phone = '';
  end if;

  insert into visits (customer_id, employee_id, seat_id, service_id, amount, method, expect_next, created_by,
                      list_amount, discount_pct, discount_amount)
  values (v_customer, p_employee, p_seat, v_first, v_amount, p_method, coalesce(p_expect_next, false), auth.uid(),
          v_list, v_pct, v_disc)
  returning id into v_visit;

  insert into visit_services (visit_id, service_id, price)
  select v_visit, s.id, s.price from services s where s.id = any (p_services) and s.active;

  update seats set status = 'occupied', visit_id = v_visit, since = now() where id = p_seat;
  return v_visit;
end $$;
revoke execute on function register_visit(text, text, text, uuid, uuid[], numeric, pay_method, boolean, smallint) from public, anon;
grant execute on function register_visit(text, text, text, uuid, uuid[], numeric, pay_method, boolean, smallint) to authenticated;

-- 5. Corrections must not break a deferred balance that already has collections.
create or replace function update_payment(p_visit uuid, p_amount numeric, p_method pay_method) returns void
language plpgsql security definer set search_path = public as $$
declare v_old visits; v_paid numeric;
begin
  if not can_edit_visit(p_visit) then raise exception 'forbidden' using errcode = '42501'; end if;
  if coalesce(p_amount, 0) <= 0 then raise exception 'invalid_input'; end if;
  select * into v_old from visits where id = p_visit for update;
  if p_method is distinct from v_old.method then perform check_new_method(p_method); end if;
  select coalesce(sum(amount), 0) into v_paid from collections where visit_id = p_visit;
  if v_paid > 0 and (p_method <> 'deferred' or p_amount < v_paid) then raise exception 'has_collections'; end if;
  update visits set amount = p_amount, method = p_method where id = p_visit;
end $$;

create or replace function update_visit(p_visit uuid, p_employee uuid, p_service uuid, p_amount numeric, p_method pay_method) returns void
language plpgsql security definer set search_path = public as $$
declare v_old visits; v_paid numeric;
begin
  if not is_owner() then raise exception 'forbidden' using errcode = '42501'; end if;
  if coalesce(p_amount, 0) <= 0 then raise exception 'invalid_input'; end if;
  select * into v_old from visits where id = p_visit for update;
  if p_method is distinct from v_old.method then perform check_new_method(p_method); end if;
  select coalesce(sum(amount), 0) into v_paid from collections where visit_id = p_visit;
  if v_paid > 0 and (p_method <> 'deferred' or p_amount < v_paid) then raise exception 'has_collections'; end if;
  update visits set employee_id = p_employee, service_id = p_service, amount = p_amount, method = p_method where id = p_visit;
end $$;

create or replace function delete_visit(p_visit uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_owner() then raise exception 'forbidden' using errcode = '42501'; end if;
  -- Collected money is history: a visit with collections is never deleted.
  if exists (select 1 from collections where visit_id = p_visit) then raise exception 'has_collections'; end if;
  update seats set status = 'available', visit_id = null, since = null where visit_id = p_visit;
  delete from visits where id = p_visit;
end $$;

-- 6. Collect against a deferred visit (owner only). Partial or full; never more than what is owed.
--    The visit row is locked, so two taps (or two devices) cannot record the same balance twice.
create function collect_deferred(p_visit uuid, p_amount numeric, p_method pay_method) returns numeric
language plpgsql security definer set search_path = public as $$
declare v_visit visits; v_paid numeric; v_left numeric;
begin
  if not is_owner() then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_method is null or p_method not in ('cash', 'wallet') then raise exception 'invalid_method'; end if;
  select * into v_visit from visits where id = p_visit for update;
  if not found or v_visit.method <> 'deferred' or v_visit.status = 'cancelled' then raise exception 'invalid_input'; end if;
  select coalesce(sum(amount), 0) into v_paid from collections where visit_id = p_visit;
  v_left := v_visit.amount - v_paid;
  p_amount := round(coalesce(p_amount, 0), 2);
  if p_amount <= 0 then raise exception 'invalid_input'; end if;
  if p_amount > v_left then raise exception 'overpay'; end if;
  insert into collections (visit_id, amount, method) values (p_visit, p_amount, p_method);
  return v_left - p_amount;
end $$;
revoke execute on function collect_deferred(uuid, numeric, pay_method) from public, anon;
grant execute on function collect_deferred(uuid, numeric, pay_method) to authenticated;

-- 7. Revenue by method: money received only. Visits paid at the visit count on their visit day;
--    collections count on the day they were received.
create or replace function revenue_totals(p_from date, p_to date)
returns table (cash numeric, wallet numeric, other numeric, total numeric, visits bigint)
language sql stable security definer set search_path = public as $$
  with received as (
    select v.amount, v.method from visits v
    where v.status <> 'cancelled' and v.method <> 'deferred'
      and (v.started_at at time zone 'Africa/Cairo')::date between p_from and p_to
      and (is_owner() or (is_staff() and v.employee_id = auth.uid()))
    union all
    select c.amount, c.method from collections c
    where is_owner() and (c.paid_at at time zone 'Africa/Cairo')::date between p_from and p_to
  )
  select
    coalesce(sum(amount) filter (where method = 'cash'), 0),
    coalesce(sum(amount) filter (where method = 'wallet'), 0),
    coalesce(sum(amount) filter (where method not in ('cash', 'wallet')), 0),
    coalesce(sum(amount), 0),
    (select count(*) from visits v
     where v.status <> 'cancelled'
       and (v.started_at at time zone 'Africa/Cairo')::date between p_from and p_to
       and (is_owner() or (is_staff() and v.employee_id = auth.uid())))
  from received
$$;

-- 8. The shop page's day-by-day money: received only, plus the day's new credit shown apart.
drop function if exists daily_totals(int);
create function daily_totals(p_days int default 30)
returns table (day date, income numeric, cash numeric, wallet numeric, expenses numeric, net numeric, visits int, deferred numeric, collected numeric)
language plpgsql stable security definer set search_path = public as $$
declare
  v_days int := least(greatest(coalesce(p_days, 30), 1), 90);
  v_from timestamptz := ((cairo_today() - (v_days - 1))::timestamp at time zone 'Africa/Cairo');
begin
  if not is_operator() then raise exception 'forbidden' using errcode = '42501'; end if;
  return query
  with days as (
    select (cairo_today() - g)::date as d from generate_series(0, v_days - 1) g
  ),
  money as (
    -- Received at the visit.
    select (x.started_at at time zone 'Africa/Cairo')::date as d, x.amount, x.method, false as late
    from visits x
    where x.status <> 'cancelled' and x.method <> 'deferred' and x.started_at >= v_from
    union all
    -- Received later against a deferred visit, on the day it was received.
    select (c.paid_at at time zone 'Africa/Cairo')::date, c.amount, c.method, true
    from collections c
    where c.paid_at >= v_from
  ),
  m as (
    select money.d,
           sum(money.amount) as total,
           sum(money.amount) filter (where money.method = 'cash') as cash,
           sum(money.amount) filter (where money.method = 'wallet') as wallet,
           sum(money.amount) filter (where money.late) as late
    from money group by 1
  ),
  v as (
    select (x.started_at at time zone 'Africa/Cairo')::date as d,
           count(*) as n,
           sum(x.amount) filter (where x.method = 'deferred') as owed
    from visits x
    where x.status <> 'cancelled' and x.started_at >= v_from
    group by 1
  ),
  e as (
    select (x.spent_at at time zone 'Africa/Cairo')::date as d, sum(x.amount) as total
    from expenses x
    where x.deleted_at is null and x.spent_at >= v_from
    group by 1
  )
  select days.d,
         coalesce(m.total, 0)::numeric,
         coalesce(m.cash, 0)::numeric,
         coalesce(m.wallet, 0)::numeric,
         coalesce(e.total, 0)::numeric,
         (coalesce(m.total, 0) - coalesce(e.total, 0))::numeric,
         coalesce(v.n, 0)::int,
         coalesce(v.owed, 0)::numeric,
         coalesce(m.late, 0)::numeric
  from days
  left join m on m.d = days.d
  left join v on v.d = days.d
  left join e on e.d = days.d
  order by days.d desc;
end $$;
revoke execute on function daily_totals(int) from public, anon;
grant execute on function daily_totals(int) to authenticated;
