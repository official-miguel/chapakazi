// CHAPA KAZI (Chapa Biz): plain helpers for the ck-ai server function. No network, no Deno
// APIs, so the app's test runner (vitest) checks them too.

/** Image types the vision model accepts and phones produce. */
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const
/** Audio types browsers record (MediaRecorder) and speech-to-text services accept. */
export const AUDIO_TYPES = ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/x-wav'] as const

/** The phone shrinks photos to ~1024 px (~150 KB); anything far bigger is refused. */
export const MAX_IMAGE_BYTES = 1_500_000
/** About 60 seconds of compressed speech. */
export const MAX_AUDIO_BYTES = 2_000_000

/** Bytes a base64 string decodes to, without decoding it. */
export function base64Bytes(b64: string): number {
  const clean = b64.replace(/\s/g, '')
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.floor((clean.length * 3) / 4) - pad
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/

/** The first bytes of each image type, so a renamed file is caught. */
function looksLike(mime: string, b64: string): boolean {
  const head = b64.slice(0, 16)
  if (mime === 'image/jpeg') return head.startsWith('/9j/')
  if (mime === 'image/png') return head.startsWith('iVBORw0KGgo')
  if (mime === 'image/webp') return head.startsWith('UklGR')
  return true
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string; status: number }

/** Checks an uploaded photo: allowed type, real base64 of that type, not too big. */
export function checkImage(body: unknown): Checked<{ data: string; mime: (typeof IMAGE_TYPES)[number] }> {
  const b = (body ?? {}) as { image?: unknown; mime?: unknown }
  if (typeof b.image !== 'string' || typeof b.mime !== 'string') return { ok: false, error: 'image and mime are required', status: 400 }
  if (!(IMAGE_TYPES as readonly string[]).includes(b.mime)) return { ok: false, error: 'Only JPEG, PNG or WebP photos', status: 415 }
  const data = b.image.replace(/^data:[^,]*,/, '').replace(/\s/g, '')
  if (!data || !B64.test(data) || !looksLike(b.mime, data)) return { ok: false, error: 'Not a valid photo', status: 400 }
  if (base64Bytes(data) > MAX_IMAGE_BYTES) return { ok: false, error: 'Photo too large', status: 413 }
  return { ok: true, value: { data, mime: b.mime as (typeof IMAGE_TYPES)[number] } }
}

/** Checks an uploaded voice recording. */
export function checkAudio(body: unknown): Checked<{ data: string; mime: string; lang: 'en' | 'sw' }> {
  const b = (body ?? {}) as { audio?: unknown; mime?: unknown; lang?: unknown }
  if (typeof b.audio !== 'string' || typeof b.mime !== 'string') return { ok: false, error: 'audio and mime are required', status: 400 }
  const mime = b.mime.split(';')[0].trim()
  if (!(AUDIO_TYPES as readonly string[]).includes(mime)) return { ok: false, error: 'Unsupported audio type', status: 415 }
  const data = b.audio.replace(/^data:[^,]*,/, '').replace(/\s/g, '')
  if (!data || !B64.test(data)) return { ok: false, error: 'Not valid audio', status: 400 }
  if (base64Bytes(data) > MAX_AUDIO_BYTES) return { ok: false, error: 'Recording too long', status: 413 }
  return { ok: true, value: { data, mime, lang: b.lang === 'sw' ? 'sw' : 'en' } }
}

// ---- what the vision model is asked, and what comes back -------------------------------------

/** One product the model sees in the photo. */
export type ProductGuess = {
  name: string
  brand: string
  category: string
  /** Size or variant as printed: "250g", "2kg", "500ml". Empty if not visible. */
  size: string
  keywords: string[]
  /** Digits of a barcode the model could read on the package, or "". */
  barcode: string
  /** How many of this product are visible (for "several products in one photo"). */
  count: number
  /** 0 to 1: how sure the model is about the name. */
  confidence: number
}

export type VisionResult = {
  products: ProductGuess[]
  /** True when the photo is too blurry or dark to read; the app shows a "retake" hint. */
  blurry: boolean
}

/** JSON Schema for structured output, so the reply always has this shape. */
export const VISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['products', 'blurry'],
  properties: {
    blurry: { type: 'boolean' },
    products: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'brand', 'category', 'size', 'keywords', 'barcode', 'count', 'confidence'],
        properties: {
          name: { type: 'string' },
          brand: { type: 'string' },
          category: { type: 'string' },
          size: { type: 'string' },
          keywords: { type: 'array', items: { type: 'string' } },
          barcode: { type: 'string' },
          count: { type: 'integer' },
          confidence: { type: 'number' },
        },
      },
    },
  },
} as const

export const VISION_PROMPT = `You help a small shop in Kenya identify products from a phone photo so they can find them in their stock list.
List each distinct retail product you can see (at most 8), most prominent first.
For each one give:
- name: the product name as a shopkeeper would write it, including size, e.g. "Blue Band 250g", "Kabras Sugar 2kg", "Royco Mchuzi Mix 75g". Use the brand's own product name when it is printed.
- brand, category (e.g. "Spreads", "Sugar", "Cooking oil", "Soap", "Bread"), size (as printed, e.g. "250g", or "" if not visible)
- keywords: 2-6 short words a shopkeeper might type to find it, including Swahili names where common (e.g. "sukari", "unga").
- barcode: the digits of a barcode only if you can clearly read every digit, otherwise "".
- count: how many units of this product are visible.
- confidence: 0 to 1, how sure you are of the exact product and size.
Set blurry to true if the photo is too blurry, dark or far away to read labels.
If there is no retail product in the photo, return an empty products list.
Do not guess prices.`

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')

/** Cleans whatever the model returned into a safe VisionResult. Never throws. */
export function cleanVision(raw: unknown): VisionResult {
  const r = (raw ?? {}) as { products?: unknown; blurry?: unknown }
  const list = Array.isArray(r.products) ? r.products : []
  const products = list
    .slice(0, 8)
    .map((p): ProductGuess => {
      const g = (p ?? {}) as Record<string, unknown>
      const confidence = typeof g.confidence === 'number' && Number.isFinite(g.confidence) ? g.confidence : 0
      const count = typeof g.count === 'number' && Number.isFinite(g.count) ? Math.round(g.count) : 1
      return {
        name: text(g.name, 80),
        brand: text(g.brand, 40),
        category: text(g.category, 40),
        size: text(g.size, 20),
        keywords: (Array.isArray(g.keywords) ? g.keywords : []).map((k) => text(k, 30)).filter(Boolean).slice(0, 6),
        barcode: text(g.barcode, 20).replace(/\D/g, ''),
        count: Math.min(999, Math.max(1, count)),
        confidence: Math.min(1, Math.max(0, confidence)),
      }
    })
    .filter((p) => p.name)
  return { products, blurry: r.blurry === true }
}

/** Takes the first {...} JSON object out of model text (for replies that are not structured). */
export function firstJson(textReply: string): unknown {
  const start = textReply.indexOf('{')
  const end = textReply.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(textReply.slice(start, end + 1))
  } catch {
    return null
  }
}

// ---- web price estimate (feature flag) -------------------------------------------------------

export type PriceEstimate = { low: number; high: number; currency: string; sources: string[] }

export const estimatePrompt = (product: string, currency: string) =>
  `Search the web for the current retail shelf price in Kenya of: "${product.slice(0, 100)}".
Answer with ONLY a JSON object: {"low": number, "high": number, "currency": "${currency}", "sources": ["url", ...]}
low and high are the range of typical retail prices for ONE unit, in ${currency}. Use at most 3 sources.
If you cannot find a reliable price, answer {"low": 0, "high": 0, "currency": "${currency}", "sources": []}.`

/** Cleans a price estimate. Null when it is missing or makes no sense. */
export function cleanEstimate(raw: unknown, currency: string): PriceEstimate | null {
  const r = (raw ?? {}) as Record<string, unknown>
  const low = Number(r.low)
  const high = Number(r.high)
  if (!Number.isFinite(low) || !Number.isFinite(high) || low <= 0 || high < low || high > 10_000_000) return null
  const sources = (Array.isArray(r.sources) ? r.sources : [])
    .filter((s): s is string => typeof s === 'string' && /^https:\/\//.test(s))
    .slice(0, 3)
  return { low: Math.round(low), high: Math.round(high), currency, sources }
}
