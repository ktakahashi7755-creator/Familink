# 外部カレンダー連携 セットアップ手順（Familink）

Familink の「外部カレンダーと連携」（カレンダー画面右上「連携」）は、**初心者でも迷わない「連携する」ボタン形式**です。

| カレンダー | 体験 | 仕組み | 必要な設定 |
|---|---|---|---|
| **Google** | ログインするだけ → 自動で**双方向**同期 | OAuth + Calendar API | **Phase A**（下記） |
| **iPhone / iCloud** | 共有リンクを貼るだけ → 予定が**自動で入ってくる** | 公開iCalをサーバ取得して取込 | **Phase B**（下記） |
| **Yahoo!** | 共有リンクを貼るだけ → 予定が**自動で入ってくる** | 同上 | **Phase B**（下記） |

> iPhone / Yahoo は、どのアプリでも「ログインして自動双方向」はできません（Apple/Yahoo が外部アプリにその API を開放していないため）。
> そのため **公開カレンダーリンクを貼る → 自動で取り込む（外部→Familink の一方向）** が、最もシンプルで確実な方法です。
> 設定が終わるまで、各「連携する」は “初回設定が必要” の案内を出し、誤解を招きません（§13.4）。

共通の前提: `docs/supabase-setup-sql.sql` と `docs/supabase-family-isolation-sql.sql` 適用済み／Supabase CLI で `supabase link` 済み。
Google 用のテーブル等は `docs/calendar-sync-sql.sql` を SQL Editor で Run。

---

## Phase A：Google を「ログインするだけで双方向同期」にする

### 1. Google Cloud で OAuth を用意（一度だけ・あなたの Google アカウントで）
1. [Google Cloud Console](https://console.cloud.google.com/) でプロジェクト作成。
2. 「APIとサービス」→ **Google Calendar API** を有効化。
3. 「OAuth 同意画面」を構成（外部／テスト中は自分をテストユーザーに追加。本番公開はスコープ `calendar.events` の審査が必要）。
4. 「認証情報」→ OAuth クライアントID（**ウェブアプリケーション**）を作成。
   - **承認済みリダイレクトURI** に、アプリを開くURLを正確に登録（末尾まで一致）:
     - `https://ktakahashi7755-creator.github.io/familink/`
   - 発行された **クライアントID** と **クライアントシークレット** を控える。

### 2. Edge Function のデプロイ＋シークレット
```sh
supabase secrets set GOOGLE_CLIENT_ID='<クライアントID>' GOOGLE_CLIENT_SECRET='<シークレット>'
supabase functions deploy google-calendar-sync --no-verify-jwt
```
（ソース: `docs/edge-functions/google-calendar-sync/index.ts`。SQL: `docs/calendar-sync-sql.sql` の `fl_google_cal`）

### 3. クライアント有効化
`app-source/familink.html`（シークレットは**置かない**。クライアントIDのみ）:
```js
const GOOGLE_CAL_CLIENT_ID = '<クライアントID>';
```
docs へ同期（§12.3）してデプロイ。

### 4. 使い方
連携 → 「Google カレンダー ＞ 連携する」→ Google でログイン・許可 → 戻ると「連携中」。
以後、起動時と「今すぐ同期」で Familink ⇄ Google を往復同期（`familink_id` で対応付け）。

---

## Phase B：iPhone / Yahoo を「共有リンクを貼るだけで自動取り込み」にする

外部カレンダーの公開 iCal(.ics) URL を**サーバ経由で取得**して取り込みます（ブラウザの CORS 制約を回避するため Edge Function が必須）。

### 1. 取り込みプロキシをデプロイ
```sh
supabase functions deploy calendar-import --no-verify-jwt
```
（ソース: `docs/edge-functions/calendar-import/index.ts`。SSRF 対策済み：https のみ／内部IPブロック／既知プロバイダのみ／VCALENDAR検証／最大2MB）

### 2. クライアント有効化
`app-source/familink.html`:
```js
const CAL_IMPORT_URL = 'https://<project>.supabase.co/functions/v1/calendar-import';
```
docs へ同期（§12.3）してデプロイ。

### 3. 使い方（ユーザー側はリンクを貼るだけ）
連携 → 「iPhone / iCloud ＞ 連携する」→ 共有リンクを貼り付け → 「連携する」。
以後、起動時に自動取り込み・「今すぐ更新」で最新化。解除も1タップ。

**共有リンクの取り方（画面内にも案内を表示）**
- **iPhone / iCloud**: カレンダーアプリ → 対象カレンダーの「i」→「公開カレンダー」をオン →「リンクを共有」でURLをコピー（`webcal://` は自動で `https://` に正規化）。
- **Yahoo!**: PC版 Yahoo!カレンダー → 設定 →「カレンダーの公開」→ 表示される iCal(ics) URL をコピー。

> 取り込んだ外部予定は読み取り専用（グレー表示）。解除するとその予定だけ消えます。
> 対応プロバイダを増やす場合は calendar-import の `ALLOW_SUFFIX` にドメインを追加。

---

## 任意：Familink → 外部への「購読フィード（webcal 自動更新）」
Familink の予定を外部カレンダーに自動反映したい場合は `calendar-feed`（`docs/edge-functions/calendar-feed/index.ts`）をデプロイし、`CAL_FEED_URL` を設定。詳細はソース冒頭コメント参照（UIの「その他」から利用可能にできます）。

---

## トラブルシュート
- 「初回設定が必要」のまま: フラグ（`GOOGLE_CAL_CLIENT_ID` / `CAL_IMPORT_URL`）が空、または docs 未同期。
- Google `no refresh_token`: 同意画面で offline 許可が出ていない（`prompt=consent` 済みか、Google アカウントのサードパーティ接続を解除して再試行）。
- `provider not allowed`: calendar-import の `ALLOW_SUFFIX` に対象ドメインが無い（追加して再デプロイ）。
- 取り込み 0 件: 貼ったURLが「公開 iCal」ではない（アプリの共有/公開設定を確認）。
