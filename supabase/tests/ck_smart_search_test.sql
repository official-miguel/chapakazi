-- CHAPA KAZI: checks for smart search tables and the AI daily cap (migration 0016).
-- Run as one block in the Supabase SQL editor. Everything is rolled back at the end.
-- Any failed check stops with an error saying which one.
begin;

do $$
declare
  v_owner uuid := gen_random_uuid();
  v_worker uuid := gen_random_uuid();
  v_shop uuid := gen_random_uuid();
  v_wperson uuid := gen_random_uuid();
  v_left int;
  v_seen int;
begin
  insert into auth.users (id, email, aud, role, raw_app_meta_data) values
    (v_owner, 'ck-search-owner-' || v_owner || '@test.invalid', 'authenticated', 'authenticated', '{"app":"chapa_kazi"}'),
    (v_worker, 'worker-' || v_worker || '@workers.chapakazi.invalid', 'authenticated', 'authenticated', '{"app":"chapa_kazi"}');
  insert into public.ck_businesses (id, owner_uid, data, updated_at) values (v_shop, v_owner, '{}', 1);
  insert into public.ck_people (id, auth_uid, created_by, data, updated_at) values (v_wperson, v_worker, v_owner, '{}', 1);
  insert into public.ck_memberships (id, business_id, person_id, role, data, updated_at)
  values (gen_random_uuid(), v_shop, v_wperson, 'worker', '{}', 1);

  -- 1. Daily cap: 2 calls allowed, the third is refused, another kind has its own count.
  v_left := public.ck_internal_ai_take(v_owner, 'identify', 2);
  assert v_left = 1, 'first call leaves 1, got ' || v_left;
  v_left := public.ck_internal_ai_take(v_owner, 'identify', 2);
  assert v_left = 0, 'second call leaves 0, got ' || v_left;
  v_left := public.ck_internal_ai_take(v_owner, 'identify', 2);
  assert v_left = -1, 'third call refused, got ' || v_left;
  v_left := public.ck_internal_ai_take(v_owner, 'transcribe', 2);
  assert v_left = 1, 'transcribe counted apart, got ' || v_left;

  -- 2. Owner adds a selling price and a buying price change.
  perform set_config('request.jwt.claim.sub', v_owner::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_owner, 'role', 'authenticated')::text, true);
  set local role authenticated;
  insert into public.ck_price_changes (id, business_id, kind, data, updated_at)
  values (gen_random_uuid(), v_shop, 'sell', '{"toCents":18000}', 1),
         (gen_random_uuid(), v_shop, 'buy', '{"toCents":15000}', 1);
  select count(*) into v_seen from public.ck_price_changes where business_id = v_shop;
  assert v_seen = 2, 'owner sees both price changes, got ' || v_seen;
  insert into public.ck_item_photos (id, business_id, data, updated_at) values (gen_random_uuid(), v_shop, '{"thumb":"x"}', 1);
  reset role;

  -- 3. Worker sees the selling price only, and may not add a buying price.
  perform set_config('request.jwt.claim.sub', v_worker::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', v_worker, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select count(*) into v_seen from public.ck_price_changes where business_id = v_shop;
  assert v_seen = 1, 'worker sees only the selling price, got ' || v_seen;
  select count(*) into v_seen from public.ck_item_photos where business_id = v_shop;
  assert v_seen = 1, 'worker sees the item photo, got ' || v_seen;
  begin
    insert into public.ck_price_changes (id, business_id, kind, data, updated_at)
    values (gen_random_uuid(), v_shop, 'buy', '{"toCents":1}', 1);
    assert false, 'worker must not add a buying price';
  exception when insufficient_privilege then null;
  end;
  -- Usage table is closed to phones.
  begin
    perform 1 from public.ck_ai_usage;
    assert false, 'phones must not read ck_ai_usage';
  exception when insufficient_privilege then null;
  end;
  reset role;

  raise notice 'ck_smart_search: all checks passed';
end $$;

rollback;
