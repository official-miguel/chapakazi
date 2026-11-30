import { db } from './db'

// Item photos are small thumbnails (about 200 px, ~15 KB) kept so search results show a picture.
// The full-size photo sent for identification is never stored, on the phone or the server.
// Retention: the owner can turn "Keep item photos" off, which empties every photo of the shop
// (an emptied record syncs, so other phones and the server lose the picture too).

/** Saves an item's thumbnail, unless the shop has turned photos off. */
export async function saveItemPhoto(businessId: string, itemId: string, thumb: string): Promise<void> {
  const shop = await db.businesses.get(businessId)
  if (shop?.keepPhotos === false || !thumb.startsWith('data:image/')) return
  await db.itemPhotos.put({ id: itemId, businessId, thumb, updatedAt: Date.now() })
}

/** Turns photo keeping on or off for a shop. Off empties all its photos. */
export async function setKeepPhotos(businessId: string, keep: boolean): Promise<void> {
  const now = Date.now()
  await db.transaction('rw', db.businesses, db.itemPhotos, async () => {
    await db.businesses.update(businessId, { keepPhotos: keep, updatedAt: now })
    if (keep) return
    await db.itemPhotos.where('businessId').equals(businessId).modify({ thumb: '', updatedAt: now })
  })
}
