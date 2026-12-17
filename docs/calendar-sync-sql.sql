-- ============================================================
-- Familink 外部カレンダー連携 — 本番 Supabase 適用 SQL
--
-- 対象:
--   1) fl_cal_feeds   … 購読フィード(.ics)の家族別トークン（Phase B / calendar-feed Edge Function）
--   2) fl_google_cal  … Google 双方向同期の refresh_token 保管（Phase C / google-calendar-sync Edge Function）
--
-- 前提:
--   docs/supabase-setup-sql.sql と docs/supabase-family-isolation-sql.sql を適用済み
--   （fl_family_members / fl_my_family_ids() が存在すること）。
--
-- 適用: SQL Editor に全文貼り付けて Run（冪等・トランザクション保護）。
--
-- セキュリティ要点:
--   ・fl_cal_feeds は「自分が属する家族の行」だけ読み書き可（トークン再発行のため）。
--   ・fl_google_cal は refresh_token を含む最重要秘匿情報。RLS 有効＋ポリシー無し＝
--     anon/authenticated からは一切読めない。アクセスは Edge Function の service_role のみ。
-- ============================================================

begin;

-- ── 1) 購読フィードのトークン表（Phase B）───────────────────────
create table if not exists public.fl_cal_feeds (
  family_id   text primary key,
  token       text not null,
  updated_at  timestamptz not null default now(),
  constraint fl_cal_feeds_family_chk check (family_id ~ '^FAMI-[A-Z0-9-]{4,40}$')
);
alter table public.fl_cal_feeds enable row level security;

-- 参照/追加/更新: 自分が属する家族の行のみ（購読URLの発行・再発行に必要）
drop policy if exists "calfeed_select_own" on public.fl_cal_feeds;
create policy "calfeed_select_own" on public.fl_cal_feeds for select
  using (family_id in (select public.fl_my_family_ids()));

drop policy if exists "calfeed_insert_own" on public.fl_cal_feeds;
create policy "calfeed_insert_own" on public.fl_cal_feeds for insert
  with check (family_id in (select public.fl_my_family_ids()));

drop policy if exists "calfeed_update_own" on public.fl_cal_feeds;
create policy "calfeed_update_own" on public.fl_cal_feeds for update
  using (family_id in (select public.fl_my_family_ids()))
  with check (family_id in (select public.fl_my_family_ids()));
-- DELETE ポリシーは作らない（トークンは上書き再発行で無効化する運用）。

-- ── 2) Google 連携トークン表（Phase C・最重要秘匿）──────────────
create table if not exists public.fl_google_cal (
  family_id      text primary key,
  refresh_token  text not null,
  calendar_id    text not null default 'primary',
  updated_at     timestamptz not null default now(),
  constraint fl_google_cal_family_chk check (family_id ~ '^FAMI-[A-Z0-9-]{4,40}$')
);
-- RLS 有効 + ポリシー無し = anon/authenticated からは全拒否。
-- 読み書きは Edge Function(google-calendar-sync) の service_role のみ（RLS をバイパス）。
alter table public.fl_google_cal enable row level security;
revoke all on public.fl_google_cal from anon, authenticated;

commit;

-- 動作確認（任意）:
--   select * from public.fl_cal_feeds;    -- 自分の家族分だけ見える
--   select * from public.fl_google_cal;   -- 0 行（client からは秘匿。Edge Function のみ到達）
