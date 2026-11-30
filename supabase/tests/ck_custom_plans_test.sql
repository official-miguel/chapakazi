-- CHAPA KAZI: checks for fixed-price custom subscription plans (migration 0015).
-- Run in the Supabase SQL editor. Everything is rolled back at the end.
begin;

do $$
declare
  v_owner uuid := gen_random_uuid();
  v_plan uuid := gen_random_uuid();
  q jsonb;
  p jsonb;
  v_status text;
  v_checkout text;
  v_end timestamptz;
  v_plan_id uuid;
  v_plan_name text;
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data)
  values (v_owner, 'ck-custom-test-' || v_owner || '@test.invalid', 'authenticated', 'authenticated',
          '{"app":"chapa_kazi"}');
  insert into public.ck_sub_custom_plans (id, name, price_kes, days, shops)
  values (v_plan, 'Custom 45', 5200, 45, 2);

  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  q := public.ck_sub_choose_custom(v_plan);
  assert (q ->> 'ok')::boolean, 'choose custom during trial: ' || q;
  assert (select chosen_custom_plan_id = v_plan from public.ck_subscriptions where owner_uid = v_owner),
    'custom trial choice is remembered';

  q := public.ck_sub_quote_custom_for(v_owner, v_plan);
  assert (q ->> 'total')::int = 5200 and (q ->> 'days')::int = 45,
    'fixed price and duration come from the server: ' || q;
  assert (q ->> 'shops')::int = 2 and q ->> 'custom_plan_name' = 'Custom 45',
    'the quote includes the plan name and shop count: ' || q;

  p := public.ck_internal_sub_start_custom(v_owner, v_plan, '254708374149', 'sandbox');
  assert (p ->> 'ok')::boolean and (p ->> 'total')::int = 5200,
    'custom payment starts at the configured fixed price: ' || p;
  v_checkout := 'ws_CO_custom_' || v_owner;
  perform public.ck_internal_sub_sent((p ->> 'payment_id')::uuid, v_checkout, 'm-custom', true, null);

  -- Editing an offering after checkout must not change this payment's recorded terms.
  update public.ck_sub_custom_plans set name = 'Changed later', days = 90, price_kes = 9000 where id = v_plan;
  v_status := public.ck_internal_sub_finish(v_checkout, 0, 'ok', 'TSTCUSTOM01', 5200, '{}');
  assert v_status = 'success', 'the custom payment is credited';
  select expires_at, custom_plan_id, custom_plan_name
    into v_end, v_plan_id, v_plan_name
    from public.ck_subscriptions where owner_uid = v_owner;
  assert v_end between now() + interval '58 days 23 hours' and now() + interval '59 days 1 hour',
    'the purchased 45 days stack onto the 14-day trial: ' || v_end;
  assert v_plan_id = v_plan and v_plan_name = 'Custom 45',
    'the purchased custom plan identity is retained';

  update public.ck_sub_custom_plans set active = false where id = v_plan;
  q := public.ck_sub_quote_custom_for(v_owner, v_plan);
  assert q ->> 'error' = 'bad_custom_plan', 'disabled plans cannot be newly quoted';

  raise notice 'All custom plan checks passed';
end $$;

rollback;
