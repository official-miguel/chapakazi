import { Camera, Check, ImageUp, Package, RotateCcw, ScanBarcode } from 'lucide-react'
import { useRef, useState } from 'react'
import type { Item } from '../db'
import { useI18n } from '../i18n'
import type { WordKey } from '../i18n'
import { AiFailure } from '../search/ai'
import { BLURRY_BELOW, identifyPhoto, LOW_CONFIDENCE, preparePhoto, readBarcodes } from '../search/image'
import type { PhotoResult, PreparedPhoto } from '../search/image'
import { useCatalog } from '../search/useCatalog'
import { useSession } from '../session'
import type { ItemPrefill } from './ItemForm'
import { Sheet } from './Sheet'

/** One product chosen from a photo for the stock flow. */
export type PhotoLine = { item?: Item; prefill?: ItemPrefill; qty: number; thumb: string }

type Props =
  | { mode: 'search'; onPick: (item: Item) => void; onCreate: (prefill: ItemPrefill) => void; onClose: () => void }
  | { mode: 'stock'; shopId: string; onLines: (lines: PhotoLine[]) => void; onClose: () => void }

type Phase =
  | { at: 'pick' }
  | { at: 'working' }
  | { at: 'blurry'; photo: PreparedPhoto; codes: string[] }
  | { at: 'result'; photo: PreparedPhoto; result: PhotoResult }
  | { at: 'error'; key: WordKey }

/** What the seller chose for each product seen: an item's id, "new", or "skip". */
type Choice = string | 'new' | 'skip'

/** Turns what the model saw into the start of a new-product form. */
const prefillFrom = (result: PhotoResult, index: number, photo: PreparedPhoto): ItemPrefill => {
  const g = result.products[index]?.guess
  return {
    name: g?.name ?? '',
    brand: g?.brand || undefined,
    category: g?.category || undefined,
    barcode: g?.barcode || (index === 0 ? result.unknownCode : undefined),
    keywords: g?.keywords,
    thumb: photo.thumb,
  }
}

/**
 * Photo search: take or choose a photo, then confirm which of the shop's items it shows.
 * In stock mode several products can be picked at once, each with how many were seen.
 */
export function PhotoSheet(props: Props) {
  const { t } = useI18n()
  const { shops } = useSession()
  const shopIds = props.mode === 'stock' ? [props.shopId] : shops.map((s) => s.id)
  const catalog = useCatalog(shopIds)
  const [phase, setPhase] = useState<Phase>({ at: 'pick' })
  const [choices, setChoices] = useState<Choice[]>([])
  const camera = useRef<HTMLInputElement>(null)
  const files = useRef<HTMLInputElement>(null)

  const identify = async (photo: PreparedPhoto, codes: string[]) => {
    setPhase({ at: 'working' })
    try {
      const result = await identifyPhoto(photo, codes, catalog?.items ?? [], catalog?.aliases ?? [])
      if (result.blurry && result.products.length === 0) {
        setPhase({ at: 'error', key: 'photo.blurry' })
        return
      }
      // A clear best match is picked for the seller; anything doubtful waits for them.
      setChoices(
        result.products.map((p) =>
          p.matches[0] && p.matches[0].confidence >= LOW_CONFIDENCE ? p.matches[0].item.id : p.matches.length === 0 ? 'new' : '',
        ),
      )
      setPhase({ at: 'result', photo, result })
    } catch (failure) {
      setPhase({ at: 'error', key: failure instanceof AiFailure ? failure.key : 'ai.failed' })
    }
  }

  const onFile = async (file: File | undefined) => {
    if (!file) return
    setPhase({ at: 'working' })
    try {
      const [photo, codes] = await Promise.all([preparePhoto(file), readBarcodes(file)])
      // A barcode needs no sharp picture of the label, so only warn when none was read.
      if (photo.sharpness < BLURRY_BELOW && codes.length === 0) setPhase({ at: 'blurry', photo, codes })
      else await identify(photo, codes)
    } catch {
      setPhase({ at: 'error', key: 'ai.badFile' })
    }
  }

  const retake = () => {
    setPhase({ at: 'pick' })
    camera.current?.click()
  }

  const inputs = (
    <>
      <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
      <input ref={files} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => void onFile(e.target.files?.[0])} />
    </>
  )

  const title = t(props.mode === 'stock' ? 'photo.stockTitle' : 'photo.title')

  if (phase.at === 'pick' || phase.at === 'error') {
    return (
      <Sheet title={title} onClose={props.onClose}>
        {inputs}
        {phase.at === 'error' ? (
          <p className="field-error" role="alert">
            {t(phase.key)}
          </p>
        ) : (
          <p className="sheet-text">{t('photo.hint')}</p>
        )}
        <button type="button" className="btn btn-primary" onClick={() => camera.current?.click()}>
          <Camera size={22} aria-hidden /> {t('photo.take')}
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => files.current?.click()}>
          <ImageUp size={22} aria-hidden /> {t('photo.upload')}
        </button>
      </Sheet>
    )
  }

  if (phase.at === 'working') {
    return (
      <Sheet title={title} onClose={props.onClose}>
        <p className="sheet-text" role="status">
          {t('photo.working')}
        </p>
        <div aria-hidden>
          <div className="skeleton-row" />
          <div className="skeleton-row" />
          <div className="skeleton-row" />
        </div>
      </Sheet>
    )
  }

  if (phase.at === 'blurry') {
    return (
      <Sheet title={title} onClose={props.onClose}>
        {inputs}
        <img className="photo-preview" src={phase.photo.thumb} alt="" />
        <p className="field-error" role="alert">
          {t('photo.blurry')}
        </p>
        <button type="button" className="btn btn-primary" onClick={retake}>
          <RotateCcw size={20} aria-hidden /> {t('photo.retake')}
        </button>
        <button type="button" className="btn btn-quiet" onClick={() => void identify(phase.photo, phase.codes)}>
          {t('photo.continue', { n: 1 })}
        </button>
      </Sheet>
    )
  }

  const { photo, result } = phase
  const chosen = choices.filter((c) => c && c !== 'skip').length
  const ready = choices.length > 0 && choices.every((c) => c !== '') && chosen > 0

  const finish = () => {
    if (props.mode !== 'stock') return
    props.onLines(
      result.products.flatMap((p, i): PhotoLine[] => {
        const c = choices[i]
        if (!c || c === 'skip') return []
        if (c === 'new') return [{ prefill: prefillFrom(result, i, photo), qty: p.guess.count, thumb: photo.thumb }]
        const item = p.matches.find((m) => m.item.id === c)?.item
        return item ? [{ item, qty: p.guess.count, thumb: photo.thumb }] : []
      }),
    )
  }

  return (
    <Sheet title={title} onClose={props.onClose}>
      {inputs}
      <img className="photo-preview" src={photo.thumb} alt="" />
      {result.blurry && <p className="field-note">{t('photo.blurry')}</p>}
      {result.via === 'barcode' && (
        <p className="field-note">
          <ScanBarcode size={16} aria-hidden /> {t('photo.barcode')}
        </p>
      )}
      {result.products.length === 0 && <p className="field-error">{t('photo.nothing')}</p>}

      {result.products.map((product, i) => {
        const low = !product.matches[0] || product.matches[0].confidence < LOW_CONFIDENCE
        const choose = (c: Choice) => setChoices((all) => all.map((x, k) => (k === i ? c : x)))
        return (
          <section key={i} className="photo-product" aria-label={t('photo.seen', { name: product.guess.name })}>
            <h3 className="photo-seen">
              {t('photo.seen', { name: product.guess.name })}
              {product.guess.count > 1 && <span className="list-sub"> · {t('photo.seenCount', { n: product.guess.count })}</span>}
            </h3>
            {product.matches.length > 0 && <p className="list-sub">{t('photo.matches')}</p>}
            {low && product.matches.length > 0 && <p className="field-note">{t('photo.lowConfidence')}</p>}
            <div className="list" role={props.mode === 'stock' ? 'radiogroup' : undefined}>
              {product.matches.map(({ item, confidence }) => {
                const thumb = catalog?.thumbs.get(item.id)
                const on = choices[i] === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="list-row"
                    role={props.mode === 'stock' ? 'radio' : undefined}
                    aria-checked={props.mode === 'stock' ? on : undefined}
                    aria-current={on || undefined}
                    onClick={() => (props.mode === 'search' ? props.onPick(item) : choose(item.id))}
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
                      <span className={confidence >= LOW_CONFIDENCE ? 'list-sub' : 'list-sub ink-amber'}>
                        {t('photo.sure', { pct: Math.round(confidence * 100) })}
                      </span>
                    </span>
                    {on && <Check size={22} className="ink-green" aria-hidden />}
                  </button>
                )
              })}
            </div>
            <div className="btn-pair">
              <button
                type="button"
                className={choices[i] === 'new' ? 'btn btn-quiet chip-on' : 'btn btn-quiet'}
                aria-pressed={props.mode === 'stock' ? choices[i] === 'new' : undefined}
                onClick={() => (props.mode === 'search' ? props.onCreate(prefillFrom(result, i, photo)) : choose('new'))}
              >
                {t('photo.noneOfThese')}
              </button>
              {props.mode === 'stock' && result.products.length > 1 && (
                <button type="button" className="btn btn-quiet" aria-pressed={choices[i] === 'skip'} onClick={() => choose('skip')}>
                  {t('photo.skip')}
                </button>
              )}
            </div>
          </section>
        )
      })}

      {props.mode === 'stock' && result.products.length > 0 && (
        <button type="button" className="btn btn-primary" disabled={!ready} onClick={finish}>
          {t('photo.continue', { n: chosen })}
        </button>
      )}
      <button type="button" className="btn btn-quiet" onClick={retake}>
        <RotateCcw size={20} aria-hidden /> {t('photo.retake')}
      </button>
    </Sheet>
  )
}
