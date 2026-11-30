import { useState } from 'react'
import type { FormEvent } from 'react'
import { db } from '../db'
import type { Business } from '../db'
import { useI18n } from '../i18n'
import { setKeepPhotos } from '../photos'
import { marginOf } from '../pricing'
import { useToast } from '../toast'

/** Owner settings for one shop: the margin used for suggested prices, and keeping item photos. */
export function StockSettingsCard({ shop }: { shop: Business }) {
  const { t } = useI18n()
  const toast = useToast()
  const [margin, setMargin] = useState(String(marginOf(shop)))
  const [bad, setBad] = useState(false)

  const saveMargin = async (e: FormEvent) => {
    e.preventDefault()
    const value = Number(margin.replace(',', '.'))
    if (!/^\d{1,4}(\.\d)?$/.test(margin.trim()) || value > 1000) {
      setBad(true)
      return
    }
    await db.businesses.update(shop.id, { marginPct: value, updatedAt: Date.now() })
    toast(t('more.savedSetting'))
  }

  return (
    <section className="card">
      <h2 className="card-title">
        {t('more.stockTitle')} · {shop.name}
      </h2>
      <form onSubmit={saveMargin} className="say-row">
        <label className="field say-field">
          <span>{t('more.margin')}</span>
          <input
            value={margin}
            onChange={(e) => {
              setMargin(e.target.value)
              setBad(false)
            }}
            inputMode="decimal"
            autoComplete="off"
            aria-invalid={bad}
            aria-describedby={`margin-hint-${shop.id}`}
          />
        </label>
        <button type="submit" className="chip">
          {t('common.save')}
        </button>
      </form>
      <small id={`margin-hint-${shop.id}`} className="setting-hint">
        {t('more.marginHint')}
      </small>
      <label className="check">
        <input
          type="checkbox"
          checked={shop.keepPhotos !== false}
          onChange={async (e) => {
            await setKeepPhotos(shop.id, e.target.checked)
            toast(t('more.savedSetting'))
          }}
        />
        <span>
          {t('more.keepPhotos')}
          <small>{t('more.keepPhotosHint')}</small>
        </span>
      </label>
    </section>
  )
}
