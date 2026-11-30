import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db'
import type { Item, VoiceAlias } from '../db'

export type Catalog = {
  items: Item[]
  aliases: VoiceAlias[]
  /** Item id -> small photo (data: URL). */
  thumbs: Map<string, string>
}

/** The items of the given shops, the words those shops taught, and the items' photos. Live. */
export function useCatalog(shopIds: string[]): Catalog | undefined {
  return useLiveQuery(async () => {
    if (shopIds.length === 0) return { items: [], aliases: [], thumbs: new Map() }
    const [items, aliases, photos] = await Promise.all([
      db.items.where('businessId').anyOf(shopIds).toArray(),
      db.voiceAliases.where('businessId').anyOf(shopIds).toArray(),
      db.itemPhotos.where('businessId').anyOf(shopIds).toArray(),
    ])
    return {
      items: items.filter((i) => !i.archived),
      aliases: aliases.filter((a) => a.target === 'item'),
      thumbs: new Map(photos.filter((p) => p.thumb).map((p) => [p.id, p.thumb])),
    }
  }, [shopIds.join()])
}

// ---- recent searches (kept on this phone only) ------------------------------------------------

const RECENT_KEY = 'ck.search.recent'
const RECENT_MAX = 6

export function recentSearches(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : []
  } catch {
    return []
  }
}

export function rememberSearch(query: string): void {
  const q = query.trim()
  if (q.length < 2) return
  const next = [q, ...recentSearches().filter((r) => r.toLowerCase() !== q.toLowerCase())].slice(0, RECENT_MAX)
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // storage blocked: recent searches just are not remembered
  }
}
