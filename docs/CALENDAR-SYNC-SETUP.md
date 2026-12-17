# 外部カレンダー連携 セットアップ手順（Familink）

Familink の「カレンダー連携」（カレンダー画面の右上「連携」→ ハブ）には、設定なしで今すぐ使える機能と、サーバ設定で有効化する機能があります。

| 機能 | 区分 | 設定 |
|---|---|---|
| 全予定を書き出し（.ics） | **即利用可** | 不要 |
| .ics を取り込む | **即利用可** | 不要 |
| LINE で共有 | **即利用可** | 不要 |
| 1予定を Google/Apple に追加 | **即利用可** | 不要 |
| 自動更新で購読（webcal） | 要サーバ設定 | **Phase B** |
| Google と双方向同期 | 要サーバ設定 | **Phase C** |

> 設定が終わるまで、ハブ上では該当機能に「準備中」と表示され、誤解を招きません（§13.4）。
> いずれも家族分離（別家族のデータに到達不可）とサーバ秘匿（秘密鍵は Edge Function のみ）を厳守しています。

---

## 共通の前提
- `docs/supabase-setup-sql.sql` と `docs/supabase-family-isolation-sql.sql` を適用済みであること（`fl_family_members` / `fl_my_family_ids()` が必要）。
- Supabase CLI がインストール済みで、プロジェクトに `supabase link` 済みであること。

まず共通の SQL を適用します（2テーブル作成・RLS）:

```sh
# Supabase ダッシュボード → SQL Editor に docs/calendar-sync-sql.sql を貼り付けて Run
```

---

## Phase B：自動更新で購読（webcal フィード）

Familink の予定を **URL で購読** できるようにします。一度登録すれば、追加した予定が各カレンダーへ自動反映されます（一方向：Familink → 各カレンダー）。

### 1. Edge Function をデプロイ
```sh
supabase functions deploy calendar-feed --no-verify-jwt
```
（ソース: `docs/edge-functions/calendar-feed/index.ts`。`SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` は自動注入）

### 2. クライアントを有効化
`app-source/familink.html` の以下を設定（空文字→関数URL）:
```js
const CAL_FEED_URL = 'https://<あなたのproject>.supabase.co/functions/v1/calendar-feed';
```
docs へ同期（§12.3）してデプロイ。

### 3. 使い方（アプリ内）
カレンダー → 連携 → 「自動更新で購読（webcal）」。購読URLが発行され、`fl_cal_feeds` にトークンが登録されます。

### 4. 各カレンダーでの購読登録
- **iPhone（Apple）**: 設定 > カレンダー > アカウント > アカウントを追加 > その他 > 照会するカレンダーを追加 → 購読URL（https://…）を貼り付け。
- **Google（PC版）**: 他のカレンダー「＋」> URL で追加 → 購読URLを貼り付け（反映間隔は Google 側仕様で最大数時間）。
- **Yahoo!**: カレンダーのインポート/購読から購読URLを指定。

> トークンが漏れた場合は、アプリから購読URLを再発行すれば旧URLは無効化されます（`fl_cal_feeds` を上書き）。

---

## Phase C：Google と双方向同期

Google 側の追加・変更も Familink に反映し、Familink の予定も Google に反映します（双方向）。
**client_secret / refresh_token は Edge Function のサーバ側のみ**に置き、クライアント・リポジトリには一切置きません（§13）。

### 1. Google Cloud でOAuthを用意
1. [Google Cloud Console](https://console.cloud.google.com/) でプロジェクト作成。
2. 「APIとサービス」→ **Google Calendar API** を有効化。
3. 「OAuth 同意画面」を構成（ユーザーの種類: 外部 / テスト中はテストユーザーに自分を追加）。
   - 本番公開には Google の審査が必要（スコープ `calendar.events`）。テスト中は審査なしでテストユーザーのみ利用可。
4. 「認証情報」→ OAuth クライアントID（**ウェブアプリケーション**）を作成。
   - **承認済みのリダイレクトURI** に、アプリを開くURLを**正確に**登録（末尾まで一致が必要）:
     - GitHub Pages: `https://ktakahashi7755-creator.github.io/familink/`
     - （ローカル確認用に `http://127.0.0.1:9000/familink.html` も追加可）
   - 発行された **クライアントID** と **クライアントシークレット** を控える。

### 2. Edge Function のシークレットを設定してデプロイ
```sh
supabase secrets set GOOGLE_CLIENT_ID='<クライアントID>' GOOGLE_CLIENT_SECRET='<クライアントシークレット>'
supabase functions deploy google-calendar-sync --no-verify-jwt
```
（ソース: `docs/edge-functions/google-calendar-sync/index.ts`）

### 3. クライアントを有効化
`app-source/familink.html` の以下を設定（空文字→クライアントID。**シークレットは絶対に置かない**）:
```js
const GOOGLE_CAL_CLIENT_ID = '<クライアントID>';
```
docs へ同期（§12.3）してデプロイ。

### 4. 使い方（アプリ内）
カレンダー → 連携 → 「Google と連携する」→ Google でログイン・許可 →
戻ったら「今すぐ同期」。以後、Familink↔Google で予定を往復同期します（`familink_id` で対応付け・更新時刻で無駄な往復を抑制）。

### 動作メモ / 制限
- 認可は `access_type=offline` + `prompt=consent` で **refresh_token** を取得（毎回同意画面が出ます。初回同意が重要）。
- 同期は「アプリで同期を押したとき」＋「連携後の起動時」に実行（Google の push watch は未使用）。実務上は十分な準即時性です。
- 削除の双方向伝播は現段階では未対応（追加・更新が対象）。必要になれば tombstone 連携を追加します。
- リダイレクトURIは登録URLと**完全一致**が必須。実機で使うURL（GitHub Pages 等）で必ず検証してください。

---

## トラブルシュート
- 「準備中」のまま: 対応するフラグ（`CAL_FEED_URL` / `GOOGLE_CAL_CLIENT_ID`）が空、または docs 未同期。
- Google 連携で `no refresh_token`: 同意画面で offline 許可が出ていない。`prompt=consent` 済みか、既存同意を Google アカウントの「サードパーティ接続」から解除して再試行。
- 403/redirect_uri_mismatch: Google Cloud のリダイレクトURI登録が実際のURLと不一致。
- 購読URLで予定が出ない: `fl_cal_feeds` にトークン未登録（アプリで購読URLを一度発行）。家族IDが `FAMI-…` 形式か確認。
