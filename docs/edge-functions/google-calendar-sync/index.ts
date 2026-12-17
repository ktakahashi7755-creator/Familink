// Familink Google カレンダー双方向同期 Edge Function（Supabase / Deno）
// ─────────────────────────────────────────────────────────────
// 役割:
//   action:'exchange' … OAuth 認可コード → トークン交換。refresh_token を fl_google_cal に保存。
//   action:'sync'     … 保存済み refresh_token で access_token を更新し、
//                        (1) Familink の予定を Google へ upsert（familink_id で対応付け）
//                        (2) Google 側で追加/更新された予定を Familink 形式で返す（クライアントが LWW マージ）
//   action:'disconnect' … 保存トークンを削除（連携解除）。
//
// セキュリティ（最重要）:
//   - client_secret / refresh_token はサーバのみ。クライアント・リポジトリには絶対に置かない。
//   - refresh_token は fl_google_cal に service_role で保存（RLS で一般公開しない）。
//   - 家族単位(family_id)で1接続。別家族のトークンには到達不可。
//
// 必要な環境変数（Supabase Edge Function シークレット / SUPABASE_* は既定で注入）:
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
//
// デプロイ: supabase functions deploy google-calendar-sync --no-verify-jwt
// SQL(テーブル/RLS): docs/CALENDAR-SYNC-SETUP.md（fl_google_cal）
// クライアント有効化: app-source/familink.html の GOOGLE_CAL_CLIENT_ID に OAuth クライアントIDを設定
// ─────────────────────────────────────────────────────────────
import { createClient } from 'npm:@supabase/supabase-js@2'

const SB_URL     = Deno.env.get('SUPABASE_URL')!
const SB_SERVICE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const G_ID       = Deno.env.get('GOOGLE_CLIENT_ID') ?? ''
const G_SECRET   = Deno.env.get('GOOGLE_CLIENT_SECRET') ?? ''
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } })
const CAL = 'primary'
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type', 'content-type': 'application/json' }

type Ev = {
  id: string; title?: string; date?: string; time?: string; endTime?: string; endDate?: string;
  allDay?: boolean; note?: string; location?: string;
  repeat?: string; repeatUnit?: string; repeatInterval?: number; repeatUntil?: string;
  updatedAt?: string; color?: string; member?: string;
}

function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: CORS }) }
function dcompact(d: string) { return String(d || '').replace(/-/g, '') }
function addDays(ds: string, n: number) { const d = new Date(ds + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0') }
function rruleArr(e: Ev): string[] {
  let base = ''
  switch (e.repeat) {
    case 'daily': base = 'FREQ=DAILY'; break
    case 'weekdays': base = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'; break
    case 'weekly': base = 'FREQ=WEEKLY'; break
    case 'monthly': base = 'FREQ=MONTHLY'; break
    case 'yearly': base = 'FREQ=YEARLY'; break
    case 'custom': { const f: Record<string, string> = { day: 'DAILY', week: 'WEEKLY', month: 'MONTHLY', year: 'YEARLY' }; const ff = f[e.repeatUnit || '']; if (ff) base = 'FREQ=' + ff + ';INTERVAL=' + (e.repeatInterval || 1); break }
  }
  if (!base) return []
  if (e.repeatUntil) base += ';UNTIL=' + dcompact(e.repeatUntil) + 'T235900Z'
  return ['RRULE:' + base]
}

// Familink ev → Google event body
function toGoogle(e: Ev): Record<string, unknown> {
  const body: Record<string, unknown> = {
    summary: e.title || '予定',
    description: (e.note || '') + '\n（Familink）',
    location: e.location || undefined,
    extendedProperties: { private: { familink_id: e.id, familink_updated: e.updatedAt || '' } },
  }
  if (e.allDay) {
    const endD = e.endDate && e.date && e.endDate >= e.date ? e.endDate : (e.date || '')
    body.start = { date: e.date }
    body.end = { date: addDays(endD, 1) }
  } else {
    const t = (e.time || '09:00')
    let endT = e.endTime
    if (!endT) { let hh = parseInt(t.split(':')[0], 10); if (isNaN(hh)) hh = 9; endT = String((hh + 1) % 24).padStart(2, '0') + ':' + (t.split(':')[1] || '00') }
    const endDate = e.endDate && e.date && e.endDate >= e.date ? e.endDate : (e.date || '')
    body.start = { dateTime: (e.date || '') + 'T' + t + ':00', timeZone: 'Asia/Tokyo' }
    body.end = { dateTime: endDate + 'T' + endT + ':00', timeZone: 'Asia/Tokyo' }
  }
  const rr = rruleArr(e); if (rr.length) body.recurrence = rr
  return body
}

// Google event → Familink ev（familink 由来は familink_id を保持して往復ズレを防ぐ）
function fromGoogle(g: Record<string, any>): Ev | null {
  if (!g || g.status === 'cancelled') return null
  const fid = g.extendedProperties?.private?.familink_id
  const start = g.start || {}, end = g.end || {}
  const allDay = !!start.date
  let date = '', time = '', endTime = '', endDate = ''
  if (allDay) {
    date = start.date
    if (end.date) endDate = addDays(end.date, -1)
  } else if (start.dateTime) {
    const sd = new Date(start.dateTime)
    // JST 表示に変換
    const j = new Date(sd.getTime() + 9 * 3600000)
    date = j.getUTCFullYear() + '-' + String(j.getUTCMonth() + 1).padStart(2, '0') + '-' + String(j.getUTCDate()).padStart(2, '0')
    time = String(j.getUTCHours()).padStart(2, '0') + ':' + String(j.getUTCMinutes()).padStart(2, '0')
    if (end.dateTime) { const ej = new Date(new Date(end.dateTime).getTime() + 9 * 3600000); endTime = String(ej.getUTCHours()).padStart(2, '0') + ':' + String(ej.getUTCMinutes()).padStart(2, '0') }
  }
  if (!date) return null
  return {
    id: fid || ('g_' + g.id),
    title: g.summary || '(無題)',
    date, time, endTime, endDate, allDay,
    note: (g.description || '').replace(/\n?（Familink）\s*$/, ''),
    location: g.location || '',
    color: '#0A84FF', member: '',
    updatedAt: g.updated || new Date().toISOString(),
    // @ts-ignore 付加情報
    externalProvider: 'google', externalId: g.id, source: 'google',
  } as Ev
}

async function getAccessToken(refresh: string): Promise<string> {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: G_ID, client_secret: G_SECRET, refresh_token: refresh, grant_type: 'refresh_token' }),
  })
  const j = await r.json()
  if (!r.ok || !j.access_token) throw new Error('refresh failed: ' + (j.error || r.status))
  return j.access_token
}

async function handleExchange(code: string, redirect: string, family: string) {
  if (!G_ID || !G_SECRET) return json({ ok: false, error: 'server not configured' }, 500)
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: G_ID, client_secret: G_SECRET, redirect_uri: redirect, grant_type: 'authorization_code' }),
  })
  const j = await r.json()
  if (!r.ok || !j.refresh_token) return json({ ok: false, error: 'exchange failed: ' + (j.error || 'no refresh_token (consentでofflineを許可してください)') }, 400)
  const { error } = await sb.from('fl_google_cal').upsert({ family_id: family, refresh_token: j.refresh_token, calendar_id: CAL, updated_at: new Date().toISOString() })
  if (error) return json({ ok: false, error: error.message }, 500)
  return json({ ok: true, calendarId: CAL })
}

async function handleSync(family: string, since: string, events: Ev[]) {
  const { data: conn, error } = await sb.from('fl_google_cal').select('refresh_token,calendar_id').eq('family_id', family).maybeSingle()
  if (error) return json({ ok: false, error: error.message }, 500)
  if (!conn?.refresh_token) return json({ ok: false, error: 'not connected' }, 400)
  let access: string
  try { access = await getAccessToken(conn.refresh_token) } catch (e) { return json({ ok: false, error: (e as Error).message }, 400) }
  const base = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(conn.calendar_id || CAL) + '/events'
  const H = { authorization: 'Bearer ' + access, 'content-type': 'application/json' }

  // (1) Push: Familink → Google（familink_id で既存検索 → PATCH / 無ければ INSERT）
  let pushed = 0
  for (const e of (events || [])) {
    if (!e || !e.id || !e.date) continue
    try {
      const q = base + '?privateExtendedProperty=' + encodeURIComponent('familink_id=' + e.id) + '&showDeleted=false&maxResults=1'
      const fr = await fetch(q, { headers: H }); const fj = await fr.json()
      const existing = (fj.items || [])[0]
      const body = JSON.stringify(toGoogle(e))
      if (existing) {
        // 更新時刻が同じならスキップ（無駄な往復を防ぐ）
        const gu = existing.extendedProperties?.private?.familink_updated || ''
        if (gu && e.updatedAt && gu === e.updatedAt) continue
        await fetch(base + '/' + encodeURIComponent(existing.id), { method: 'PATCH', headers: H, body })
      } else {
        await fetch(base, { method: 'POST', headers: H, body })
      }
      pushed++
    } catch (_) { /* 個別失敗はスキップ */ }
  }

  // (2) Pull: Google → Familink（更新のあったものを取得）
  const params = new URLSearchParams({ singleEvents: 'false', showDeleted: 'false', maxResults: '2500', orderBy: 'updated' })
  if (since) params.set('updatedMin', since)
  const pr = await fetch(base + '?' + params.toString(), { headers: H })
  const pj = await pr.json()
  const out: Ev[] = []
  for (const g of (pj.items || [])) {
    const ev = fromGoogle(g)
    if (ev) out.push(ev)
  }
  return json({ ok: true, pushed, events: out })
}

async function handleDisconnect(family: string) {
  await sb.from('fl_google_cal').delete().eq('family_id', family)
  return json({ ok: true })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  try {
    const body = await req.json().catch(() => ({})) as Record<string, any>
    const action = body.action || ''
    const family = String(body.familyId || '')
    if (!family) return json({ ok: false, error: 'missing familyId' }, 400)
    if (action === 'exchange') return await handleExchange(String(body.code || ''), String(body.redirect_uri || ''), family)
    if (action === 'sync') return await handleSync(family, String(body.since || ''), body.events || [])
    if (action === 'disconnect') return await handleDisconnect(family)
    return json({ ok: false, error: 'unknown action' }, 400)
  } catch (e) {
    return json({ ok: false, error: (e as Error).message }, 500)
  }
})
