import { describe, expect, it } from 'vitest'
import { DEFAULT_MARGIN_PCT, marginOf, suggestPriceCents } from './pricing'

describe('suggestPriceCents', () => {
  it('adds the margin and rounds up like a shop', () => {
    expect(suggestPriceCents(15000, 25)).toBe(19000) // 187.50 -> 190
    expect(suggestPriceCents(2000, 25)).toBe(2500) // 25 -> 25
    expect(suggestPriceCents(3300, 20)).toBe(4000) // 39.60 -> 40
    expect(suggestPriceCents(100000, 10)).toBe(110000) // 1,100 -> 1,100
    expect(suggestPriceCents(100100, 10)).toBe(111000) // 1,101.10 -> 1,110
  })
  it('gives nothing without a buying price', () => {
    expect(suggestPriceCents(0, 25)).toBeNull()
    expect(suggestPriceCents(Number.NaN, 25)).toBeNull()
  })
  it('uses 25% unless the shop set its own margin', () => {
    expect(marginOf(undefined)).toBe(DEFAULT_MARGIN_PCT)
    expect(marginOf({ marginPct: 40 })).toBe(40)
    expect(marginOf({ marginPct: -5 })).toBe(DEFAULT_MARGIN_PCT)
  })
})
