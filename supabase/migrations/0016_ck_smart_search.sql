-- CHAPA KAZI (Chapa Biz): smart product search and stock entry (migration 0016).
--
-- Nothing existing is changed or removed. What is added:
--   ck_item_photos    one small photo (thumbnail) per item, shown in search results.
--   ck_price_changes  every change of an item's selling or buying price (price history).
--                     Buying-price rows ('buy') are readable by owners only, like ck_item_costs.
--   ck_ai_usage       how many AI calls each login made per day, for the daily cap.
--   ck_internal_ai_take() / ck_internal_ai_key()  used only by the ck-ai server function.
--
-- Not needed as tables, because they already exist or live inside the jsonb documents:
--   product aliases   = ck_voice_aliases (target 'item'), added in migration 0004.
--   stock movements   = ck_stock_moves; each new move's data now also carries
--                       source ('manual' | 'image' | 'voice'), before and after.
--   barcode, SKU, brand, category = optional fields inside ck_items.data.
--   search index      = the search runs on the phone over its own copy of the items
--                       (the app works offline), so the server needs no trigram index.
--   image embeddings  = not used (see README: cost and offline reasons).

-- ---------------------------------------------------------------------------------------------
-- 1. Item photos: same shape and rules as the other shop tables. Any member may add or change.
--    A photo is a small JPEG thumbnail (about 15 KB) inside data; the 64 KB check keeps it small.
-- ---------------------------------------------------------------------------------------------
create table public.ck_item_photos (
  id          uuid primary key,
  business_id uuid not null references public.ck_businesses (id),
  data        jsonb not null check (pg_column_size(data) < 65536),
  updated_at  bigint not null,
  synced_at   timestamptz not null default now()
);
comment on table public.ck_item_photos is
  'CHAPA KAZI app (not part of the trillionaire company app). One small photo per item, for search results.';
create index ck_item_photos_sync_idx on public.ck_item_photos (business_id, synced_at);
create trigger ck_stamp before insert or update on public.ck_item_photos
for each row execute function public.ck_stamp();

alter table public.ck_item_photos enable row level security;
revoke all on public.ck_item_photos from anon;
revoke all on public.ck_item_photos from authenticated;
grant select, insert, update on public.ck_item_photos to authenticated;

create policy ck_item_photos_read on public.ck_item_photos for select to authenticated
  using (business_id in (select public.ck_my_business_ids()));
create policy ck_item_photos_add on public.ck_item_photos for insert to authenticated
  with check (business_id in (select public.ck_my_business_ids()));
create policy ck_item_photos_change on public.ck_item_photos for update to authenticated
  using (business_id in (select public.ck_my_business_ids()))
  with check (business_id in (select public.ck_my_business_ids()));

-- ---------------------------------------------------------------------------------------------
-- 2. Price history: insert-only. kind 'sell' is the selling price (every member sees it);
--    kind 'buy' is the buying price (owners only, the same rule as ck_item_costs).
-- ---------------------------------------------------------------------------------------------
create table public.ck_price_changes (
  id          uuid primary key,
  business_id uuid not null references public.ck_businesses (id),
  kind        text not null check (kind in ('sell', 'buy')),
  data        jsonb not null check (pg_column_size(data) < 4096),
  updated_at  bigint not null,
  synced_at   timestamptz not null default now()
);
comment on table public.ck_price_changes is
  'CHAPA KAZI app (not part of the trillionaire company app). Every change of an item''s price. Insert-only. Buying prices are owner-only.';
create index ck_price_changes_sync_idx on public.ck_price_changes (business_id, synced_at);
create trigger ck_stamp before insert or update on public.ck_price_changes
for each row execute function public.ck_stamp();

alter table public.ck_price_changes enable row level security;
revoke all on public.ck_price_changes from anon;
revoke all on public.ck_price_changes from authenticated;
grant select, insert on public.ck_price_changes to authenticated;

create policy ck_price_changes_read on public.ck_price_changes for select to authenticated
  using (
    (kind = 'sell' and business_id in (select public.ck_my_business_ids()))
    or (kind = 'buy' and business_id in (select public.ck_my_admin_business_ids()))
  );
create policy ck_price_changes_add on public.ck_price_changes for insert to authenticated
  with check (
    (kind = 'sell' and business_id in (select public.ck_my_business_ids()))
    or (kind = 'buy' and business_id in (select public.ck_my_admin_business_ids()))
  );

-- ---------------------------------------------------------------------------------------------
-- 3. AI usage cap. Only the server function writes here (service role); phones cannot read it.
-- ---------------------------------------------------------------------------------------------
create table public.ck_ai_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day     date not null default (now() at time zone 'Africa/Nairobi')::date,
  kind    text not null check (kind in ('identify', 'transcribe', 'estimate')),
  calls   integer not null default 0,
  primary key (user_id, day, kind)
);
comment on table public.ck_ai_usage is
  'CHAPA KAZI app (not part of the trillionaire company app). AI calls per login per day, for the daily cap. No images or text are kept.';
alter table public.ck_ai_usage enable row level security;
revoke all on public.ck_ai_usage from anon, authenticated;

-- Server only: counts one call and says whether it is still within today's cap.
-- Returns the number of calls left after this one, or -1 if the cap was already reached.
create function public.ck_internal_ai_take(p_user uuid, p_kind text, p_cap integer) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := (now() at time zone 'Africa/Nairobi')::date;
  v_calls integer;
begin
  if p_cap is null or p_cap < 1 then return -1; end if;
  insert into public.ck_ai_usage as u (user_id, day, kind, calls)
  values (p_user, v_today, p_kind, 1)
  on conflict (user_id, day, kind) do update set calls = u.calls + 1
    where u.calls < p_cap
  returning calls into v_calls;
  if v_calls is null then return -1; end if;
  return p_cap - v_calls;
end $$;
revoke all on function public.ck_internal_ai_take(uuid, text, integer) from public, anon, authenticated;
grant execute on function public.ck_internal_ai_take(uuid, text, integer) to service_role;

-- Server only: the Gemini key saved in Super admin (migration 0005), used when no
-- VISION_API_KEY is set as a function secret.
create function public.ck_internal_ai_key() returns text
language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'ck_gemini_api_key'
$$;
revoke all on function public.ck_internal_ai_key() from public, anon, authenticated;
grant execute on function public.ck_internal_ai_key() to service_role;
grant select, insert, update on public.ck_ai_usage to service_role;
