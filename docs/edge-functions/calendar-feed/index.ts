// Familink 購読カレンダーフィード Edge Function（Supabase / Deno）
// ─────────────────────────────────────────────────────────────
// 役割:
//   GET /calendar-feed?family=<familyId>&token=<feedToken>
//   → その家族の予定(fl_family_data の data_key='events')を iCalendar(.ics) で返す。
//   Apple / Google / Yahoo の「URLで購読」に登録すると、追加した予定が自動で各カレンダーへ反映される（一方向）。
//
// セキュリティ:
//   - 家族ごとの購読トークンを fl_cal_feeds(family_id, token) に保存し、一致した場合のみ返す。
//   - service_role はサーバ内のみ。anon/publishable キーでは本関数の実データは出ない（トークン必須）。
//   - トークンはアプリの「カレンダー連携 > 購読URL」から再発行可能（漏洩時はトークンを変えれば旧URLは無効化）。
//
// 必要な環境変数（Supabase Edge Function シークレット / SUPABASE_* は既定で注入）:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//
// デプロイ: supabase functions deploy calendar-feed --no-verify-jwt
// SQL(テーブル/RLS): docs/CALENDAR-SYNC-SETUP.md（fl_cal_feeds）
// クライアント有効化: app-source/familink.html の CAL_FEED_URL に
//   'https://<project>.supabase.co/functions/v1/calendar-feed' を設定
// ─────────────────────────────────────────────────────────────
import { createClient } from 'npm:@supabase/supabase-js@2'

const SB_URL     = Deno.env.get('SUPABASE_URL')!
const SB_SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } })

type Ev = {
  id: string; title: string; date: string; time?: string; endTime?: string; endDate?: string;
  allDay?: boolean; note?: string; location?: string; member?: string;
  repeat?: string; repeatUnit?: string; repeatInterval?: number; repeatUntil?: string; remind?: string | number;
  updatedAt?: string;
}

const VTIMEZONE = [
  'BEGIN:VTIMEZONE', 'TZID:Asia/Tokyo',
  'BEGIN:STANDARD', 'DTSTART:19700101T000000',
  'TZOFFSETFROM:+0900', 'TZOFFSETTO:+0900', 'TZNAME:JST',
  'END:STANDARD', 'END:VTIMEZONE',
]

function esc(s: unknown): string {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
}
function dcompact(d: string): string { return String(d || '').replace(/-/g, '') }
function tcompact(t: string): string { const p = String(t || '09:00').split(':'); return (p[0] || '09').padStart(2, '0') + (p[1] || '00').padStart(2, '0') + '00' }
function addDays(ds: string, n: number): string {
  const d = new Date(ds + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n)
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0')
}
function rrule(e: Ev): string {
  let base = ''
  switch (e.repeat) {
    case 'daily': base = 'FREQ=DAILY'; break
    case 'weekdays': base = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'; break
    case 'weekly': base = 'FREQ=WEEKLY'; break
    case 'monthly': base = 'FREQ=MONTHLY'; break
    case 'yearly': base = 'FREQ=YEARLY'; break
    case 'custom': {
      const f: Record<string, string> = { day: 'DAILY', week: 'WEEKLY', month: 'MONTHLY', year: 'YEARLY' }
      const ff = f[e.repeatUnit || '']
      if (ff) base = 'FREQ=' + ff + ';INTERVAL=' + (e.repeatInterval || 1)
      break
    }
  }
  if (!base) return ''
  if (e.repeatUntil) base += ';UNTIL=' + dcompact(e.repeatUntil) + 'T235900Z'
  return 'RRULE:' + base
}
function vevent(e: Ev, stamp: string): string[] {
  const L: string[] = []
  const ds = dcompact(e.date)
  L.push('BEGIN:VEVENT')
  L.push('UID:' + (e.id || 'x') + '@familink')
  L.push('DTSTAMP:' + stamp)
  if (e.allDay) {
    const endD = e.endDate && e.endDate >= e.date ? e.endDate : e.date
    L.push('DTSTART;VALUE=DATE:' + ds)
    L.push('DTEND;VALUE=DATE:' + dcompact(addDays(endD, 1)))
  } else {
    const st = tcompact(e.time || '09:00')
    const endDate = e.endDate && e.endDate >= e.date ? e.endDate : e.date
    let endT: string
    if (e.endTime) endT = tcompact(e.endTime)
    else { let hh = parseInt(String(e.time || '09:00').split(':')[0], 10); if (isNaN(hh)) hh = 9; const mm = String(e.time || '09:00').split(':')[1] || '00'; endT = String((hh + 1) % 24).padStart(2, '0') + mm + '00' }
    L.push('DTSTART;TZID=Asia/Tokyo:' + ds + 'T' + st)
    L.push('DTEND;TZID=Asia/Tokyo:' + dcompact(endDate) + 'T' + endT)
  }
  L.push('SUMMARY:' + esc(e.title || '予定'))
  const dp: string[] = []
  if (e.note) dp.push(String(e.note))
  dp.push('（Familink）')
  L.push('DESCRIPTION:' + esc(dp.join('\n')))
  if (e.location) L.push('LOCATION:' + esc(e.location))
  const rr = rrule(e); if (rr) L.push(rr)
  L.push('END:VEVENT')
  return L
}

function buildICS(events: Ev[]): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z'
  let L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Familink//Feed//JP', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Familink', 'X-WR-TIMEZONE:Asia/Tokyo', 'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H']
  L = L.concat(VTIMEZONE)
  for (const e of events) { if (e && e.date) L = L.concat(vevent(e, stamp)) }
  L.push('END:VCALENDAR')
  return L.join('\r\n')
}

Deno.serve(async (req) => {
  const url = new URL(req.url)
  const family = url.searchParams.get('family') || ''
  const token = url.searchParams.get('token') || ''
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type' }
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (!family || !token) return new Response('missing family/token', { status: 400, headers: cors })

  // トークン検証
  const { data: feed, error: fe } = await sb.from('fl_cal_feeds').select('token').eq('family_id', family).maybeSingle()
  if (fe) return new Response('server error', { status: 500, headers: cors })
  if (!feed || feed.token !== token) return new Response('forbidden', { status: 403, headers: cors })

  // 予定を取得（家族の events 行をマージ・id 重複は updatedAt 新しい方）
  const { data: rows, error } = await sb.from('fl_family_data').select('payload,updated_at').eq('family_id', family).eq('data_key', 'events')
  if (error) return new Response('server error', { status: 500, headers: cors })
  const byId = new Map<string, Ev>()
  for (const row of rows ?? []) {
    const evs: Ev[] = Array.isArray(row.payload) ? row.payload : []
    for (const e of evs) {
      if (!e || !e.id) continue
      const prev = byId.get(e.id)
      if (!prev || String(e.updatedAt || '') >= String(prev.updatedAt || '')) byId.set(e.id, e)
    }
  }
  const ics = buildICS([...byId.values()])
  return new Response(ics, {
    headers: {
      ...cors,
      'content-type': 'text/calendar; charset=utf-8',
      'content-disposition': 'inline; filename="familink.ics"',
      'cache-control': 'public, max-age=1800',
    },
  })
})
