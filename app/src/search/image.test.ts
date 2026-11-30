import { describe, expect, it, vi } from 'vitest'
import type { Item } from '../db'
import { AiFailure } from './ai'
import type { AiDeps } from './ai'
import { identifyPhoto, LOW_CONFIDENCE, matchGuess, sharpnessOf } from './image'

// Integration test for the image-to-match flow: photo -> (barcode) -> vision API -> catalog match.
// The vision API is mocked at the HTTP level: `fetch` answers exactly as the ck-ai function would.

let n = 0
const item = (name: string, extra: Partial<Item> = {}): Item => ({
  id: `p${++n}`,
  businessId: 'b1',
  name,
  unit: 'pcs',
  tracked: true,
  qty: 5,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
})
const catalog = [
  item('Blue Band 250g', { brand: 'Upfield', barcode: '6161101560024' }),
  item('Blue Band 500g', { brand: 'Upfield' }),
  item('Kabras Sugar 2kg', { category: 'Sugar' }),
  item('Royco Mchuzi Mix 75g'),
  item('Omo 500g', { category: 'Washing powder' }),
]
const photo = { base64: '/9j/AAAA', mime: 'image/jpeg' as const }

/** A pretend ck-ai server. Records what the app sent. */
function mockServer(answer: unknown, status = 200) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify(answer), { status, headers: { 'Content-Type': 'application/json' } }),
  )
  const deps: AiDeps = { fetch: fetch as unknown as typeof globalThis.fetch, url: 'https://x.supabase.co/functions/v1/ck-ai', apiKey: 'anon', token: async () => 'jwt' }
  return { fetch, deps }
}

const guess = (over: Record<string, unknown>) => ({ name: '', brand: '', category: '', size: '', keywords: [], barcode: '', count: 1, confidence: 0.9, ...over })

describe('identifyPhoto (mocked vision API)', () => {
  it('sends the photo to /identify with the login and ranks catalog matches', async () => {
    const { fetch, deps } = mockServer({
      blurry: false,
      products: [guess({ name: 'Blue Band Original 250g', brand: 'Blue Band', size: '250g', keywords: ['margarine'], confidence: 0.92 })],
    })
    const result = await identifyPhoto(photo, [], catalog, [], deps)

    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://x.supabase.co/functions/v1/ck-ai/identify')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer jwt', apikey: 'anon' })
    expect(JSON.parse(String(init?.body))).toEqual({ image: '/9j/AAAA', mime: 'image/jpeg' })

    expect(result.via).toBe('vision')
    const top = result.products[0].matches
    expect(top[0].item.name).toBe('Blue Band 250g')
    expect(top[0].confidence).toBeGreaterThanOrEqual(LOW_CONFIDENCE)
    // The other size is offered too, but lower: sizes never tie.
    const other = top.find((m) => m.item.name === 'Blue Band 500g')
    expect(other === undefined || other.confidence < top[0].confidence).toBe(true)
    expect(top.length).toBeLessThanOrEqual(5)
  })

  it('uses a barcode read on the phone and skips the AI call', async () => {
    const { fetch, deps } = mockServer({})
    const result = await identifyPhoto(photo, ['6161101560024'], catalog, [], deps)
    expect(fetch).not.toHaveBeenCalled()
    expect(result.via).toBe('barcode')
    expect(result.products[0].matches).toEqual([{ item: catalog[0], confidence: 1 }])
  })

  it('handles several products in one photo, and one that is not in the shop', async () => {
    const { deps } = mockServer({
      blurry: false,
      products: [
        guess({ name: 'Kabras Sugar 2kg', brand: 'Kabras', size: '2kg', keywords: ['sukari'], count: 4 }),
        guess({ name: 'Royco Mchuzi Mix 75g', brand: 'Royco', size: '75g', count: 10, confidence: 0.8 }),
        guess({ name: 'Ketepa Pride Tea 100g', brand: 'Ketepa', size: '100g', keywords: ['chai'], count: 2 }),
      ],
    })
    const result = await identifyPhoto(photo, ['5000000000001'], catalog, [], deps)
    expect(result.products.map((p) => p.matches[0]?.item.name)).toEqual(['Kabras Sugar 2kg', 'Royco Mchuzi Mix 75g', undefined])
    expect(result.products[0].guess.count).toBe(4)
    // The code read on the phone was not in the shop: it is passed on for the new product form.
    expect(result.unknownCode).toBe('5000000000001')
  })

  it('passes on "blurry" so the app can ask for a retake', async () => {
    const { deps } = mockServer({ blurry: true, products: [] })
    expect(await identifyPhoto(photo, [], catalog, [], deps)).toMatchObject({ blurry: true, products: [] })
  })

  it('turns server errors into messages the seller can act on', async () => {
    await expect(identifyPhoto(photo, [], catalog, [], mockServer({ error: 'x' }, 429).deps)).rejects.toEqual(new AiFailure('ai.limit'))
    await expect(identifyPhoto(photo, [], catalog, [], mockServer({ error: 'x' }, 501).deps)).rejects.toEqual(new AiFailure('ai.notSetUp'))
    const noLogin = { ...mockServer({}).deps, token: async () => null }
    await expect(identifyPhoto(photo, [], catalog, [], noLogin)).rejects.toEqual(new AiFailure('ai.signIn'))
  })
})

describe('matchGuess', () => {
  it('trusts a shaky guess less', () => {
    const sure = matchGuess(guess({ name: 'Omo 500g', confidence: 1 }), catalog)[0].confidence
    const unsure = matchGuess(guess({ name: 'Omo 500g', confidence: 0.2 }), catalog)[0].confidence
    expect(sure).toBeGreaterThan(unsure)
    expect(unsure).toBeLessThan(LOW_CONFIDENCE + 0.2)
  })
  it('survives regex characters in a brand', () => {
    expect(() => matchGuess(guess({ name: 'A+ (Soap)', brand: 'A+ (' }), catalog)).not.toThrow()
  })
})

describe('sharpnessOf', () => {
  it('scores a sharp checkerboard far above a flat grey', () => {
    const w = 32
    const flat = new Array(w * w).fill(128)
    const sharp = Array.from({ length: w * w }, (_, i) => ((i % w) + Math.floor(i / w)) % 2 ? 255 : 0)
    expect(sharpnessOf(flat, w, w)).toBe(0)
    expect(sharpnessOf(sharp, w, w)).toBeGreaterThan(1000)
  })
})
