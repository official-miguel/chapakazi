import type { Item, VoiceAlias } from '../db'
import { sameGoods, UNIT_OF } from '../voice/understand'

// Finds the shop's items from whatever the seller types or says, even with spelling mistakes.
// It runs on the phone over the phone's own copy of the items, so it works with no internet
// and costs nothing. (A server index such as pg_trgm would need a round trip for every key.)
//
//   "sugr"            -> Sugar 2kg          (one letter missing)
//   "sukari"          -> Sugar 2kg          (Swahili name of the same thing)
//   "sugar two kilo"  -> Sugar 2kg          (spoken numbers and units)
//   "blueband"        -> Blue Band 250g     (words run together)
//   "6161101560024"   -> the item with that barcode
//   "omo"             -> Washing Powder     (a nickname the shop taught the voice feature)

export type SearchHit = {
  item: Item
  /** 0 to 1. 1 means an exact barcode/SKU match or the whole name typed exactly. */
  score: number
  /** What matched, for showing why a result is there. */
  via: 'code' | 'name' | 'alias' | 'detail'
}

/** Spoken small numbers, so "two kilo" can match "2kg". */
const NUMBER_WORDS: Record<string, string> = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  moja: '1', mbili: '2', tatu: '3', nne: '4', tano: '5', sita: '6', saba: '7', nane: '8', tisa: '9', kumi: '10',
  half: '0.5', nusu: '0.5', robo: '0.25', quarter: '0.25',
}

/** Words that never help tell items apart. */
const NOISE = new Set(['of', 'the', 'a', 'an', 'ya', 'za', 'la', 'wa', 'cha', 'vya', 'and', 'na', 'for', 'kwa'])

/**
 * Lower case, no accents or punctuation, numbers and units joined ("2 kilo" -> "2kg").
 * Used on both the query and the item names, so they are compared the same way.
 */
export function searchTokens(text: string): string[] {
  const raw = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/(\d),(?=\d{3})/g, '$1')
    .replace(/[^\p{L}\p{N}.\s]/gu, ' ')
    .replace(/\.(?!\d)/g, ' ')
    // "250grams" -> "250 grams" so the unit word can be read on its own, then joined again below
    .replace(/(\d)(?=\p{L})/gu, '$1 ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => NUMBER_WORDS[w] ?? w)

  const out: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const word = raw[i]
    const unit = UNIT_OF[raw[i + 1]]
    if (/^\d+(\.\d+)?$/.test(word) && unit) {
      out.push(word + unit)
      i++
    } else if (UNIT_OF[word] && /^\d+(\.\d+)?$/.test(raw[i + 1] ?? '')) {
      // Swahili order: "kilo mbili" = "2kg"
      out.push(raw[i + 1] + UNIT_OF[word])
      i++
    } else if (UNIT_OF[word] && /^\d/.test(out[out.length - 1] ?? '') && !/\p{L}$/u.test(out[out.length - 1])) {
      out[out.length - 1] += UNIT_OF[word]
    } else if (!NOISE.has(word)) {
      out.push(word)
    }
  }
  return out
}

/** Edits needed to turn a into b (letters added, removed, changed, or two swapped). */
export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  const prev2: number[] = new Array(b.length + 1).fill(0)
  let prev: number[] = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1)
      cur.push(v)
      rowMin = Math.min(rowMin, v)
    }
    if (rowMin > max) return max + 1
    prev2.splice(0, prev2.length, ...prev)
    prev = cur
  }
  return prev[b.length]
}

function trigrams(text: string): Set<string> {
  const padded = `  ${text} `
  const set = new Set<string>()
  for (let i = 0; i + 3 <= padded.length; i++) set.add(padded.slice(i, i + 3))
  return set
}

/** How alike two strings are by their 3-letter pieces (the same idea as Postgres pg_trgm). 0 to 1. */
export function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  const ta = trigrams(a)
  const tb = trigrams(b)
  let shared = 0
  for (const t of ta) if (tb.has(t)) shared++
  return shared / (ta.size + tb.size - shared)
}

/** How well one typed word matches one word of an item. 0 to 1. */
export function wordScore(q: string, w: string): number {
  if (q === w) return 1
  // Typing is usually the start of a word: "sug" -> "sugar". Short starts count less.
  if (w.startsWith(q)) return q.length >= 3 ? 0.92 : q.length === 2 ? 0.7 : 0.5
  if (sameGoods(q, w) || sameGoods(q.replace(/s$/, ''), w.replace(/s$/, ''))) return 0.9
  if (q.replace(/s$/, '') === w.replace(/s$/, '')) return 0.95
  // Numbers (and sizes like 2kg / 250g) must match exactly: 2kg is not 5kg.
  if (/\d/.test(q) || /\d/.test(w)) return 0
  if (q.length >= 4) {
    const d = editDistance(q, w, 2)
    if (d === 1) return 0.8
    if (d === 2 && q.length >= 6) return 0.65
    // A typo inside what is being typed: "sugr" is the start of "sugar".
    if (q.length < w.length && editDistance(q, w.slice(0, q.length + 1), 1) <= 1) return 0.72
  }
  const sim = trigramSimilarity(q, w)
  return sim >= 0.35 ? sim * 0.7 : 0
}

type Field = { words: string[]; joined: string; weight: number; via: SearchHit['via'] }

function fieldsOf(item: Item, aliases: string[]): Field[] {
  const make = (text: string | undefined, weight: number, via: SearchHit['via']): Field | null => {
    if (!text) return null
    const words = searchTokens(text)
    return words.length ? { words, joined: words.join(''), weight, via } : null
  }
  return [
    make(item.name, 1, 'name'),
    ...aliases.map((a) => make(a, 1, 'alias')),
    make(item.brand, 0.85, 'detail'),
    make(item.category, 0.7, 'detail'),
  ].filter((f): f is Field => f !== null)
}

/** Digits only, for barcodes and SKUs typed or scanned with spaces. */
const codeOf = (text: string | undefined) => (text ?? '').toLowerCase().replace(/[\s-]/g, '')

/** Scores one item against the query. 0 means "not a match". */
export function scoreItem(query: string, item: Item, aliases: string[] = []): { score: number; via: SearchHit['via'] } {
  const code = codeOf(query)
  if (code.length >= 3 && (code === codeOf(item.barcode) || code === codeOf(item.sku))) return { score: 1, via: 'code' }

  const q = searchTokens(query)
  if (q.length === 0) return { score: 0, via: 'name' }
  const qJoined = q.join('')
  let best = { score: 0, via: 'name' as SearchHit['via'] }

  // Words from any field can answer each query word ("blue band margarine" may use the
  // category for the last word), but the name counts most.
  const fields = fieldsOf(item, aliases)
  let total = 0
  let bestVia: SearchHit['via'] = 'name'
  let bestFieldScore = 0
  for (const word of q) {
    let wordBest = 0
    for (const f of fields) {
      for (const w of f.words) {
        const s = wordScore(word, w) * f.weight
        if (s > wordBest) wordBest = s
        if (s > bestFieldScore) {
          bestFieldScore = s
          bestVia = f.via
        }
      }
    }
    total += wordBest
  }
  // Every query word should match something: one unmatched word out of three costs a third.
  const tokenScore = total / q.length
  if (tokenScore > best.score) best = { score: tokenScore, via: bestVia }

  // Words run together or split differently: "blueband" vs "Blue Band".
  for (const f of fields) {
    const sim = trigramSimilarity(qJoined, f.joined)
    // ...including a typo in the joined words: "bluband" is one letter from "blueband" + size.
    const nearStart =
      qJoined.length >= 5 && editDistance(qJoined, f.joined.slice(0, qJoined.length + 1), 1) <= 1
    const s =
      (f.joined.startsWith(qJoined) && qJoined.length >= 4 ? 0.9 : nearStart ? Math.max(0.78, sim * 0.9) : sim * 0.9) *
      f.weight
    if (s > best.score) best = { score: s, via: f.via }
  }
  // The name typed exactly, or the start of it.
  const name = fields.find((f) => f.via === 'name')
  if (name && name.joined === qJoined) best = { score: 1, via: 'name' }
  return { score: Math.min(1, Math.round(best.score * 1000) / 1000), via: best.via }
}

/** Below this a result is more likely noise than the item the seller meant. */
export const MIN_SCORE = 0.45

/**
 * The best matches for a query, best first. Archived items are left out.
 * `aliases` are the shop's taught words (VoiceAlias rows with target 'item').
 */
export function searchItems(
  query: string,
  items: Item[],
  aliases: Pick<VoiceAlias, 'phrase' | 'target' | 'targetId'>[] = [],
  limit = 8,
  minScore = MIN_SCORE,
): SearchHit[] {
  if (!query.trim()) return []
  const byItem = new Map<string, string[]>()
  for (const a of aliases) {
    if (a.target !== 'item') continue
    byItem.set(a.targetId, [...(byItem.get(a.targetId) ?? []), a.phrase])
  }
  const hits: SearchHit[] = []
  for (const item of items) {
    if (item.archived) continue
    const { score, via } = scoreItem(query, item, byItem.get(item.id))
    if (score >= minScore) hits.push({ item, score, via })
  }
  // Ties: items in stock first, then the shorter (more exact) name, then A to Z.
  return hits
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.item.qty > 0) - Number(a.item.qty > 0) ||
        a.item.name.length - b.item.name.length ||
        a.item.name.localeCompare(b.item.name),
    )
    .slice(0, limit)
}
