import { useLiveQuery } from 'dexie-react-hooks'
import { X } from 'lucide-react'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { addCustomer } from '../customers'
import { db, newId } from '../db'
import type { Customer, Entry, EntryKind, EntryLine, ExpenseCategory, Item, PayMethod } from '../db'
import { useI18n } from '../i18n'
import type { WordKey } from '../i18n'
import { editEntry, parseAmount, recordEntry } from '../ledger'
import { formatKsh } from '../money'
import { useSession } from '../session'
import { searchItems } from '../search/fuzzy'
import { parseQty, round3 } from '../stock'
import { useToast } from '../toast'
import { formatQty, unitName } from '../units'
import { CustomerPicker } from './CustomerPicker'
import { Sheet } from './Sheet'

export const categories: { id: ExpenseCategory; label: WordKey }[] = [
  { id: 'stock', label: 'cat.stock' },
  { id: 'rent', label: 'cat.rent' },
  { id: 'transport', label: 'cat.transport' },
  { id: 'electricity', label: 'cat.electricity' },
  { id: 'water', label: 'cat.water' },
  { id: 'wages', label: 'cat.wages' },
  { id: 'other', label: 'cat.other' },
]

export const categoryLabel = (id: ExpenseCategory | undefined): WordKey =>
  categories.find((c) => c.id === id)?.label ?? 'cat.other'

const methods: { id: PayMethod; label: WordKey }[] = [
  { id: 'cash', label: 'entry.cash' },
  { id: 'mpesa', label: 'entry.mpesa' },
]

const newTitle: Record<EntryKind, WordKey> = {
  sale: 'entry.newSale',
  expense: 'entry.newExpense',
  credit: 'entry.newCredit',
  payment: 'entry.newPayment',
}

/** An item in the sale while it is being typed. Quantity and total are kept as text until saved. */
type LineDraft = {
  id: string
  itemId: string
  name: string
  unit: string
  priceCents?: number
  qty: string
  total: string
}

const centsText = (cents: number) => String(cents / 100)
const totalFor = (priceCents: number | undefined, qty: number) =>
  priceCents === undefined ? '' : centsText(Math.round(priceCents * qty))

const toDraft = (line: EntryLine): LineDraft => ({
  id: line.id,
  itemId: line.itemId,
  name: line.name,
  unit: line.unit,
  priceCents: line.unitPriceCents,
  qty: String(line.qty),
  total: line.totalCents ? centsText(line.totalCents) : '',
})

export type EntryDraft = {
  shopId?: string
  amountCents?: number | null
  method?: PayMethod
  category?: ExpenseCategory
  note?: string
  lines?: EntryLine[]
  customer?: Customer
}

/** The form for a new sale, expense, credit or debt payment, and for editing an existing entry. */
export function EntryForm({
  kind,
  editing,
  forCustomer,
  draft,
  onSaved,
  source,
  onClose,
}: {
  kind: EntryKind
  /** When given, the form changes this entry instead of adding a new one. */
  editing?: Entry
  /** When opened from a customer's page, the credit or payment is for them. */
  forCustomer?: Customer
  /** Values to start a new entry with, for example what was understood from voice. */
  draft?: EntryDraft
  /** Told what was saved for a new entry, so voice can learn from a correction. */
  onSaved?: (saved: { entryId: string; lines: EntryLine[]; customerId?: string; category?: ExpenseCategory }) => void
  /** Where a new entry came from. "mpesa" means it explains a payment that already arrived, so its amount is fixed. */
  source?: Entry['source']
  onClose: () => void
}) {
  const { t } = useI18n()
  const toast = useToast()
  const { person, shops, ownsShop } = useSession()
  const takesItems = kind === 'sale' || kind === 'credit'
  const needsCustomer = kind === 'credit' || kind === 'payment'
  const fromMpesa = source === 'mpesa'
  const [amount, setAmount] = useState(editing ? centsText(editing.amountCents) : draft?.amountCents ? centsText(draft.amountCents) : '')
  const [method, setMethod] = useState<PayMethod>(() => {
    const start = editing?.method ?? draft?.method
    return start && start !== 'credit' ? start : 'cash'
  })
  const [category, setCategory] = useState<ExpenseCategory>(editing?.category ?? draft?.category ?? 'stock')
  const [note, setNote] = useState(editing?.note ?? draft?.note ?? '')
  // In "All businesses" a new entry asks which shop it is for; nothing is chosen for them.
  const askShop = !editing && !forCustomer && !fromMpesa && !draft?.shopId && shops.length > 1
  const [pickedShop, setShopId] = useState(
    editing?.businessId || forCustomer?.businessId || draft?.shopId || (askShop ? '' : (shops[0]?.id ?? '')),
  )
  // One shop in view: always that one, even if the list of shops arrived after the form opened.
  const shopId = pickedShop || (shops.length === 1 ? shops[0].id : '')
  const [picked, setPicked] = useState<Customer | null>(forCustomer ?? draft?.customer ?? null)
  // A name typed in the customer box but not tapped. Save uses it, so nobody is stopped by
  // "choose the customer" when they have already written the name.
  const [typedCustomer, setTypedCustomer] = useState('')
  // When editing, the customer is fixed; they are looked up only to show their name.
  const editedCustomer = useLiveQuery(
    async () => (editing?.customerId ? ((await db.customers.get(editing.customerId)) ?? null) : null),
    [editing?.customerId],
  )
  const customer = editing ? (editedCustomer ?? null) : picked
  const [lines, setLines] = useState<LineDraft[]>(() => (editing?.lines ?? draft?.lines ?? []).map(toDraft))
  const [error, setError] = useState<WordKey | null>(null)
  const [saving, setSaving] = useState(false)

  // What the item box can suggest: the shop's items, the words it taught, how often each item
  // sold lately, and what expenses were paid for before. Nothing fills in until it is tapped.
  const usesItemBox = takesItems || kind === 'expense'
  const known = useLiveQuery(async () => {
    if (!usesItemBox || !shopId) return null
    const since = Date.now() - 60 * 24 * 60 * 60 * 1000
    const [all, aliases, recent] = await Promise.all([
      db.items.where('businessId').equals(shopId).toArray(),
      db.voiceAliases.where('businessId').equals(shopId).toArray(),
      db.entries
        .where('businessId')
        .equals(shopId)
        .filter((e) => !e.cancelled && e.occurredAt >= since)
        .toArray()
        .then((list) => list.sort((a, b) => b.occurredAt - a.occurredAt)),
    ])
    const sold = new Map<string, number>()
    const paid = new Map<string, { text: string; n: number; category?: ExpenseCategory }>()
    for (const e of recent) {
      for (const l of e.lines ?? []) sold.set(l.itemId, (sold.get(l.itemId) ?? 0) + 1)
      const text = e.note?.trim()
      if (e.kind === 'expense' && text) {
        const key = text.toLowerCase()
        // Newest first wins the reason ("What for?"), so tapping it later picks the same one.
        const before = paid.get(key)
        paid.set(key, { text: before?.text ?? text, n: (before?.n ?? 0) + 1, category: before?.category ?? e.category })
      }
    }
    return {
      items: all.filter((i) => !i.archived),
      aliases,
      sold,
      paidFor: [...paid.values()].sort((a, b) => b.n - a.n).map((x) => x.text),
      paidCategory: new Map([...paid.values()].map((x) => [x.text, x.category])),
    }
  }, [usesItemBox, shopId])

  if (!person) return null

  const title = editing ? t('entry.edit') : t(newTitle[kind])

  // Going over the limit only warns. The credit can still be saved.
  const typedCents = parseAmount(amount) ?? 0
  const owedAfter = (customer?.balanceCents ?? 0) + typedCents
  const overLimit =
    kind === 'credit' && !editing && customer?.limitCents !== undefined && typedCents > 0 && owedAfter > customer.limitCents

  /** Whenever the items change, the amount follows their total. It can still be typed over (a discount, say). */
  const applyLines = (next: LineDraft[]) => {
    setLines(next)
    setError(null)
    const sum = next.reduce((acc, l) => acc + (parseAmount(l.total) ?? 0), 0)
    if (sum > 0 && !fromMpesa) setAmount(centsText(sum))
  }

  const addItem = (item: Item) => {
    const existing = lines.find((l) => l.itemId === item.id)
    if (existing) {
      const qty = round3((parseQty(existing.qty) ?? 0) + 1)
      applyLines(lines.map((l) => (l === existing ? { ...l, qty: String(qty), total: totalFor(l.priceCents, qty) } : l)))
    } else {
      applyLines([
        ...lines,
        { id: newId(), itemId: item.id, name: item.name, unit: item.unit, priceCents: item.priceCents, qty: '1', total: totalFor(item.priceCents, 1) },
      ])
    }
  }

  // Typing a quantity works out the money; typing the money works out the quantity
  // ("sugar for 50 bob"), as long as the item has a price.
  const changeQty = (id: string, text: string) => {
    const qty = parseQty(text)
    applyLines(lines.map((l) => (l.id === id ? { ...l, qty: text, total: qty !== null && l.priceCents !== undefined ? totalFor(l.priceCents, qty) : l.total } : l)))
  }

  const changeTotal = (id: string, text: string) => {
    const cents = parseAmount(text)
    applyLines(
      lines.map((l) =>
        l.id === id ? { ...l, total: text, qty: cents !== null && l.priceCents ? String(round3(cents / l.priceCents)) : l.qty } : l,
      ),
    )
  }

  const save = async (e: FormEvent) => {
    e.preventDefault()
    const amountCents = parseAmount(amount)
    if (needsCustomer && !customer && !typedCustomer.trim()) {
      setError('entry.customerNeeded')
      return
    }
    if (!shopId) {
      setError('entry.pickShop')
      return
    }
    if (amountCents === null) {
      setError('entry.amountBad')
      return
    }
    const finalLines: EntryLine[] = []
    for (const l of lines) {
      const qty = parseQty(l.qty)
      if (qty === null || qty === 0) {
        setError('entry.qtyBad')
        return
      }
      finalLines.push({
        id: l.id,
        itemId: l.itemId,
        name: l.name,
        unit: l.unit,
        qty,
        unitPriceCents: l.priceCents,
        totalCents: parseAmount(l.total) ?? 0,
      })
    }
    if (saving) return
    setSaving(true)
    try {
      // The typed name: the customer with exactly that name, or a new customer if nobody's name
      // is like it. If several names are alike, the person taps the right one instead.
      let who = customer
      if (needsCustomer && !who) {
        const name = typedCustomer.trim()
        const all = await db.customers.where('businessId').equals(shopId).toArray()
        const wanted = name.toLowerCase()
        who = all.find((c) => c.name.toLowerCase() === wanted) ?? null
        if (!who && !all.some((c) => c.name.toLowerCase().includes(wanted))) {
          who = (await db.customers.get(await addCustomer(shopId, { name }))) ?? null
        }
        if (!who) {
          setError('entry.customerPick')
          return
        }
      }
      const data = {
        kind,
        amountCents,
        method,
        category: kind === 'expense' ? category : undefined,
        note,
        lines: takesItems ? finalLines : undefined,
      }
      const actor = { personId: person.id, isOwner: ownsShop(shopId) }
      if (editing) await editEntry(editing.id, data, actor)
      const newId = editing ? null : await recordEntry(shopId, data, actor, who?.id, source)
      toast(t('entry.saved'))
      // After the "Saved" message, so anything the caller wants to say is what stays on screen.
      if (newId) onSaved?.({ entryId: newId, lines: finalLines, customerId: who?.id, category: data.category })
      onClose()
    } finally {
      setSaving(false)
    }
  }

  // Suggestions under the item box. Empty box: what sells most (or what was paid for before).
  // Typed text: the closest matches, spelling mistakes allowed.
  const typed = note.trim()
  const oftenSold =
    known && takesItems
      ? [...known.items]
          .filter((i) => (known.sold.get(i.id) ?? 0) > 0)
          .sort((a, b) => (known.sold.get(b.id) ?? 0) - (known.sold.get(a.id) ?? 0))
          .slice(0, 5)
      : []
  // A new shop has sold nothing yet: offer what is in stock instead.
  const inStock =
    known && takesItems && oftenSold.length === 0
      ? known.items.filter((i) => !i.tracked || i.qty > 0).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 5)
      : []
  // Once an item is picked the empty-box list hides, so Save stays in reach; typing brings it back.
  const itemSuggestions: Item[] =
    !known || !takesItems
      ? []
      : typed
        ? searchItems(typed, known.items, known.aliases, 5).map((h) => h.item)
        : lines.length > 0
          ? []
          : oftenSold.length
            ? oftenSold
            : inStock
  const paidSuggestions: string[] =
    !known || kind !== 'expense'
      ? []
      : [
          ...new Set([
            ...known.paidFor.filter((x) => !typed || x.toLowerCase().includes(typed.toLowerCase())),
            ...(typed ? searchItems(typed, known.items, known.aliases, 3).map((h) => h.item.name) : []),
          ]),
        ]
          .filter((x) => x.toLowerCase() !== typed.toLowerCase())
          .slice(0, 5)

  return (
    <Sheet title={title} onClose={onClose}>
      <form onSubmit={save}>
        {!editing && !forCustomer && !fromMpesa && shops.length > 1 && (
          <div className={shopId ? 'field' : 'field shop-ask'}>
            <span>{t('entry.whichShop')}</span>
            <div className="chips">
              {shops.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={s.id === shopId ? 'chip chip-on' : 'chip'}
                  aria-pressed={s.id === shopId}
                  onClick={() => {
                    // Items belong to one shop, so a sale started for another shop starts over.
                    if (s.id !== shopId) {
                      setLines([])
                      setPicked(null)
                    }
                    setShopId(s.id)
                  }}
                >
                  {s.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {needsCustomer && shopId && (
          <CustomerPicker
            shopId={shopId}
            value={customer}
            locked={!!editing || !!forCustomer}
            onChange={(c) => {
              setPicked(c)
              setTypedCustomer('')
              setError(null)
            }}
            onTyped={setTypedCustomer}
          />
        )}

        {usesItemBox && (
          <div className="field">
            <span>{t(takesItems ? 'entry.item' : 'entry.paidFor')}</span>
            {lines.map((l) => (
              <div key={l.id} className="line">
                <div className="line-head">
                  <span className="line-name">{l.name}</span>
                  <button type="button" className="icon-btn" aria-label={`${t('entry.removeLine')} ${l.name}`} onClick={() => applyLines(lines.filter((x) => x.id !== l.id))}>
                    <X size={20} aria-hidden />
                  </button>
                </div>
                <div className="line-inputs">
                  <label>
                    <span>
                      {t('entry.qty')} ({unitName(t, l.unit)})
                    </span>
                    <input value={l.qty} onChange={(e) => changeQty(l.id, e.target.value)} inputMode="decimal" autoComplete="off" />
                  </label>
                  <label>
                    <span>{t('entry.lineTotal')}</span>
                    <input value={l.total} onChange={(e) => changeTotal(l.id, e.target.value)} inputMode="decimal" autoComplete="off" />
                  </label>
                </div>
              </div>
            ))}

            {/* Typing alone never fills anything in: a suggestion is used only when it is tapped. */}
            <input
              value={note}
              onChange={(e) => {
                setNote(e.target.value)
                setError(null)
              }}
              placeholder={t(takesItems ? 'entry.itemHint' : 'entry.paidForHint')}
              aria-label={t(takesItems ? 'entry.item' : 'entry.paidFor')}
              maxLength={120}
              autoComplete="off"
              autoFocus={!editing && !fromMpesa && !(needsCustomer && !customer)}
            />

            {(itemSuggestions.length > 0 || paidSuggestions.length > 0) && (
              <div className="picker">
                {!typed && (
                  <p className="picker-head">{t(!takesItems ? 'entry.usual' : oftenSold.length ? 'entry.often' : 'entry.inStock')}</p>
                )}
                {itemSuggestions.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="picker-row"
                    onClick={() => {
                      addItem(item)
                      setNote('')
                    }}
                  >
                    <span className="list-main">
                      <span className="picker-name">{item.name}</span>
                      <span className="list-sub">
                        {[
                          item.priceCents !== undefined ? formatKsh(item.priceCents) : null,
                          item.tracked ? t('stock.left', { qty: formatQty(item.qty), unit: unitName(t, item.unit) }) : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                    <span className="picker-plus" aria-hidden>
                      +
                    </span>
                  </button>
                ))}
                {paidSuggestions.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="picker-row"
                    onClick={() => {
                      setNote(text)
                      const usual = known?.paidCategory.get(text)
                      if (usual) setCategory(usual)
                    }}
                  >
                    <span className="picker-name">{text}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <label className="field">
          <span>{t('entry.amount')}</span>
          <input
            className="amount-input"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value)
              setError(null)
            }}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            readOnly={fromMpesa}
            autoFocus={!usesItemBox && !fromMpesa && !(needsCustomer && !customer)}
            aria-invalid={error === 'entry.amountBad'}
          />
        </label>

        {overLimit && customer?.limitCents !== undefined && (
          <p className="warn-note" role="status">
            {t('debts.overLimit', {
              name: customer.name,
              total: formatKsh(owedAfter),
              limit: formatKsh(customer.limitCents),
            })}
          </p>
        )}

        {/* Credit has no "paid by": no money has changed hands yet. */}
        {kind !== 'credit' && !fromMpesa && (
          <div className="field">
            <span>{t('entry.paidBy')}</span>
            <div className="segmented">
              {methods.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={m.id === method ? 'segment segment-on' : 'segment'}
                  aria-pressed={m.id === method}
                  onClick={() => setMethod(m.id)}
                >
                  {t(m.label)}
                </button>
              ))}
            </div>
          </div>
        )}

        {kind === 'expense' && (
          <div className="field">
            <span>{t('entry.whatFor')}</span>
            <div className="chips">
              {categories.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={c.id === category ? 'chip chip-on' : 'chip'}
                  aria-pressed={c.id === category}
                  onClick={() => setCategory(c.id)}
                >
                  {t(c.label)}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Sales, debts and expenses name their item above; a debt payment keeps a plain note. */}
        {!usesItemBox && (
          <label className="field">
            <span>{t('entry.note')}</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={120} autoComplete="off" />
          </label>
        )}

        {error && (
          <p className="field-error" role="alert">
            {t(error)}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {t('common.save')}
        </button>
      </form>
    </Sheet>
  )
}
