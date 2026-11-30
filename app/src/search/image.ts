import type { Item, VoiceAlias } from '../db'
import { blobToBase64, callAi, defaultDeps } from './ai'
import type { AiDeps, ProductGuess, VisionResult } from './ai'
import { scoreItem, searchItems } from './fuzzy'

// Image search: photo -> (barcode? exact match) -> (else) vision model guess -> fuzzy match
// against the shop's own items -> top 5 with a confidence the seller confirms.
//
// Photos are shrunk on the phone to at most 1024 px JPEG before upload (about 100-200 KB),
// which keeps slow connections usable and AI cost low. The server does not keep them.

export const MAX_SIDE = 1024
export const THUMB_SIDE = 200

/** A photo ready to send: base64 JPEG plus what was learned on the phone. */
export type PreparedPhoto = {
  base64: string
  mime: 'image/jpeg'
  /** A small copy, kept only if the seller saves it as the item's photo. */
  thumb: string
  /** 0+; under BLURRY_BELOW the photo is probably too blurry to read. */
  sharpness: number
}

/** Below this the seller is told the photo looks blurry and may want to retake it. */
export const BLURRY_BELOW = 60

/**
 * How sharp a photo is: the variance of a simple edge filter (Laplacian) over grey levels.
 * Blurry photos have soft edges and score low. `grey` is one value 0-255 per pixel.
 */
export function sharpnessOf(grey: Uint8ClampedArray | number[], width: number, height: number): number {
  let sum = 0
  let sumSq = 0
  let n = 0
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      const v = 4 * grey[i] - grey[i - 1] - grey[i + 1] - grey[i - width] - grey[i + width]
      sum += v
      sumSq += v * v
      n++
    }
  }
  if (n === 0) return 0
  const mean = sum / n
  return sumSq / n - mean * mean
}

function draw(bitmap: ImageBitmap, maxSide: number): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  return canvas
}

const toBlob = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not compress photo'))), 'image/jpeg', quality),
  )

/** Shrinks and compresses a photo from the camera or file picker. Runs in the browser only. */
export async function preparePhoto(file: Blob): Promise<PreparedPhoto> {
  if (!/^image\//.test(file.type)) throw new Error('not an image')
  const bitmap = await createImageBitmap(file)
  try {
    const main = draw(bitmap, MAX_SIDE)
    const small = draw(bitmap, THUMB_SIDE)
    // Sharpness is judged on a 256 px grey copy: quick, and the same scale for every photo.
    const probe = draw(bitmap, 256)
    const ctx = probe.getContext('2d')!
    const rgba = ctx.getImageData(0, 0, probe.width, probe.height).data
    const grey = new Uint8ClampedArray(probe.width * probe.height)
    for (let i = 0; i < grey.length; i++) grey[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]
    return {
      base64: await blobToBase64(await toBlob(main, 0.8)),
      mime: 'image/jpeg',
      thumb: small.toDataURL('image/jpeg', 0.7),
      sharpness: sharpnessOf(grey, probe.width, probe.height),
    }
  } finally {
    bitmap.close()
  }
}

// ---- barcodes ---------------------------------------------------------------------------------

type Detector = { detect: (source: ImageBitmapSource) => Promise<{ rawValue: string }[]> }
type DetectorClass = new (opts?: { formats?: string[] }) => Detector

/**
 * Reads barcodes and QR codes with the browser's own BarcodeDetector (Chrome on Android has it).
 * Returns [] where it is missing; the vision model then also reads printed barcode digits.
 */
export async function readBarcodes(file: Blob): Promise<string[]> {
  const Klass = (globalThis as { BarcodeDetector?: DetectorClass }).BarcodeDetector
  if (!Klass) return []
  try {
    const bitmap = await createImageBitmap(file)
    try {
      const found = await new Klass({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'] }).detect(bitmap)
      return [...new Set(found.map((f) => f.rawValue.trim()).filter(Boolean))]
    } finally {
      bitmap.close()
    }
  } catch {
    return []
  }
}

// ---- matching ---------------------------------------------------------------------------------

export type PhotoMatch = { item: Item; confidence: number }

/** One product seen in the photo, with the shop's items that may be it. */
export type PhotoProduct = { guess: ProductGuess; matches: PhotoMatch[] }

export type PhotoResult = {
  /** How it was found: an exact barcode match skips the AI entirely. */
  via: 'barcode' | 'vision'
  products: PhotoProduct[]
  blurry: boolean
  /** A code that was read but is not in the shop yet (offer it on the new product form). */
  unknownCode?: string
}

type Aliases = Pick<VoiceAlias, 'phrase' | 'target' | 'targetId'>[]

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const isCodeMatch = (code: string, item: Item) => !item.archived && scoreItem(code, item).via === 'code'

/**
 * Ranks the shop's items for one guess. Several searches are tried (full name, brand + size,
 * keywords) and the best score for each item is kept, then scaled by how sure the model was.
 */
export function matchGuess(guess: ProductGuess, items: Item[], aliases: Aliases = [], limit = 5): PhotoMatch[] {
  const best = new Map<string, PhotoMatch>()
  const keep = (item: Item, score: number) => {
    const prev = best.get(item.id)
    if (!prev || score > prev.confidence) best.set(item.id, { item, confidence: score })
  }
  if (guess.barcode) {
    for (const item of items) if (isCodeMatch(guess.barcode, item)) keep(item, 1)
  }
  const queries = [
    guess.name,
    [guess.brand, guess.brand ? guess.name.replace(new RegExp(escapeRegExp(guess.brand), 'i'), '') : guess.name, guess.size].join(' '),
    [guess.brand, guess.size].join(' '),
    ...guess.keywords.map((k) => [k, guess.size].join(' ')),
  ]
    .map((q) => q.replace(/\s+/g, ' ').trim())
    .filter((q, i, all) => q.length >= 2 && all.indexOf(q) === i)
  // The model's own certainty counts for 40%: a perfect name match on a shaky guess is not 100%.
  const trust = 0.6 + 0.4 * guess.confidence
  queries.forEach((q, i) => {
    // The full name is the strongest signal; brand+size and keywords count a little less.
    const weight = i === 0 ? 1 : 0.9
    for (const hit of searchItems(q, items, aliases, limit * 2)) keep(hit.item, Math.round(hit.score * weight * trust * 100) / 100)
  })
  return [...best.values()].sort((a, b) => b.confidence - a.confidence).slice(0, limit)
}

/** Under this, the app says "not sure" and leads with "None of these, create new product". */
export const LOW_CONFIDENCE = 0.6

/**
 * The whole image-search flow for a prepared photo.
 * `codes` are barcodes read on the phone; an exact match returns at once, with no AI call.
 */
export async function identifyPhoto(
  photo: Pick<PreparedPhoto, 'base64' | 'mime'>,
  codes: string[],
  items: Item[],
  aliases: Aliases = [],
  deps: AiDeps = defaultDeps(),
): Promise<PhotoResult> {
  for (const code of codes) {
    const exact = items.filter((item) => isCodeMatch(code, item))
    if (exact.length) {
      const guess: ProductGuess = { name: exact[0].name, brand: exact[0].brand ?? '', category: exact[0].category ?? '', size: '', keywords: [], barcode: code, count: 1, confidence: 1 }
      return { via: 'barcode', products: [{ guess, matches: exact.slice(0, 5).map((item) => ({ item, confidence: 1 })) }], blurry: false }
    }
  }
  const vision = await callAi<VisionResult>('identify', { image: photo.base64, mime: photo.mime }, deps)
  const products = (vision.products ?? []).map((guess) => ({
    // A barcode read on the phone is more reliable than one the model read from the picture.
    guess: codes[0] && !guess.barcode ? { ...guess, barcode: codes[0] } : guess,
    matches: matchGuess(codes[0] && !guess.barcode ? { ...guess, barcode: codes[0] } : guess, items, aliases),
  }))
  return { via: 'vision', products, blurry: vision.blurry === true, unknownCode: codes[0] }
}
