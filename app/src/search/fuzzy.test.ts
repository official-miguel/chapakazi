import { describe, expect, it } from 'vitest'
import type { Item } from '../db'
import { editDistance, searchItems, searchTokens, trigramSimilarity } from './fuzzy'

let n = 0
const item = (name: string, extra: Partial<Item> = {}): Item => ({
  id: `i${++n}`,
  businessId: 'b1',
  name,
  unit: 'pcs',
  tracked: true,
  qty: 10,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
})

const catalog = [
  item('Sugar 2kg', { category: 'Groceries', priceCents: 30000 }),
  item('Sugar 1kg', { category: 'Groceries' }),
  item('Blue Band 250g', { brand: 'Upfield', category: 'Spreads', barcode: '6161101560024' }),
  item('Blue Band 500g', { brand: 'Upfield', category: 'Spreads' }),
  item('Bread 400g', { category: 'Bakery' }),
  item('Washing Powder 1kg', { brand: 'Omo' }),
  item('Unga wa Ugali 2kg', { brand: 'Jogoo' }),
  item('Old Soap', { archived: true }),
]
const top = (q: string, aliases = []) => searchItems(q, catalog, aliases)[0]?.item.name

describe('searchTokens', () => {
  it('joins numbers with their units in either order', () => {
    expect(searchTokens('Sugar 2 kilo')).toEqual(['sugar', '2kg'])
    expect(searchTokens('sukari kilo mbili')).toEqual(['sukari', '2kg'])
    expect(searchTokens('Blue Band 250grams')).toEqual(['blue', 'band', '250g'])
    expect(searchTokens('sugar two kilo')).toEqual(['sugar', '2kg'])
  })
})

describe('editDistance and trigramSimilarity', () => {
  it('counts a swap of two letters as one edit', () => {
    expect(editDistance('sugar', 'sguar')).toBe(1)
    expect(editDistance('bread', 'braed')).toBe(1)
    expect(editDistance('sugar', 'salt', 2)).toBe(3)
  })
  it('gives 1 for equal strings and 0 for nothing shared', () => {
    expect(trigramSimilarity('sugar', 'sugar')).toBe(1)
    expect(trigramSimilarity('abc', 'xyz')).toBe(0)
  })
})

describe('searchItems', () => {
  it('finds an exact name first', () => {
    expect(top('Sugar 2kg')).toBe('Sugar 2kg')
  })
  it('tolerates spelling mistakes', () => {
    expect(top('sugr')).toMatch(/^Sugar/)
    expect(top('bluband')).toMatch(/^Blue Band/)
    expect(top('braed')).toBe('Bread 400g')
    expect(top('washng powdr')).toBe('Washing Powder 1kg')
  })
  it('matches words typed together or partly typed', () => {
    expect(top('blueband 250')).toBe('Blue Band 250g')
    expect(top('blu')).toMatch(/^Blue Band/)
  })
  it('understands spoken sizes and the Swahili name', () => {
    expect(top('sugar two kilo')).toBe('Sugar 2kg')
    expect(top('sukari kilo mbili')).toBe('Sugar 2kg')
  })
  it('never mixes up sizes', () => {
    expect(top('blue band 500g')).toBe('Blue Band 500g')
    expect(top('sugar 1kg')).toBe('Sugar 1kg')
  })
  it('matches barcode, brand and category', () => {
    expect(searchItems('6161101560024', catalog)[0]).toMatchObject({ score: 1, via: 'code' })
    expect(top('omo')).toBe('Washing Powder 1kg')
    expect(top('jogoo')).toBe('Unga wa Ugali 2kg')
    expect(top('spreads')).toMatch(/^Blue Band/)
  })
  it('uses words the shop taught', () => {
    const unga = catalog.find((i) => i.name.startsWith('Unga'))!
    const aliases = [{ phrase: 'ugali flour', target: 'item' as const, targetId: unga.id }]
    expect(searchItems('ugali flour', catalog, aliases)[0].item.id).toBe(unga.id)
  })
  it('leaves out archived items and unrelated words', () => {
    expect(searchItems('old soap', catalog).map((h) => h.item.name)).not.toContain('Old Soap')
    expect(searchItems('paracetamol', catalog)).toEqual([])
    expect(searchItems('   ', catalog)).toEqual([])
  })
  it('scores between 0 and 1, best first', () => {
    const hits = searchItems('sugar', catalog)
    expect(hits.length).toBeGreaterThanOrEqual(2)
    for (const h of hits) expect(h.score).toBeGreaterThan(0)
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score)
  })
})
