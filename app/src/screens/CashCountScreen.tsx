import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { cashMovements, expectedCash, parseCash, recentCounts, saveCashCount } from '../cash'
import type { CashCount } from '../db'
import { useI18n } from '../i18n'
import { startOfDay } from '../ledger'
import { formatKsh } from '../money'
import { useSession } from '../session'
import { useTimeFormat } from '../useTimeFormat'

/**
 * Check the cash: one question ("how much is in the drawer?") and one answer
 * ("all correct", "short by…", "over by…").
 *
 * What should be there is shown first, worked out from the cash book: the cash left at the
 * last check (or what the drawer started with today), plus cash sales and cash debt
 * payments, minus cash expenses. Tapping Check saves the check straight away; checking again
 * later simply adds a new one.
 */
export function CashCountScreen() {
  const { t } = useI18n()
  const { dir, person, shops } = useSession()
  const { dateTime } = useTimeFormat()
  const [pickedShop, setShopId] = useState(shops[0]?.id ?? '')
  // The list of shops can arrive after the screen opens: never stay on "no shop".
  const shopId = shops.some((s) => s.id === pickedShop) ? pickedShop : (shops[0]?.id ?? '')
  const [counted, setCounted] = useState('')
  // Only for the very first check: cash the drawer started with. Hidden until asked for.
  const [opening, setOpening] = useState('')
  const [askOpening, setAskOpening] = useState(false)
  const [result, setResult] = useState<CashCount | null>(null)
  const [bad, setBad] = useState(false)
  const [saving, setSaving] = useState(false)

  const shopIds = shops.map((s) => s.id)
  const history = useLiveQuery(() => recentCounts(shopIds), [shopIds.join()])
  const last = history?.find((c) => c.businessId === shopId)
  const since = last?.at ?? startOfDay(Date.now())
  const movements = useLiveQuery(() => cashMovements(shopId, since, Date.now()), [shopId, since, result?.id])

  if (!person) return null

  // After a check, the cash counted is the starting point for the next one.
  const openingCents = last ? last.countedCents : (parseCash(opening) ?? 0)
  const expected = movements ? expectedCash(openingCents, movements) : null

  const check = async (e: FormEvent) => {
    e.preventDefault()
    const countedCents = counted.trim() === '' ? null : parseCash(counted)
    if (countedCents === null || expected === null || (!last && parseCash(opening) === null)) {
      setBad(true)
      return
    }
    if (saving) return
    setSaving(true)
    try {
      await saveCashCount({ businessId: shopId, openingCents, expectedCents: expected, countedCents, byPersonId: person.id })
      setResult({
        id: 'shown',
        businessId: shopId,
        day: startOfDay(Date.now()),
        openingCents,
        expectedCents: expected,
        countedCents,
        gapCents: countedCents - expected,
        byPersonId: person.id,
        at: Date.now(),
      })
      setCounted('')
      setOpening('')
      setAskOpening(false)
    } finally {
      setSaving(false)
    }
  }

  const gapWords = (cents: number) =>
    cents === 0 ? t('cash.balanced') : cents < 0 ? t('cash.short', { amount: formatKsh(-cents) }) : t('cash.over', { amount: formatKsh(cents) })
  const gapClass = (cents: number) => (cents === 0 ? 'money-in' : cents < 0 ? 'money-out' : 'ink-amber')

  return (
    <>
      <h1 className="screen-title">{t('cash.title')}</h1>

      {shops.length > 1 && (
        <div className="chips platform-filter">
          {shops.map((s) => (
            <button
              key={s.id}
              type="button"
              className={s.id === shopId ? 'chip chip-on' : 'chip'}
              aria-pressed={s.id === shopId}
              onClick={() => {
                setShopId(s.id)
                setResult(null)
              }}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}

      {result ? (
        // The answer, big and plain.
        <section className="card cash-result" role="status">
          <p className={`cash-gap ${gapClass(result.gapCents)}`}>{gapWords(result.gapCents)}</p>
          <p className="summary-text">
            {t('cash.resultLine', { counted: formatKsh(result.countedCents), expected: formatKsh(result.expectedCents) })}
          </p>
          <button type="button" className="btn btn-quiet" onClick={() => setResult(null)}>
            {t('cash.again')}
          </button>
        </section>
      ) : (
        <form className="card" onSubmit={check}>
          {/* Only the first check ever needs to know what the drawer started with. */}
          {/* It opens by itself when more cash went out than came in: the drawer must have had some. */}
          {!last &&
            (askOpening || opening !== '' || (expected !== null && expected < 0) ? (
              <label className="field">
                <span>{t('cash.opening')}</span>
                <input
                  value={opening}
                  onChange={(e) => {
                    setOpening(e.target.value)
                    setBad(false)
                  }}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0"
                />
              </label>
            ) : (
              <button type="button" className="link-quiet" onClick={() => setAskOpening(true)}>
                {t('cash.addStart')}
              </button>
            ))}

          {expected !== null && expected >= 0 && (
            <div className="cash-expected">
              <span className="total-label">{t('cash.expectedNow')}</span>
              <span className="total-value">{formatKsh(expected)}</span>
              <small>{t('cash.expectedHow', { when: last ? dateTime(last.at) : t('cash.morning') })}</small>
            </div>
          )}

          <label className="field">
            <span>{t('cash.howMuch')}</span>
            <input
              className="amount-input"
              value={counted}
              onChange={(e) => {
                setCounted(e.target.value)
                setBad(false)
              }}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              autoFocus
            />
            <small>{t('cash.hint')}</small>
          </label>

          {bad && (
            <p className="field-error" role="alert">
              {t('cash.bad')}
            </p>
          )}
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {t('cash.check')}
          </button>
        </form>
      )}

      {history && history.length > 0 && (
        <section className="history">
          <h3>{t('cash.history')}</h3>
          <div className="list">
            {history.map((c) => (
              <div key={c.id} className="list-row">
                <span className="list-main">
                  <span className="list-title">{formatKsh(c.countedCents)}</span>
                  <span className="list-sub">
                    {[
                      dateTime(c.at),
                      dir.people.find((p) => p.id === c.byPersonId)?.name,
                      shops.length > 1 ? dir.businesses.find((b) => b.id === c.businessId)?.name : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  {c.note && <span className="list-sub">{c.note}</span>}
                </span>
                <span className={`row-amount ${gapClass(c.gapCents)}`}>{gapWords(c.gapCents)}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  )
}
