import { db } from './db'
import type { Business, PriceChange } from './db'

// Price discovery for a seller who does not know an item's price:
// first what the shop already knows (selling price, last buying price, history),
// then, only if there is no selling price, a suggestion of buying price + the shop's margin.
// A suggestion is only ever shown with a "Use" button; it is never saved on its own.

export const DEFAULT_MARGIN_PCT = 25

export const marginOf = (shop: Pick<Business, 'marginPct'> | null | undefined) =>
  shop?.marginPct !== undefined && shop.marginPct >= 0 && shop.marginPct <= 1000 ? shop.marginPct : DEFAULT_MARGIN_PCT

/**
 * Buying price + margin, rounded UP the way shops price things: to a whole shilling below
 * KSh 50, to KSh 5 up to KSh 1,000, and to KSh 10 above that.
 */
export function suggestPriceCents(costCents: number, marginPct: number): number | null {
  if (!Number.isFinite(costCents) || costCents <= 0) return null
  const raw = (costCents * (100 + Math.max(0, marginPct))) / 100
  const step = raw < 5000 ? 100 : raw <= 100_000 ? 500 : 1000
  return Math.ceil(raw / step - 1e-9) * step
}

export type PriceInfo = {
  sellCents?: number
  /** Owners only. */
  lastBuyCents?: number
  /** Newest first. Workers' phones never hold buying-price history ('buy' rows). */
  history: PriceChange[]
}

/** What the shop knows about an item's price. `owner` decides whether buying prices are read. */
export async function priceInfo(itemId: string, owner: boolean): Promise<PriceInfo> {
  const item = await db.items.get(itemId)
  const cost = owner ? await db.itemCosts.get(itemId) : undefined
  const history = (await db.priceChanges.where('itemId').equals(itemId).toArray())
    .filter((c) => owner || c.kind === 'sell')
    .sort((a, b) => b.at - a.at)
  return { sellCents: item?.priceCents, lastBuyCents: cost?.costCents, history }
}
