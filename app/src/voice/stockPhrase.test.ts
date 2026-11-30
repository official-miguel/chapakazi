import { describe, expect, it } from 'vitest'
import type { Item } from '../db'
import { parseStockLine, parseStockPhrase, splitLines } from './stockPhrase'

let n = 0
const item = (name: string, unit = 'pcs'): Item => ({
  id: `s${++n}`,
  businessId: 'b1',
  name,
  unit,
  tracked: true,
  qty: 0,
  createdAt: 0,
  updatedAt: 0,
})
const items = [item('Blue Band 250g'), item('Blue Band 500g'), item('Sugar', 'kg'), item('Sugar 2kg'), item('Bread 400g'), item('Milk 500ml')]
const name = (line: { matches: { item: Item }[] }) => line.matches[0]?.item.name

describe('parseStockLine', () => {
  it('reads the example from the brief', () => {
    const line = parseStockLine('50 pieces of Blue Band 250g at 180 each', items)
    expect(line).toMatchObject({ qty: 50, unit: 'pcs', productText: 'blue band 250g', unitPriceCents: 18000, sure: true })
    expect(name(line)).toBe('Blue Band 250g')
  })

  it('reads buying and selling prices', () => {
    const line = parseStockLine('add 20 kilo sugar buying 120 selling 150', items)
    expect(line).toMatchObject({ qty: 20, unit: 'kg', buyCents: 12000, sellCents: 15000 })
    expect(name(line)).toBe('Sugar')
  })

  it('reads Swahili, with the unit before the number', () => {
    const line = parseStockLine('sukari kilo ishirini bei ya kununua mia moja na ishirini', items)
    expect(line).toMatchObject({ qty: 20, unit: 'kg', buyCents: 12000 })
    expect(name(line)).toBe('Sugar')
  })

  it('reads "kila moja" as the price of one', () => {
    const line = parseStockLine('vipande hamsini vya blue band 500g kwa mia moja themanini kila moja', items)
    expect(line).toMatchObject({ qty: 50, unit: 'pcs', unitPriceCents: 18000 })
    expect(name(line)).toBe('Blue Band 500g')
  })

  it('turns a total into a price of one', () => {
    const line = parseStockLine('bread 30 for 1500 total', items)
    expect(line).toMatchObject({ qty: 30, unitPriceCents: 5000 })
    expect(name(line)).toBe('Bread 400g')
  })

  it('keeps a size inside the name', () => {
    const line = parseStockLine('10 sugar 2kg at 290', items)
    expect(line).toMatchObject({ qty: 10, unitPriceCents: 29000 })
    expect(name(line)).toBe('Sugar 2kg')
  })

  it('accepts "@" and KSh', () => {
    const line = parseStockLine('12 milk 500ml @ ksh 65', items)
    expect(line).toMatchObject({ qty: 12, unitPriceCents: 6500 })
    expect(name(line)).toBe('Milk 500ml')
  })

  it('is not sure without a quantity, and offers a new product when nothing matches', () => {
    expect(parseStockLine('blue band at 180', items)).toMatchObject({ qty: null, sure: false })
    const fresh = parseStockLine('24 Royco cubes at 10', items)
    expect(fresh).toMatchObject({ qty: 24, productText: 'royco cubes', unitPriceCents: 1000, sure: true })
    expect(fresh.matches).toEqual([])
  })

  it('is not sure when two items fit equally', () => {
    expect(parseStockLine('5 blue band', items).sure).toBe(false)
  })
})

describe('parseStockPhrase', () => {
  it('splits several products in one sentence', () => {
    expect(splitLines('50 blue band at 180, 10 sugar at 120 then 5 bread')).toHaveLength(3)
    const lines = parseStockPhrase('50 blue band 250g at 180, 10 kilo sugar at 120', items)
    expect(lines.map((l) => [l.qty, name(l), l.unitPriceCents])).toEqual([
      [50, 'Blue Band 250g', 18000],
      [10, 'Sugar', 12000],
    ])
  })
})
