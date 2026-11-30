// CHAPA KAZI (Chapa Biz): the only place the app's AI keys are used. Phones never see a key.
//
//   POST .../ck-ai/identify    (signed-in owner or worker) {image: base64, mime}
//        Asks a vision model what products are in the photo. Returns {products[], blurry}.
//        The photo is passed straight to the model and NOT stored anywhere.
//   POST .../ck-ai/transcribe  (signed-in) {audio: base64, mime, lang: 'en'|'sw'}
//        Speech-to-text for browsers without their own speech recognition. Returns {text}.
//   POST .../ck-ai/estimate    (signed-in owner, only if WEB_PRICE_ESTIMATE=on) {product}
//        A web price RANGE for an item not in the shop. Returns {low, high, currency, sources}.
//        The app labels it "estimate, not verified" and never saves it on its own.
//
// Every route: Chapa Biz login required (app_metadata.app = 'chapa_kazi'), a per-login daily
// cap (ck_ai_usage), and input checks (type, size). verify_jwt is ON for this function.
//
// Function secrets (supabase secrets set ...):
//   VISION_PROVIDER   'anthropic' (default) or 'gemini'
//   VISION_API_KEY    key for that provider. If unset, the Gemini key saved in Super admin
//                     (Vault 'ck_gemini_api_key') is used with provider 'gemini'.
//   VISION_MODEL      optional model override
//   STT_PROVIDER      'openai' (Whisper) or 'gemini'. Default: 'openai' if STT_API_KEY is set.
//   STT_API_KEY       key for OpenAI Whisper
//   WEB_PRICE_ESTIMATE  'on' to allow /estimate (off by default)
//   AI_CAP_IDENTIFY / AI_CAP_TRANSCRIBE / AI_CAP_ESTIMATE  daily calls per login (60 / 100 / 20)
import Anthropic from 'npm:@anthropic-ai/sdk@1'
import { createClient } from 'npm:@supabase/supabase-js@2'
import {
  checkAudio, checkImage, cleanEstimate, cleanVision, estimatePrompt, firstJson, VISION_PROMPT, VISION_SCHEMA,
  type VisionResult,
} from './logic.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const env = (name: string) => Deno.env.get(name) ?? ''
const admin = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false },
})

type Caller = { uid: string; worker: boolean }

/** The signed-in Chapa Biz login, or null. */
async function caller(req: Request): Promise<Caller | null> {
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!jwt) return null
  const { data, error } = await admin.auth.getUser(jwt)
  const user = data?.user
  if (error || !user || user.app_metadata?.app !== 'chapa_kazi') return null
  return { uid: user.id, worker: (user.email ?? '').endsWith('@workers.chapakazi.invalid') }
}

const CAPS = { identify: 60, transcribe: 100, estimate: 20 } as const

/** Counts this call against today's cap. False when the cap is used up. */
async function take(uid: string, kind: keyof typeof CAPS): Promise<boolean> {
  const cap = Number(env(`AI_CAP_${kind.toUpperCase()}`)) || CAPS[kind]
  const { data, error } = await admin.rpc('ck_internal_ai_take', { p_user: uid, p_kind: kind, p_cap: cap })
  return !error && typeof data === 'number' && data >= 0
}

type Provider = { name: 'anthropic' | 'gemini'; key: string; model: string }

async function visionProvider(): Promise<Provider | null> {
  const key = env('VISION_API_KEY')
  if (key) {
    const name = env('VISION_PROVIDER') === 'gemini' ? 'gemini' : 'anthropic'
    return { name, key, model: env('VISION_MODEL') || (name === 'gemini' ? 'gemini-2.5-flash' : 'claude-opus-5-5') }
  }
  const { data } = await admin.rpc('ck_internal_ai_key')
  if (typeof data === 'string' && data) return { name: 'gemini', key: data, model: env('VISION_MODEL') || 'gemini-2.5-flash' }
  return null
}

// ---- Claude --------------------------------------------------------------------------------

async function claudeVision(p: Provider, data: string, mime: 'image/jpeg' | 'image/png' | 'image/webp'): Promise<VisionResult> {
  const client = new Anthropic({ apiKey: p.key })
  const res = await client.beta.messages.create({
    model: p.model,
    max_tokens: 4000,
    // Low effort: reading a label is a quick look, and it keeps the cost per photo down.
    output_config: { effort: 'low', format: { type: 'json_schema', schema: VISION_SCHEMA } },
    // If the model declines, the API retries on a fallback model in the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mime, data } },
          { type: 'text', text: VISION_PROMPT },
        ],
      },
    ],
  })
  if (res.stop_reason === 'refusal') return { products: [], blurry: false }
  const textOut = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  return cleanVision(firstJson(textOut))
}

async function claudeEstimate(p: Provider, product: string, currency: string): Promise<unknown> {
  const client = new Anthropic({ apiKey: p.key })
  const res = await client.messages.create({
    model: p.model,
    max_tokens: 8000,
    output_config: { effort: 'low' },
    tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3, user_location: { type: 'approximate', country: 'KE' } }],
    messages: [{ role: 'user', content: estimatePrompt(product, currency) }],
  })
  if (res.stop_reason === 'refusal') return null
  const texts = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : []))
  return firstJson(texts[texts.length - 1] ?? '')
}

// ---- Gemini (REST) -------------------------------------------------------------------------

async function gemini(p: Provider, parts: unknown[], extra: Record<string, unknown> = {}): Promise<string> {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(p.model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.key },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], ...extra }),
    },
  )
  if (!res.ok) throw new Error(`gemini ${res.status}`)
  const body = await res.json()
  return (body?.candidates?.[0]?.content?.parts ?? []).map((x: { text?: string }) => x.text ?? '').join('')
}

const geminiVision = async (p: Provider, data: string, mime: string) =>
  cleanVision(
    firstJson(
      await gemini(p, [{ inline_data: { mime_type: mime, data } }, { text: VISION_PROMPT }], {
        generationConfig: { responseMimeType: 'application/json' },
      }),
    ),
  )

// ---- routes --------------------------------------------------------------------------------

async function identify(req: Request, who: Caller): Promise<Response> {
  const checked = checkImage(await req.json().catch(() => null))
  if (!checked.ok) return reply({ error: checked.error }, checked.status)
  const p = await visionProvider()
  if (!p) return reply({ error: 'Image search is not set up yet' }, 501)
  if (!(await take(who.uid, 'identify'))) return reply({ error: 'Daily limit reached' }, 429)
  try {
    const { data, mime } = checked.value
    const result = p.name === 'anthropic' ? await claudeVision(p, data, mime) : await geminiVision(p, data, mime)
    return reply(result)
  } catch (error) {
    console.warn('[ck-ai] identify failed', error instanceof Error ? error.message : error)
    return reply({ error: 'The image service did not answer. Try again.' }, 502)
  }
}

async function transcribe(req: Request, who: Caller): Promise<Response> {
  const checked = checkAudio(await req.json().catch(() => null))
  if (!checked.ok) return reply({ error: checked.error }, checked.status)
  const sttKey = env('STT_API_KEY')
  const providerName = env('STT_PROVIDER') || (sttKey ? 'openai' : 'gemini')
  const vision = providerName === 'gemini' ? await visionProvider() : null
  if (providerName === 'openai' ? !sttKey : vision?.name !== 'gemini') {
    return reply({ error: 'Voice backup is not set up yet' }, 501)
  }
  if (!(await take(who.uid, 'transcribe'))) return reply({ error: 'Daily limit reached' }, 429)
  const { data, mime, lang } = checked.value
  try {
    if (providerName === 'openai') {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
      const form = new FormData()
      form.append('file', new Blob([bytes], { type: mime }), `speech.${mime.split('/')[1]}`)
      form.append('model', env('STT_MODEL') || 'whisper-1')
      form.append('language', lang)
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${sttKey}` },
        body: form,
      })
      if (!res.ok) throw new Error(`stt ${res.status}`)
      const body = await res.json()
      return reply({ text: String(body.text ?? '').slice(0, 500) })
    }
    const said = await gemini(vision!, [
      { inline_data: { mime_type: mime, data } },
      { text: `Write down exactly what is said (${lang === 'sw' ? 'Swahili or Sheng' : 'English'}, may mix both). Write numbers as digits. Reply with the words only.` },
    ])
    return reply({ text: said.trim().slice(0, 500) })
  } catch (error) {
    console.warn('[ck-ai] transcribe failed', error instanceof Error ? error.message : error)
    return reply({ error: 'Voice service did not answer. Try again, or type.' }, 502)
  }
}

async function estimate(req: Request, who: Caller): Promise<Response> {
  if (env('WEB_PRICE_ESTIMATE') !== 'on') return reply({ error: 'Web price estimate is turned off' }, 404)
  // Workers do not set prices for new products; the owner does.
  if (who.worker) return reply({ error: 'Owners only' }, 403)
  const body = (await req.json().catch(() => null)) as { product?: unknown; currency?: unknown } | null
  const product = typeof body?.product === 'string' ? body.product.replace(/\s+/g, ' ').trim() : ''
  const currency = typeof body?.currency === 'string' && /^[A-Z]{3}$/.test(body.currency) ? body.currency : 'KES'
  if (product.length < 2 || product.length > 100) return reply({ error: 'Name the product (2-100 letters)' }, 400)
  const p = await visionProvider()
  if (!p) return reply({ error: 'Price estimate is not set up yet' }, 501)
  if (!(await take(who.uid, 'estimate'))) return reply({ error: 'Daily limit reached' }, 429)
  try {
    const raw =
      p.name === 'anthropic'
        ? await claudeEstimate(p, product, currency)
        : firstJson(await gemini(p, [{ text: estimatePrompt(product, currency) }], { tools: [{ google_search: {} }] }))
    const found = cleanEstimate(raw, currency)
    return found ? reply({ ...found, verified: false }) : reply({ error: 'No reliable price found' }, 404)
  } catch (error) {
    console.warn('[ck-ai] estimate failed', error instanceof Error ? error.message : error)
    return reply({ error: 'Price search did not answer. Try again.' }, 502)
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors })
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405)
  const who = await caller(req)
  if (!who) return reply({ error: 'Sign in first' }, 401)
  const route = new URL(req.url).pathname.split('/').pop()
  if (route === 'identify') return identify(req, who)
  if (route === 'transcribe') return transcribe(req, who)
  if (route === 'estimate') return estimate(req, who)
  return reply({ error: 'Not found' }, 404)
})
