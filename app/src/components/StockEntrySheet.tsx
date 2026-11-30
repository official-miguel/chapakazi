import { useLiveQuery } from 'dexie-react-hooks'
import { Camera, Globe, Mic, Package, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { newId } from '../db'
import type { ChangeSource, Item } from '../db'
import { useI18n } from '../i18n'
import type { WordKey } from '../i18n'
import { parseAmount } from '../ledger'
import { formatKsh } from '../money'
import { saveItemPhoto } from '../photos'
import { marginOf, priceInfo, suggestPriceCents } from '../pricing'
import { AiFailure, callAi } from '../search/ai'
import type { PriceEstimate } from '../search/ai'
import { searchItems } from '../search/fuzzy'
import { useCatalog } from '../search/useCatalog'
import type { Catalog } from '../search/useCatalog'
import { useSession } from '../session'
import { addItem, changeStock, parseQty, setPrices } from '../stock'
import { useToast } from '../toast'
import { formatQty, unitName, units } from '../units'
import { useTimeFormat } from '../useTimeFormat'
import { parseStockPhrase } from '../voice/stockPhrase'
import type { StockLine } from '../voice/stockPhrase'
import { useSpeech } from '../voice/useSpeech'
import type { ItemPrefill } from './ItemForm'
import { PhotoSheet } from './PhotoSheet'
import type { PhotoLine } from './PhotoSheet'
import { Sheet } from './Sheet'

// "Add stock": photo -> identify -> say or type quantity and prices -> check -> save.
// Every line is an editable card; nothing is saved until the seller taps Save.
// Each save writes a stock move with its source (manual / image / voice) and the stock before
// and after, plus a price-history record for any price that changed.

/** Turned on at build time with VITE_WEB_PRICE_ESTIMATE=on (the server must allow it too). */
const WEB_ESTIMATE = import.meta.env.VITE_WEB_PRICE_ESTIMATE === 'on'

type Draft = {
  key: string
  item?: Item
  /** Set instead of `item` when this is a new product. */
  prefill?: ItemPrefill
  unit: string
  qty: string
  buy: string
  sell: string
  /** A price of one said with no buying/selling word, waiting for the seller to say which. */
  said?: number
  source: ChangeSource
  thumb?: string
  /** True while the seller is choosing which item this line is. */
  picking: boolean
}

const centsText = (cents: number | undefined) => (cents === undefined ? '' : String(cents / 100))
const titleCase = (text: string) => text.replace(/\b\p{L}/gu, (c) => c.toUpperCase())

function fromSpoken(line: StockLine, isAdmin: boolean, source: ChangeSource): Draft {
  const best = line.matches[0]
  const clear = line.sure && best !== undefined
  const nothing = line.matches.length === 0 && !!line.productText
  // A price with no buying/selling word: the owner is usually saying what they paid; a worker
  // never sets buying prices, so for them it is the selling price. The card asks either way.
  const said = line.unitPriceCents
  return {
    key: newId(),
    item: clear ? best.item : undefined,
    prefill: nothing ? { name: titleCase(line.productText) } : undefined,
    unit: (clear ? best.item.unit : line.unit) ?? 'pcs',
    qty: line.qty === null ? '' : String(line.qty),
    buy: centsText(line.buyCents ?? (isAdmin ? said : undefined)),
    sell: centsText(line.sellCents ?? (isAdmin ? undefined : said)),
    said: said !== undefined && line.buyCents === undefined && line.sellCents === undefined && isAdmin ? said : undefined,
    source,
    picking: !clear && !nothing,
  }
}

const fromPhoto = (line: PhotoLine): Draft => ({
  key: newId(),
  item: line.item,
  prefill: line.prefill,
  unit: line.item?.unit ?? 'pcs',
  qty: line.qty > 0 ? String(line.qty) : '',
  buy: '',
  sell: '',
  source: 'image',
  thumb: line.thumb,
  picking: false,
})

export function StockEntrySheet({ onClose }: { onClose: () => void }) {
  const { t, lang } = useI18n()
  const toast = useToast()
  const { person, shops, isAdmin } = useSession()
  const [pickedShop, setPickedShop] = useState(shops.length === 1 ? shops[0].id : '')
  const shopId = shops.some((s) => s.id === pickedShop) ? pickedShop : shops.length === 1 ? shops[0].id : ''
  const shop = shops.find((s) => s.id === shopId)
  const catalog = useCatalog(shopId ? [shopId] : [])
  const [phrase, setPhrase] = useState('')
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [photo, setPhoto] = useState(false)
  const [problem, setProblem] = useState<{ key: string; word: WordKey } | null>(null)
  const [saving, setSaving] = useState(false)
  const speech = useSpeech(lang === 'sw' ? 'sw' : 'en')

  if (!person) return null

  const addPhrase = (text: string, source: ChangeSource) => {
    if (!catalog || !text.trim()) return
    const lines = parseStockPhrase(text, catalog.items, catalog.aliases)
    setDrafts((all) => [...all, ...lines.map((l) => fromSpoken(l, isAdmin, source))])
    setPhrase('')
  }

  const update = (key: string, change: Partial<Draft>) =>
    setDrafts((all) => all.map((d) => (d.key === key ? { ...d, ...change } : d)))

  const save = async () => {
    setProblem(null)
    // Check every line first, so nothing is half-saved.
    const ready: { d: Draft; qty: number; buy?: number; sell?: number }[] = []
    for (const d of drafts) {
      if (!d.item && !d.prefill?.name.trim()) return setProblem({ key: d.key, word: 'stockIn.needItem' })
      const tracked = d.item ? d.item.tracked : true
      const qty = parseQty(d.qty)
      if (tracked && (qty === null || qty <= 0)) return setProblem({ key: d.key, word: 'stockIn.needQty' })
      const buy = d.buy.trim() ? parseAmount(d.buy) : undefined
      const sell = d.sell.trim() ? parseAmount(d.sell) : undefined
      if (buy === null || sell === null) return setProblem({ key: d.key, word: 'stock.formBad' })
      ready.push({ d, qty: qty ?? 0, buy, sell })
    }
    if (saving || ready.length === 0) return
    setSaving(true)
    try {
      for (const { d, qty, buy, sell } of ready) {
        if (d.item) {
          // Workers may restock and set selling prices; only the owner touches buying prices.
          await setPrices(d.item.id, { priceCents: sell, costCents: isAdmin ? buy : undefined }, person.id, d.source)
          if (d.item.tracked) await changeStock(d.item.id, 'restock', qty, person.id, d.source)
          if (d.thumb && !catalog?.thumbs.get(d.item.id)) await saveItemPhoto(shopId, d.item.id, d.thumb)
        } else if (d.prefill) {
          const p = d.prefill
          const id = await addItem(
            shopId,
            { name: p.name, unit: d.unit, priceCents: sell, tracked: true, brand: p.brand, category: p.category, barcode: p.barcode },
            qty,
            isAdmin ? buy : undefined,
            person.id,
            d.source,
          )
          if (d.thumb) await saveItemPhoto(shopId, id, d.thumb)
        }
      }
      toast(t('stockIn.saved'))
      onClose()
    } finally {
      setSaving(false)
    }
  }

  if (photo && shopId) {
    return (
      <PhotoSheet
        mode="stock"
        shopId={shopId}
        onLines={(lines) => {
          setDrafts((all) => [...all, ...lines.map(fromPhoto)])
          setPhoto(false)
        }}
        onClose={() => setPhoto(false)}
      />
    )
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    addPhrase(phrase, 'manual')
  }

  return (
    <Sheet title={t('stockIn.title')} onClose={onClose}>
      {shops.length > 1 && (
        <div className="field">
          <span>{t('entry.whichShop')}</span>
          <div className="chips">
            {shops.map((s) => (
              <button
                key={s.id}
                type="button"
                className={s.id === shopId ? 'chip chip-on' : 'chip'}
                aria-pressed={s.id === shopId}
                onClick={() => {
                  setPickedShop(s.id)
                  setDrafts([])
                }}
              >
                {s.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {shopId && (
        <>
          <form className="say-row" onSubmit={onSubmit}>
            <label className="field say-field">
              <span>{t('stockIn.say')}</span>
              <input
                value={speech.listening && speech.live ? speech.live : phrase}
                onChange={(e) => setPhrase(e.target.value)}
                autoComplete="off"
                enterKeyHint="done"
              />
            </label>
            <button
              type="button"
              className={speech.listening ? 'icon-btn search-icon-on' : 'icon-btn'}
              aria-label={t('search.mic')}
              aria-pressed={speech.listening}
              onClick={() => (speech.listening ? speech.stop() : speech.listen((g) => addPhrase(g[0] ?? '', 'voice')))}
            >
              <Mic size={24} aria-hidden />
            </button>
          </form>
          {speech.problem && <p className="field-error">{t(speech.problem)}</p>}
          <div className="btn-pair">
            <button type="button" className="btn btn-quiet" disabled={!phrase.trim()} onClick={() => addPhrase(phrase, 'manual')}>
              {t('stockIn.understand')}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setPhoto(true)}>
              <Camera size={20} aria-hidden /> {t('stockIn.addPhoto')}
            </button>
          </div>

          {drafts.length === 0 ? (
            <p className="sheet-text">{t('stockIn.empty')}</p>
          ) : (
            <p className="field-note">{t('stockIn.check')}</p>
          )}

          {catalog &&
            drafts.map((d) => (
              <LineCard
                key={d.key}
                draft={d}
                catalog={catalog}
                marginPct={marginOf(shop)}
                problem={problem?.key === d.key ? problem.word : null}
                onChange={(change) => update(d.key, change)}
                onRemove={() => setDrafts((all) => all.filter((x) => x.key !== d.key))}
              />
            ))}

          {drafts.length > 0 && (
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
              {t('stockIn.save', { n: drafts.length })}
            </button>
          )}
        </>
      )}
    </Sheet>
  )
}

/** One product in the delivery: which item, how many, and its prices, with price help below. */
function LineCard({
  draft: d,
  catalog,
  marginPct,
  problem,
  onChange,
  onRemove,
}: {
  draft: Draft
  catalog: Catalog
  marginPct: number
  problem: WordKey | null
  onChange: (change: Partial<Draft>) => void
  onRemove: () => void
}) {
  const { t } = useI18n()
  const { isAdmin } = useSession()
  const { day } = useTimeFormat()
  const [find, setFind] = useState(d.prefill?.name ?? '')
  const [estimate, setEstimate] = useState<PriceEstimate | null>(null)
  const [estimating, setEstimating] = useState(false)
  const [estimateProblem, setEstimateProblem] = useState<WordKey | null>(null)
  const info = useLiveQuery(async () => (d.item ? priceInfo(d.item.id, isAdmin) : null), [d.item?.id, isAdmin])
  const unit = unitName(t, d.unit)
  const thumb = d.item ? catalog.thumbs.get(d.item.id) : undefined

  // The suggestion needs a buying price: the one typed now, or the last one known.
  const typedBuy = d.buy.trim() ? parseAmount(d.buy) : null
  const costForSuggestion = typedBuy ?? info?.lastBuyCents
  const hasSellPrice = d.sell.trim() !== '' || info?.sellCents !== undefined
  const suggestion = isAdmin && !hasSellPrice && costForSuggestion ? suggestPriceCents(costForSuggestion, marginPct) : null

  const lookUp = async () => {
    const name = d.item?.name ?? d.prefill?.name ?? ''
    setEstimating(true)
    setEstimateProblem(null)
    try {
      setEstimate(await callAi<PriceEstimate>('estimate', { product: name, currency: 'KES' }))
    } catch (failure) {
      setEstimateProblem(failure instanceof AiFailure ? failure.key : 'ai.failed')
    } finally {
      setEstimating(false)
    }
  }

  if (d.picking) {
    const hits = find.trim() ? searchItems(find, catalog.items, catalog.aliases, 5) : []
    return (
      <section className="card line-card">
        <label className="field">
          <span>{t('stockIn.pick')}</span>
          <input value={find} onChange={(e) => setFind(e.target.value)} autoComplete="off" autoFocus />
        </label>
        <div className="list">
          {hits.map(({ item }) => (
            <button key={item.id} type="button" className="list-row" onClick={() => onChange({ item, prefill: undefined, unit: item.unit, picking: false })}>
              <span className="list-main">
                <span className="list-title">{item.name}</span>
                <span className="list-sub">{item.tracked ? t('stock.left', { qty: formatQty(item.qty), unit: unitName(t, item.unit) }) : t('stock.notCounted')}</span>
              </span>
            </button>
          ))}
          {find.trim() && (
            <button
              type="button"
              className="list-row"
              onClick={() => onChange({ item: undefined, prefill: { ...d.prefill, name: titleCase(find.trim()) }, picking: false })}
            >
              <span className="list-main">
                <span className="list-title">{t('stockIn.newProduct', { name: titleCase(find.trim()) })}</span>
              </span>
            </button>
          )}
        </div>
        <button type="button" className="link-danger" onClick={onRemove}>
          {t('stockIn.remove')}
        </button>
      </section>
    )
  }

  return (
    <section className="card line-card" aria-label={d.item?.name ?? d.prefill?.name}>
      <div className="line-head">
        {thumb || d.thumb ? (
          <img className="thumb" src={thumb ?? d.thumb} alt="" />
        ) : (
          <span className="thumb thumb-empty" aria-hidden>
            <Package size={22} />
          </span>
        )}
        <span className="list-main">
          <span className="list-title">{d.item ? d.item.name : t('stockIn.newProduct', { name: d.prefill?.name ?? '' })}</span>
          {d.item?.tracked && <span className="list-sub">{t('stock.left', { qty: formatQty(d.item.qty), unit })}</span>}
          {d.source !== 'manual' && <span className="list-sub">{t(d.source === 'image' ? 'source.image' : 'source.voice')}</span>}
        </span>
        <button type="button" className="chip" onClick={() => onChange({ picking: true })}>
          {t('stockIn.change')}
        </button>
        <button type="button" className="icon-btn" aria-label={t('stockIn.remove')} onClick={onRemove}>
          <Trash2 size={20} aria-hidden />
        </button>
      </div>

      {!d.item && (
        <div className="chips" role="group" aria-label={t('stock.unit')}>
          {units.map((u) => (
            <button key={u.id} type="button" className={u.id === d.unit ? 'chip chip-on' : 'chip'} aria-pressed={u.id === d.unit} onClick={() => onChange({ unit: u.id })}>
              {t(u.label)}
            </button>
          ))}
        </div>
      )}

      {d.item && !d.item.tracked ? (
        <p className="field-note">{t('stockIn.notCounted')}</p>
      ) : (
        <label className="field">
          <span>
            {t('stockIn.qty')} ({unit})
          </span>
          <input value={d.qty} onChange={(e) => onChange({ qty: e.target.value })} inputMode="decimal" autoComplete="off" aria-invalid={problem === 'stockIn.needQty'} />
        </label>
      )}

      {d.said !== undefined && (
        <div className="field">
          <span>{t('stockIn.priceSaid', { amount: formatKsh(d.said) })}</span>
          <div className="chips">
            <button
              type="button"
              className={d.buy === centsText(d.said) ? 'chip chip-on' : 'chip'}
              aria-pressed={d.buy === centsText(d.said)}
              onClick={() => onChange({ buy: centsText(d.said), sell: d.sell === centsText(d.said) ? '' : d.sell })}
            >
              {t('stockIn.asBuy')}
            </button>
            <button
              type="button"
              className={d.sell === centsText(d.said) ? 'chip chip-on' : 'chip'}
              aria-pressed={d.sell === centsText(d.said)}
              onClick={() => onChange({ sell: centsText(d.said), buy: d.buy === centsText(d.said) ? '' : d.buy })}
            >
              {t('stockIn.asSell')}
            </button>
          </div>
        </div>
      )}

      <div className="btn-pair">
        {isAdmin && (
          <label className="field">
            <span>{t('stockIn.buy')}</span>
            <input value={d.buy} onChange={(e) => onChange({ buy: e.target.value })} inputMode="decimal" autoComplete="off" placeholder={centsText(info?.lastBuyCents)} />
          </label>
        )}
        <label className="field">
          <span>{t('stockIn.sell')}</span>
          <input value={d.sell} onChange={(e) => onChange({ sell: e.target.value })} inputMode="decimal" autoComplete="off" placeholder={centsText(info?.sellCents)} />
        </label>
      </div>

      {/* Price help: what the shop already knows first, then a suggestion, then (optional) the web. */}
      <div className="price-help">
        {info && (
          <>
            <p>{info.sellCents !== undefined ? t('price.now', { amount: formatKsh(info.sellCents) }) : t('price.none')}</p>
            {isAdmin && info.lastBuyCents !== undefined && <p>{t('price.lastBuy', { amount: formatKsh(info.lastBuyCents) })}</p>}
            {info.history.length > 0 && (
              <details>
                <summary>{t('price.history')}</summary>
                <ul>
                  {info.history.slice(0, 6).map((h) => (
                    <li key={h.id}>
                      {day(h.at)} · {t(h.kind === 'sell' ? 'price.sell' : 'price.buy')}{' '}
                      {t('price.changed', { from: h.fromCents === undefined ? '–' : formatKsh(h.fromCents), to: h.toCents === undefined ? '–' : formatKsh(h.toCents) })}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
        {suggestion !== null && (
          <p className="price-suggest">
            {t('price.suggest', { amount: formatKsh(suggestion), pct: marginPct })}{' '}
            <button type="button" className="chip" onClick={() => onChange({ sell: centsText(suggestion) })}>
              {t('price.use')}
            </button>
          </p>
        )}
        {WEB_ESTIMATE && isAdmin && !hasSellPrice && (
          <>
            {!estimate && (
              <button type="button" className="link-quiet" disabled={estimating} onClick={() => void lookUp()}>
                <Globe size={16} aria-hidden /> {t('price.webFind')}
              </button>
            )}
            {estimateProblem && <p className="field-error">{t(estimateProblem)}</p>}
            {estimate && (
              <div className="estimate" role="note">
                <strong>{t('price.webRange', { low: formatKsh(estimate.low * 100), high: formatKsh(estimate.high * 100) })}</strong>
                <p>{t('price.webLabel')}</p>
                {estimate.sources.map((s) => (
                  <a key={s} href={s} target="_blank" rel="noopener noreferrer nofollow">
                    {new URL(s).hostname}
                  </a>
                ))}
                <button
                  type="button"
                  className="chip"
                  onClick={() => onChange({ sell: String(Math.round((estimate.low + estimate.high) / 2)) })}
                >
                  {t('price.use')}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {problem && (
        <p className="field-error" role="alert">
          {t(problem)}
        </p>
      )}
    </section>
  )
}
