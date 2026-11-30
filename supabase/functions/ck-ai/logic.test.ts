import { describe, expect, it } from 'vitest'
import { base64Bytes, checkAudio, checkImage, cleanEstimate, cleanVision, firstJson, MAX_IMAGE_BYTES } from './logic'

const jpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD' + 'A'.repeat(100)

describe('checkImage', () => {
  it('accepts a small JPEG, with or without a data: prefix', () => {
    expect(checkImage({ image: jpeg, mime: 'image/jpeg' }).ok).toBe(true)
    expect(checkImage({ image: `data:image/jpeg;base64,${jpeg}`, mime: 'image/jpeg' }).ok).toBe(true)
  })
  it('refuses other file types, fake photos and big files', () => {
    expect(checkImage({ image: jpeg, mime: 'image/gif' })).toMatchObject({ ok: false, status: 415 })
    expect(checkImage({ image: jpeg, mime: 'image/png' })).toMatchObject({ ok: false, status: 400 })
    expect(checkImage({ image: 'not base64!!', mime: 'image/jpeg' })).toMatchObject({ ok: false, status: 400 })
    const big = '/9j/' + 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8)
    expect(checkImage({ image: big, mime: 'image/jpeg' })).toMatchObject({ ok: false, status: 413 })
    expect(checkImage(null)).toMatchObject({ ok: false, status: 400 })
  })
})

describe('checkAudio', () => {
  it('accepts browser recordings and reads the language', () => {
    expect(checkAudio({ audio: 'GkXfo59ChoEBQveBAULygQRC', mime: 'audio/webm;codecs=opus', lang: 'sw' })).toMatchObject({
      ok: true,
      value: { mime: 'audio/webm', lang: 'sw' },
    })
    expect(checkAudio({ audio: 'AAAA', mime: 'video/mp4' })).toMatchObject({ ok: false, status: 415 })
  })
})

describe('base64Bytes', () => {
  it('counts decoded bytes', () => {
    expect(base64Bytes('AAAA')).toBe(3)
    expect(base64Bytes('AAA=')).toBe(2)
    expect(base64Bytes('AA==')).toBe(1)
  })
})

describe('cleanVision', () => {
  it('keeps good fields and clamps bad ones', () => {
    const out = cleanVision({
      blurry: false,
      products: [
        { name: '  Blue  Band 250g ', brand: 'Upfield', category: 'Spreads', size: '250g', keywords: ['margarine', 7], barcode: '6161-1015', count: 3.4, confidence: 1.7 },
        { name: '', brand: 'x' },
        'junk',
      ],
    })
    expect(out.products).toEqual([
      { name: 'Blue Band 250g', brand: 'Upfield', category: 'Spreads', size: '250g', keywords: ['margarine'], barcode: '61611015', count: 3, confidence: 1 },
    ])
  })
  it('never throws on rubbish', () => {
    expect(cleanVision(undefined)).toEqual({ products: [], blurry: false })
    expect(cleanVision({ products: 'x', blurry: 'yes' })).toEqual({ products: [], blurry: false })
  })
})

describe('estimates', () => {
  it('reads JSON out of a text reply and checks the range', () => {
    const raw = firstJson('Here you go: {"low": 170, "high": 210, "sources": ["https://a.example/x", "http://insecure"]} thanks')
    expect(cleanEstimate(raw, 'KES')).toEqual({ low: 170, high: 210, currency: 'KES', sources: ['https://a.example/x'] })
    expect(cleanEstimate({ low: 0, high: 0 }, 'KES')).toBeNull()
    expect(cleanEstimate({ low: 300, high: 100 }, 'KES')).toBeNull()
    expect(firstJson('no json')).toBeNull()
  })
})
