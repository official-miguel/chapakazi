-- CHAPA KAZI (Chapa Biz): admin-managed fixed-price subscription plans.
-- Prices are quoted and recorded by the server; the app never supplies a charge amount.

create table public.ck_sub_custom_plans (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (length(btrim(name)) between 1 and 60),
  price_kes  int not null check (price_kes between 1 and 1000000),
  days       int not null check (days between 1 and 366),
  shops      int not null check (shops between 1 and 1000),
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id)
);

alter table public.ck_sub_custom_plans enable row level security;
revoke all on public.ck_sub_custom_plans from anon, authenticated;
grant select on public.ck_sub_custom_plans to authenticated;
create policy ck_sub_custom_plans_active_read on public.ck_sub_custom_plans
  for select to authenticated using (active);

alter table public.ck_subscriptions
  add column if not exists custom_plan_id uuid references public.ck_sub_custom_plans (id) on delete set null,
  add column if not exists custom_plan_name text,
  add column if not exists chosen_custom_plan_id uuid references public.ck_sub_custom_plans (id) on delete set null,
  add column if not exists chosen_custom_plan_name text;

alter table public.ck_sub_payments add column if not exists custom_plan_name text;

-- Save the custom-plan identity after a successful renewal has updated the subscription.
create function public.ck_sub_record_custom_payment() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'success' and old.status in ('starting', 'pending') and new.kind = 'renew' then
    update public.ck_subscriptions
      set custom_plan_id = nullif(new.breakdown ->> 'custom_plan_id', '')::uuid,
          custom_plan_name = nullif(new.breakdown ->> 'custom_plan_name', ''),
          chosen_custom_plan_id = null,
          chosen_custom_plan_name = null,
          updated_at = now()
      where owner_uid = new.owner_uid;
  end if;
  return new;
end $$;
create trigger ck_sub_payments_record_custom_plan
  after update of status on public.ck_sub_payments
  for each row execute function public.ck_sub_record_custom_payment();

-- For the app: quote an active fixed-price offering for the signed-in owner.
create function public.ck_sub_quote_custom_for(p_owner uuid, p_custom_plan uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.ck_sub_custom_plans;
  v_sub public.ck_sub_subscriptions;
  v_owned int := public.ck_sub_owned_shops(p_owner);
  v_end timestamptz;
begin
  select * into v_plan from public.ck_sub_custom_plans
    where id = p_custom_plan and active;
  if not found then return jsonb_build_object('ok', false, 'error', 'bad_custom_plan'); end if;
  if v_plan.shops < v_owned then
    return jsonb_build_object('ok', false, 'error', 'fewer_than_owned', 'owned', v_owned);
  end if;

  v_sub := public.ck_sub_row(p_owner);
  v_end := greatest(now(), v_sub.expires_at) + make_interval(days => v_plan.days);
  return jsonb_build_object(
    'ok', true,
    'kind', 'renew',
    'period', null,
    'custom_plan_id', v_plan.id,
    'custom_plan_name', v_plan.name,
    'days', v_plan.days,
    'shops', v_plan.shops,
    'plan', public.ck_sub_plan_name(v_plan.shops),
    'renewal', v_plan.price_kes,
    'extra_now', 0,
    'total', v_plan.price_kes,
    'saving_vs_daily', 0,
    'expires_at', v_sub.expires_at,
    'new_expires_at', v_end);
end $$;

create function public.ck_sub_quote_custom(p_custom_plan uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  return public.ck_sub_quote_custom_for(auth.uid(), p_custom_plan);
end $$;

-- The server uses this instead of trusting an amount or shop count sent by the phone.
create function public.ck_internal_sub_start_custom(
  p_owner uuid, p_custom_plan uuid, p_phone text, p_env text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_quote jsonb;
  v_id uuid;
begin
  if exists (select 1 from public.ck_sub_payments
             where owner_uid = p_owner and status in ('starting', 'pending')
               and created_at > now() - interval '2 minutes') then
    return jsonb_build_object('ok', false, 'error', 'busy');
  end if;
  if (public.ck_sub_row(p_owner)).exempt then
    return jsonb_build_object('ok', false, 'error', 'exempt');
  end if;

  v_quote := public.ck_sub_quote_custom_for(p_owner, p_custom_plan);
  if not (v_quote ->> 'ok')::boolean then return v_quote; end if;

  insert into public.ck_sub_payments
    (owner_uid, kind, period, custom_plan_name, shops, amount_kes, breakdown, phone, environment)
  values
    (p_owner, 'renew', 'monthly', v_quote ->> 'custom_plan_name', (v_quote ->> 'shops')::int,
     (v_quote ->> 'total')::int, v_quote, p_phone, p_env)
  returning id into v_id;

  return v_quote || jsonb_build_object('payment_id', v_id);
end $$;

-- Remember a custom plan chosen during the free trial without charging now.
create function public.ck_sub_choose_custom(p_custom_plan uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_plan public.ck_sub_custom_plans;
  v_owned int;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  select * into v_plan from public.ck_sub_custom_plans
    where id = p_custom_plan and active;
  if not found then return jsonb_build_object('ok', false, 'error', 'bad_custom_plan'); end if;
  v_owned := public.ck_sub_owned_shops(auth.uid());
  if v_plan.shops < v_owned then
    return jsonb_build_object('ok', false, 'error', 'fewer_than_owned', 'owned', v_owned);
  end if;

  perform public.ck_sub_row(auth.uid());
  update public.ck_subscriptions
    set chosen_period = null, chosen_shops = v_plan.shops, chosen_at = now(),
        chosen_custom_plan_id = v_plan.id, chosen_custom_plan_name = v_plan.name, updated_at = now()
    where owner_uid = auth.uid();
  return jsonb_build_object('ok', true);
end $$;

-- Keep the custom-choice fields in the current subscription status response.
create or replace function public.ck_sub_status(p_business uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.ck_subscriptions;
  v_owner uuid := public.ck_sub_owner_for(p_business);
  v_last jsonb;
  v_usual text;
  v_usual_shops int;
begin
  if v_owner is distinct from auth.uid() then
    v := public.ck_sub_row(v_owner);
    return jsonb_build_object('role', 'worker', 'active', v.exempt or v.expires_at > now(),
                              'exempt', v.exempt, 'expires_at', v.expires_at,
                              'grace_until', public.ck_sub_grace_until(v.expires_at));
  end if;

  v := public.ck_sub_row(v_owner);
  select to_jsonb(p) - 'raw_callback' - 'owner_uid' - 'breakdown' into v_last
    from public.ck_sub_payments p
    where p.owner_uid = v_owner and p.status = 'success'
    order by p.credited_at desc limit 1;
  select p.period into v_usual
    from public.ck_sub_payments p
    where p.owner_uid = v_owner and p.status = 'success' and p.kind = 'renew'
    group by p.period
    order by count(*) desc, max(p.credited_at) desc
    limit 1;
  select p.shops into v_usual_shops
    from public.ck_sub_payments p
    where p.owner_uid = v_owner and p.status = 'success' and p.kind = 'renew'
    order by p.credited_at desc limit 1;

  return jsonb_build_object(
    'role', 'owner',
    'active', v.exempt or v.expires_at > now(),
    'exempt', v.exempt,
    'in_trial', v.in_trial,
    'expires_at', v.expires_at,
    'shops', v.shops,
    'plan', public.ck_sub_plan_name(v.shops),
    'shops_after', v.shops_after,
    'shops_change_at', v.shops_change_at,
    'period', v.period,
    'owned_shops', public.ck_sub_owned_shops(v_owner),
    'usual_period', v_usual,
    'usual_shops', v_usual_shops,
    'chosen_period', v.chosen_period,
    'chosen_shops', v.chosen_shops,
    'chosen_at', v.chosen_at,
    'chosen_custom_plan_id', v.chosen_custom_plan_id,
    'chosen_custom_plan_name', v.chosen_custom_plan_name,
    'custom_plan_id', v.custom_plan_id,
    'custom_plan_name', v.custom_plan_name,
    'grace_until', public.ck_sub_grace_until(v.expires_at),
    'last_payment', v_last);
end $$;

-- A standard choice clears any earlier custom trial choice.
create or replace function public.ck_sub_choose(p_period text, p_shops int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_owned int;
begin
  if auth.uid() is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  if not exists (select 1 from public.ck_sub_prices where period = p_period) then
    return jsonb_build_object('ok', false, 'error', 'bad_period');
  end if;
  if p_shops is null or p_shops < 1 or p_shops > 1000 then
    return jsonb_build_object('ok', false, 'error', 'bad_shops');
  end if;
  v_owned := public.ck_sub_owned_shops(auth.uid());
  if p_shops < v_owned then
    return jsonb_build_object('ok', false, 'error', 'fewer_than_owned', 'owned', v_owned);
  end if;
  perform public.ck_sub_row(auth.uid());
  update public.ck_subscriptions
    set chosen_period = p_period, chosen_shops = p_shops, chosen_at = now(),
        chosen_custom_plan_id = null, chosen_custom_plan_name = null, updated_at = now()
    where owner_uid = auth.uid();
  return jsonb_build_object('ok', true);
end $$;

-- Admin-only custom plan catalog management.
create function public.ck_admin_custom_plans() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.ck_is_platform_admin() then raise exception 'Not allowed' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(row_to_json(p) order by p.created_at, p.name)
    from (select id, name, price_kes, days, shops, active from public.ck_sub_custom_plans) p
  ), '[]'::jsonb);
end $$;

create function public.ck_admin_save_custom_plan(
  p_id uuid, p_name text, p_price int, p_days int, p_shops int, p_active boolean
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if not public.ck_is_platform_admin() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_name is null or length(btrim(p_name)) not between 1 and 60
     or p_price is null or p_price not between 1 and 1000000
     or p_days is null or p_days not between 1 and 366
     or p_shops is null or p_shops not between 1 and 1000
     or p_active is null then
    raise exception 'Invalid custom plan';
  end if;

  if p_id is null then
    insert into public.ck_sub_custom_plans (name, price_kes, days, shops, active, updated_by)
      values (btrim(p_name), p_price, p_days, p_shops, p_active, auth.uid())
      returning id into v_id;
  else
    update public.ck_sub_custom_plans
      set name = btrim(p_name), price_kes = p_price, days = p_days, shops = p_shops,
          active = p_active, updated_at = now(), updated_by = auth.uid()
      where id = p_id
      returning id into v_id;
    if not found then raise exception 'Unknown custom plan'; end if;
  end if;
  return v_id;
end $$;

-- Include the selected custom name in the platform payment list.
create or replace function public.ck_admin_sub_payments(p_limit int default 100) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.ck_is_platform_admin() then raise exception 'Not allowed' using errcode = '42501'; end if;
  return coalesce((
    select jsonb_agg(row_to_json(x) order by x.created_at desc) from (
      select p.id, p.created_at, p.kind, p.period, p.custom_plan_name, p.shops, p.amount_kes, p.paid_amount_kes,
             p.phone, p.status, p.mpesa_receipt, p.result_code, p.result_desc, p.environment,
             p.expires_after, p.raw_callback,
             (select string_agg(b.data ->> 'name', ', ') from public.ck_businesses b
               where b.owner_uid = p.owner_uid) as shop_names
      from public.ck_sub_payments p
      order by p.created_at desc
      limit least(greatest(coalesce(p_limit, 100), 1), 500)) x), '[]'::jsonb);
end $$;

revoke all on function public.ck_sub_quote_custom_for(uuid, uuid),
  public.ck_internal_sub_start_custom(uuid, uuid, text, text),
  public.ck_sub_record_custom_payment() from public, anon, authenticated;
grant execute on function public.ck_internal_sub_start_custom(uuid, uuid, text, text) to service_role;

revoke all on function public.ck_sub_quote_custom(uuid), public.ck_sub_choose_custom(uuid),
  public.ck_admin_custom_plans(), public.ck_admin_save_custom_plan(uuid, text, int, int, int, boolean)
  from public, anon;
grant execute on function public.ck_sub_quote_custom(uuid), public.ck_sub_choose_custom(uuid),
  public.ck_admin_custom_plans(), public.ck_admin_save_custom_plan(uuid, text, int, int, int, boolean)
  to authenticated;
