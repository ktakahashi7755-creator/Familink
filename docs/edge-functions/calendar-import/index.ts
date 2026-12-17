// Familink 外部カレンダー取り込みプロキシ Edge Function（Supabase / Deno）
// ─────────────────────────────────────────────────────────────
// 役割:
//   GET /calendar-import?url=<外部カレンダーの公開iCal(.ics)URL>
//   → サーバ側で取得して text/calendar を返す（ブラウザの CORS 制約を回避）。
//   クライアントはこの .ics を既存の parseIcsText で解釈し、予定を自動取り込みする。
//   「iPhone / iCloud の公開カレンダーURL」「Yahoo! の iCal 配信URL」などを貼るだけで、
//    外部の予定が Familink に自動で入ってくる（外部 → Familink の一方向・読み取り専用）。
//
// セキュリティ（SSRF 対策）:
//   - https のみ許可（webcal:// はクライアントで https へ正規化）。
//   - ホストが IP リテラル / localhost / 内部予約レンジはブロック。
//   - 既知のカレンダー提供元ドメインのみ許可（必要に応じて ALLOW_SUFFIX を追加）。
//   - 応答は最大 2MB。内容が VCALENDAR でなければ拒否。
//
// 必要な環境変数: なし（純粋なプロキシ。認証は apikey ヘッダで Supabase 側が実施）。
// デプロイ: supabase functions deploy calendar-import --no-verify-jwt
// クライアント有効化: app-source/familink.html の CAL_IMPORT_URL に
//   'https://<project>.supabase.co/functions/v1/calendar-import' を設定
// ─────────────────────────────────────────────────────────────

const ALLOW_SUFFIX = [
  'calendar.google.com', 'google.com',
  'icloud.com', 'apple.com', 'me.com',
  'yahoo.com', 'yahoo.co.jp', 'yahooapis.jp',
  'outlook.com', 'office365.com', 'live.com', 'microsoft.com',
]
const MAX_BYTES = 2 * 1024 * 1024
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' }

function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase()
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true
  // IP リテラル（v4）
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const p = h.split('.').map(Number)
    if (p[0] === 10) return true
    if (p[0] === 127) return true
    if (p[0] === 0) return true
    if (p[0] === 169 && p[1] === 254) return true            // link-local / metadata
    if (p[0] === 192 && p[1] === 168) return true
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true
    return false // 公開IP直指定は許可しない方針なら true にする。ここでは許可。
  }
  // IPv6 リテラル
  if (h.includes(':')) return true
  return false
}
function hostAllowed(host: string): boolean {
  const h = host.toLowerCase()
  return ALLOW_SUFFIX.some((s) => h === s || h.endsWith('.' + s))
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  const u = new URL(req.url)
  const target = u.searchParams.get('url') || ''
  const bad = (msg: string, code = 400) => new Response(JSON.stringify({ ok: false, error: msg }), { status: code, headers: { ...CORS, 'content-type': 'application/json' } })

  if (!target) return bad('missing url')
  let parsed: URL
  try { parsed = new URL(target.replace(/^webcal:\/\//i, 'https://')) } catch { return bad('invalid url') }
  if (parsed.protocol !== 'https:') return bad('https only')
  if (isBlockedHost(parsed.hostname)) return bad('host not allowed')
  if (!hostAllowed(parsed.hostname)) return bad('provider not allowed (' + parsed.hostname + ')')

  let resp: Response
  try {
    resp = await fetch(parsed.toString(), { headers: { 'user-agent': 'Familink-Calendar/1.0', accept: 'text/calendar, text/plain, */*' }, redirect: 'follow' })
  } catch (e) {
    return bad('fetch failed: ' + (e as Error).message, 502)
  }
  if (!resp.ok) return bad('source returned ' + resp.status, 502)

  const buf = new Uint8Array(await resp.arrayBuffer())
  if (buf.byteLength > MAX_BYTES) return bad('calendar too large', 413)
  const text = new TextDecoder('utf-8').decode(buf)
  if (!/BEGIN:VCALENDAR/i.test(text)) return bad('not a calendar (VCALENDAR not found)', 422)

  return new Response(text, {
    headers: { ...CORS, 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'public, max-age=600' },
  })
})
