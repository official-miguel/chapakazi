import type { Item, VoiceAlias } from '../db'
import { searchItems } from '../search/fuzzy'
import type { SearchHit } from '../search/fuzzy'
import { round3 } from '../stock'
import { readNumber } from './numbers'
import { normalise, UNIT_OF } from './understand'

// Reads a stock delivery from a spoken or typed sentence, on the phone, without AI.
//
//   "50 pieces of Blue Band 250g at 180 each"     -> 50 pcs, Blue Band 250g, KSh 180 each
//   "add 20 kilo sugar buying 120 selling 150"    -> 20 kg, Sugar, buy 120, sell 150
//   "sukari kilo ishirini bei ya kununua mia moja na ishirini"
//                                                 -> 20 kg, Sugar, buy 120
//   "bread 30 for 1500 total"                     -> 30, Bread, KSh 50 each (1,500 in all)
//   "50 blue band at 180, 10 sugar 2kg at 290"    -> two lines
//
// The result is ALWAYS shown in an editable card before anything is saved. `sure` is false
// when the quantity or the product is missing or doubtful, so the card asks for a check.

export type StockLine = {
  heard: string
  qty: number | null
  /** A unit id from units.ts, when one was said ("kilo" -> "kg"). */
  unit?: string
  /** The words left over once numbers and prices are taken out: what the product was called. */
  productText: string
  /** The shop's items that best match productText, best first. */
  matches: SearchHit[]
  /** A price said with a buying word ("buying 120", "bei ya kununua", "nimenunua kwa"). */
  buyCents?: number
  /** A price said with a selling word ("selling 150", "bei ya kuuza", "uza kwa"). */
  sellCents?: number
  /** A price of one said with no buying or selling word ("at 180 each"). The card decides which it is. */
  unitPriceCents?: number
  sure: boolean
}

const set = (list: string) => new Set(list.split(' '))

/** Opening words that only say "I am adding stock". */
const START = set('add added adding restock restocked received receive got delivered delivery stock stoki ongeza weka nimeleta tumeleta nimepokea tumepokea imefika zimefika leta')
/** Words that make the next price the buying price. */
const BUY = set('buying buy bought cost costs cost-price purchase purchased kununua nimenunua tumenunua nunua')
/** Words that make the next price the selling price. */
const SELL = set('selling sell sells sale retail kuuza uza nauza tunauza')
/** Words that make the next number a price. */
const PRICE = set('at for kwa bei price ksh kes sh shillings shilling shilingi bob @')
/** Words after a price that say it is the price of one. */
const EACH = set('each apiece per kila')
const EACH_ONE = set('moja kimoja mmoja one kipande piece')
/** Words around a price that say it is for everything together. */
const TOTAL = set('total jumla all zote yote altogether')
/** Small words that are not part of a product name. */
const FILLER = set('of ya za la wa cha vya the a an and na is ni in to new pieces')

/** Splits "50 blue band at 180, 10 sugar at 290" into one sentence per product. */
export function splitLines(text: string): string[] {
  return text
    .split(/[,;\n]+|\s(?:and then|then|also|halafu|pia|plus)\s/i)
    .map((s) => s.trim())
    .filter(Boolean)
}

type Aliases = Pick<VoiceAlias, 'phrase' | 'target' | 'targetId'>[]

/** Reads one product's line. */
export function parseStockLine(text: string, items: Item[], aliases: Aliases = []): StockLine {
  const words = normalise(text).map((w) => (w === '@' ? 'at' : w))
  const taken = words.map(() => false)
  let qty: number | null = null
  let unit: string | undefined
  let buyCents: number | undefined
  let sellCents: number | undefined
  let unitPriceCents: number | undefined
  let totalCents: number | undefined
  /** The last buying/selling word seen, waiting for its number. */
  let pending: 'buy' | 'sell' | null = null
  let priceWordBefore = false

  for (let i = 0; i < words.length; ) {
    const w = words[i]
    if (START.has(w) && qty === null && i < 2) {
      taken[i++] = true
      continue
    }
    if (BUY.has(w) || SELL.has(w)) {
      pending = BUY.has(w) ? 'buy' : 'sell'
      taken[i++] = true
      continue
    }
    if (PRICE.has(w) || TOTAL.has(w)) {
      priceWordBefore = true
      taken[i++] = true
      continue
    }
    if (UNIT_OF[w] && !/\d/.test(w)) {
      // "kilo ishirini" / "20 kilo": the unit is next to the quantity.
      const next = readNumber(words, i + 1)
      if (next && qty === null && !pending && !priceWordBefore) {
        unit = UNIT_OF[w]
        qty = next.value
        for (let k = i; k < next.end; k++) taken[k] = true
        i = next.end
        continue
      }
      if (UNIT_OF[w] !== 'g' && UNIT_OF[w] !== 'ml') unit ??= UNIT_OF[w]
      taken[i++] = true
      continue
    }

    const num = readNumber(words, i)
    if (!num) {
      i++
      continue
    }
    for (let k = i; k < num.end; k++) taken[k] = true
    let end = num.end
    // "each", "kila moja", "per piece", "total", "jumla" after the number
    let each = false
    let total = false
    while (end < words.length && (EACH.has(words[end]) || EACH_ONE.has(words[end]) || TOTAL.has(words[end]))) {
      if (EACH.has(words[end])) each = true
      if (TOTAL.has(words[end])) total = true
      taken[end++] = true
    }
    const unitAfter = UNIT_OF[words[end]]
    const isPrice = pending !== null || priceWordBefore || each || total || (qty !== null && !unitAfter)

    if (!isPrice && qty !== null) {
      // A second "number + unit" is a size inside the name: "10 sugar 2kg at 290".
      for (let k = i; k < num.end; k++) taken[k] = false
      i = unitAfter ? end + 1 : end
      continue
    }
    if (!isPrice) {
      qty = num.value
      if (unitAfter) {
        // "20 kilo" — but "250 grams" right after a name is part of the name, so keep g/ml out.
        unit = unitAfter
        taken[end++] = true
      }
    } else {
      const cents = Math.round(num.value * 100)
      if (pending === 'buy') buyCents = cents
      else if (pending === 'sell') sellCents = cents
      else if (total) totalCents = cents
      else unitPriceCents = cents
      pending = null
      priceWordBefore = false
    }
    i = end
  }

  // A total for everything becomes a price of one, once the quantity is known.
  if (totalCents !== undefined && unitPriceCents === undefined && qty) {
    unitPriceCents = Math.round(totalCents / qty)
  }

  const productText = words
    .filter((w, i) => !taken[i] && !FILLER.has(w))
    .join(' ')
    .trim()
  const matches = productText ? searchItems(productText, items, aliases, 5) : []
  // Sure only when the quantity is there and one item clearly fits (or nothing fits and a
  // name was said, which makes it a new product the card will offer to create).
  const best = matches[0]
  const clearWinner = best && best.score >= 0.75 && (!matches[1] || best.score - matches[1].score >= 0.1)
  return {
    heard: text,
    qty: qty === null ? null : round3(qty),
    unit,
    productText,
    matches,
    buyCents,
    sellCents,
    unitPriceCents,
    sure: qty !== null && qty > 0 && !!productText && (clearWinner || matches.length === 0),
  }
}

/** Reads a whole sentence, which may name several products. */
export function parseStockPhrase(text: string, items: Item[], aliases: Aliases = []): StockLine[] {
  return splitLines(text)
    .map((line) => parseStockLine(line, items, aliases))
    .filter((line) => line.qty !== null || line.productText)
}
