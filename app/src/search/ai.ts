import type { WordKey } from '../i18n'

// Calls to the ck-ai server function. The AI keys live there, never on the phone.
// Every call needs a signed-in Chapa Biz account; a phone with no account gets 'ai.signIn'.

/** One product the vision model saw. Same shape as ProductGuess in supabase/functions/ck-ai/logic.ts. */
export type ProductGuess = {
  name: string
  brand: string
  category: string
  size: string
  keywords: string[]
  barcode: string
  count: number
  confidence: number
}

export type VisionResult = { products: ProductGuess[]; blurry: boolean }

export type PriceEstimate = { low: number; high: number; currency: string; sources: string[]; verified: false }

/** A failure the screens can show in the person's language. */
export class AiFailure extends Error {
  key: WordKey
  constructor(key: WordKey) {
    super(key)
    this.key = key
  }
}

const FUNCTION_URL = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/$/, '') + '/functions/v1/ck-ai'
const ANON_KEY = import.meta.env.VITE_SUPABASE_KEY as string | undefined

/** What the HTTP call needs. Tests pass their own `fetch` and token so no server is used. */
export type AiDeps = { fetch: typeof fetch; url: string; apiKey: string; token: () => Promise<string | null> }

export const defaultDeps = (): AiDeps => ({
  fetch: (...args) => fetch(...args),
  url: FUNCTION_URL,
  apiKey: ANON_KEY ?? '',
  // Loaded only when needed, so tests (which pass their own token) never start a server client.
  token: async () => {
    const { supabase } = await import('../supabase')
    return supabase ? ((await supabase.auth.getSession()).data.session?.access_token ?? null) : null
  },
})

const failureFor = (status: number): WordKey =>
  status === 401 ? 'ai.signIn'
  : status === 429 ? 'ai.limit'
  : status === 501 || status === 404 ? 'ai.notSetUp'
  : status === 413 || status === 415 || status === 400 ? 'ai.badFile'
  : 'ai.failed'

/** POSTs JSON to one ck-ai route. Throws AiFailure. */
export async function callAi<T>(route: 'identify' | 'transcribe' | 'estimate', body: unknown, deps: AiDeps = defaultDeps()): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new AiFailure('ai.offline')
  if (!deps.apiKey || !deps.url.startsWith('http')) throw new AiFailure('ai.notSetUp')
  const token = await deps.token()
  if (!token) throw new AiFailure('ai.signIn')
  let res: Response
  try {
    res = await deps.fetch(`${deps.url}/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, apikey: deps.apiKey },
      body: JSON.stringify(body),
    })
  } catch {
    throw new AiFailure('ai.offline')
  }
  if (!res.ok) throw new AiFailure(failureFor(res.status))
  return (await res.json()) as T
}

/** Turns a Blob into plain base64 (no "data:" prefix). */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}
