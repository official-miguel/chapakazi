import { Camera, Clock, Mic, Package, Plus, ShoppingCart, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { newId } from '../db'
import type { Item } from '../db'
import { useI18n } from '../i18n'
import { formatKsh } from '../money'
import { searchItems } from '../search/fuzzy'
import { recentSearches, rememberSearch, useCatalog } from '../search/useCatalog'
import { useSession } from '../session'
import { formatQty, unitName } from '../units'
import { useSpeech } from '../voice/useSpeech'
import { EntryForm } from './EntryForm'
import { ItemDetail } from './ItemDetail'
import { ItemForm } from './ItemForm'
import type { ItemPrefill } from './ItemForm'
import { PhotoSheet } from './PhotoSheet'

const DEBOUNCE_MS = 250

/**
 * The search bar at the top of every screen. Type (typos are fine), tap the camera to search
 * by photo, or the microphone to say the item. Results show photo, price and stock, with a
 * "Sell" button that starts a sale with that item. Arrow keys move, Enter sells, Esc closes.
 */
export function SearchBar() {
  const { t, lang } = useI18n()
  const { shops } = useSession()
  const catalog = useCatalog(shops.map((s) => s.id))
  const [query, setQuery] = useState('')
  const [settled, setSettled] = useState('')
  const [open, setOpen] = useState(false)
  // The highlighted row belongs to one search; a new search starts again at the top.
  const [highlight, setHighlight] = useState({ for: '', row: 0 })
  const [selling, setSelling] = useState<Item | null>(null)
  const [viewing, setViewing] = useState<string | null>(null)
  const [adding, setAdding] = useState<ItemPrefill | null>(null)
  const [photo, setPhoto] = useState(false)
  // Voice listens in the app's own language (More > Language), so there is no second switch.
  const speech = useSpeech(lang === 'sw' ? 'sw' : 'en')
  const listId = useId()
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)

  // Search runs a quarter of a second after typing stops, so it does not redo the work per key.
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(query), DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [query])

  const hits = useMemo(
    () => (catalog && settled.trim() ? searchItems(settled, catalog.items, catalog.aliases, 8) : []),
    [catalog, settled],
  )
  const recent = open && !query.trim() ? recentSearches() : []
  const active = highlight.for === settled ? highlight.row : 0
  const setActive = (next: number | ((row: number) => number)) =>
    setHighlight({ for: settled, row: typeof next === 'function' ? next(active) : next })

  // Closes the list when the seller taps elsewhere.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [])

  const runNow = (text: string) => {
    setQuery(text)
    setSettled(text)
    setOpen(true)
    input.current?.focus()
  }

  const sell = (item: Item) => {
    rememberSearch(query)
    setOpen(false)
    setSelling(item)
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setActive((a) => Math.min(a + 1, Math.max(hits.length - 1, 0)))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(a - 1, 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      // Use what is typed now, even if the quarter-second wait has not finished.
      const now = catalog && query.trim() ? searchItems(query, catalog.items, catalog.aliases, 8) : []
      const pick = now[query === settled ? active : 0]
      if (pick) sell(pick.item)
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }


  const showList = open && (query.trim() !== '' || recent.length > 0)
  const activeId = hits[active] ? `${listId}-${active}` : undefined

  return (
    <div className="search" ref={box}>
      <div className="search-bar">
        <input
          ref={input}
          className="search-input"
          type="search"
          role="combobox"
          aria-label={t('search.label')}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          placeholder={speech.listening ? t('search.listening') : t('search.placeholder')}
          value={speech.listening && speech.live ? speech.live : query}
          onChange={(e) => {
            setQuery(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          autoComplete="off"
          enterKeyHint="search"
        />
        {query && (
          <button type="button" className="search-icon" aria-label={t('search.clear')} onClick={() => runNow('')}>
            <X size={20} aria-hidden />
          </button>
        )}
        <button type="button" className="search-icon" aria-label={t('search.camera')} onClick={() => setPhoto(true)}>
          <Camera size={22} aria-hidden />
        </button>
        <button
          type="button"
          className={speech.listening ? 'search-icon search-icon-on' : 'search-icon'}
          aria-label={t('search.mic')}
          aria-pressed={speech.listening}
          onClick={() => (speech.listening ? speech.stop() : speech.listen((guesses) => runNow(guesses[0] ?? '')))}
        >
          <Mic size={22} aria-hidden />
        </button>
      </div>
      {speech.problem && (
        <p className="search-note" role="alert">
          {t(speech.problem)}
        </p>
      )}

      {showList && (
        <div className="search-pop">
          {!query.trim() ? (
            <>
              <p className="search-head">{t('search.recent')}</p>
              {recent.map((r) => (
                <button key={r} type="button" className="search-recent" onClick={() => runNow(r)}>
                  <Clock size={16} aria-hidden /> {r}
                </button>
              ))}
            </>
          ) : !catalog || query !== settled ? (
            // Loading skeleton while the quarter-second wait runs.
            <div aria-hidden>
              <div className="skeleton-row" />
              <div className="skeleton-row" />
            </div>
          ) : (
            <>
              <ul id={listId} role="listbox" aria-label={t('search.results', { n: hits.length })} className="search-list">
                {hits.map((hit, i) => {
                  const item = hit.item
                  const unit = unitName(t, item.unit)
                  const thumb = catalog.thumbs.get(item.id)
                  return (
                    <li
                      key={item.id}
                      id={`${listId}-${i}`}
                      role="option"
                      aria-selected={i === active}
                      className={i === active ? 'search-row search-row-on' : 'search-row'}
                      onPointerEnter={() => setActive(i)}
                    >
                      <button
                        type="button"
                        className="search-row-main"
                        tabIndex={-1}
                        onClick={() => {
                          rememberSearch(query)
                          setOpen(false)
                          setViewing(item.id)
                        }}
                      >
                        {thumb ? (
                          <img className="thumb" src={thumb} alt="" />
                        ) : (
                          <span className="thumb thumb-empty" aria-hidden>
                            <Package size={22} />
                          </span>
                        )}
                        <span className="list-main">
                          <span className="list-title">{item.name}</span>
                          <span className="list-sub">
                            {item.priceCents !== undefined ? t('stock.priceEach', { amount: formatKsh(item.priceCents), unit }) : t('search.noPrice')}
                            {' · '}
                            {item.tracked ? t('stock.left', { qty: formatQty(item.qty), unit }) : t('stock.notCounted')}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn-sell"
                        tabIndex={-1}
                        aria-label={t('search.sellLabel', { name: item.name })}
                        onClick={() => sell(item)}
                      >
                        <ShoppingCart size={18} aria-hidden /> {t('search.sell')}
                      </button>
                    </li>
                  )
                })}
              </ul>
              {hits.length === 0 && <p className="search-empty">{t('search.none', { q: query.trim() })}</p>}
              <button
                type="button"
                className="search-add"
                onClick={() => {
                  setOpen(false)
                  setAdding({ name: query.trim() })
                }}
              >
                <Plus size={20} aria-hidden /> {t('search.addNew', { q: query.trim() })}
              </button>
            </>
          )}
        </div>
      )}

      {selling && (
        <EntryForm
          kind="sale"
          draft={{
            shopId: selling.businessId,
            amountCents: selling.priceCents ?? null,
            lines: [
              {
                id: newId(),
                itemId: selling.id,
                name: selling.name,
                unit: selling.unit,
                qty: 1,
                unitPriceCents: selling.priceCents,
                totalCents: selling.priceCents ?? 0,
              },
            ],
          }}
          onClose={() => setSelling(null)}
        />
      )}
      {viewing && <ItemDetail itemId={viewing} onClose={() => setViewing(null)} />}
      {adding && <ItemForm prefill={adding} onClose={() => setAdding(null)} />}
      {photo && (
        <PhotoSheet
          mode="search"
          onPick={(item) => {
            setPhoto(false)
            runNow(item.name)
          }}
          onCreate={(prefill) => {
            setPhoto(false)
            setAdding(prefill)
          }}
          onClose={() => setPhoto(false)}
        />
      )}
    </div>
  )
}
