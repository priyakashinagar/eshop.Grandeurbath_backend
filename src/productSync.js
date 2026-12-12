// Keeps the website's products in step with the company product API (the ERP):
//   GET https://api.gb-itpl.in/api/product/all  ->  { success, count, data: [ { Product_code, Product_Description, ... } ] }
//
// The ERP list is large and slow (about 2,000 products, 2 MB, 10-15 s), so the website never calls it directly.
// A sync copies it into the products collection; the website and admin read from there.
//
// Who owns which field:
// - ERP (overwritten on every sync): name, brand, type, colour, MRP, stock, category, series, GST, ERP image, raw ERP figures
// - Admin panel (never overwritten): website discount and price, show on website, order, description, highlights,
//   photos, video, tag. Exception: when the ERP itself changes Product_show_ecommerce or Product_ecom_discount,
//   that new value is applied, so the ERP can still switch a product on or off.
import { config } from './config.js'
import { Brand, Category, Product, Review, Setting } from './models/index.js'
import { emit } from './events.js'
import { notifyBackInStock } from './services.js'

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const text = (v) => (typeof v === 'string' ? v.trim() : '')

// "CP- Polished Chrome" -> "Polished Chrome"; "NA- Not applicable" -> ''
export function cleanColor(v) {
  const s = text(v)
  if (!s || /^na\b/i.test(s) || /not applicable/i.test(s)) return ''
  return s.replace(/^[A-Z0-9]{1,4}\s*-\s*/, '').trim()
}

// ERP names are often ALL CAPS ("SHOWER ARM 410mm"); show them in title case, keeping codes and sizes as they are
export function cleanName(v) {
  const s = text(v).replace(/\s+/g, ' ').replace(/,\s*$/, '')
  const words = s.split(' ').filter((w) => /^[A-Za-z]{3,}$/.test(w))
  if (!words.length || words.filter((w) => w === w.toUpperCase()).length / words.length < 0.6) return s
  const small = new Set(['and', 'or', 'with', 'w', 'for', 'of', 'in', 'to', 'the', 'a'])
  return s
    .split(' ')
    .map((w, i) => {
      if (/\d/.test(w) || w.length <= 2 && !small.has(w.toLowerCase())) return w // codes, sizes, abbreviations
      const lower = w.toLowerCase()
      if (i > 0 && small.has(lower)) return lower
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join(' ')
}

// Images on this computer or a local network (e.g. http://localhost:5173/...) only work on the PC that saved them,
// and browsers ask shoppers for a permission when a site loads them, so they are ignored
const LOCAL_HOST = /^(https?:)?\/\/(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|\[::1\])(?=[:/]|$)/i
// http:// photos are blocked on the https website (mixed content), so they are asked for over https
export const publicImage = (url) => (url && !LOCAL_HOST.test(url) ? url.replace(/^http:\/\//i, 'https://') : undefined)

export const priceFor = (mrp, discount) => Math.round(mrp * (1 - Math.min(Math.max(discount || 0, 0), 100) / 100))

// One ERP row -> the fields the ERP owns
export function mapErpProduct(e) {
  const category = text(e.Product_Category) || 'Other'
  const sub = text(e.Product_Sub_Category) || category
  const fresh = num(e.Product_Fresh_Stock)
  const onHold = num(e.Product_On_Hold_Qty)
  return {
    code: text(e.Product_code),
    name: cleanName(e.Product_Description) || text(e.Product_code),
    brand: text(e.Product_Brand) || 'General',
    type: text(e.Product_Type) || sub,
    color: cleanColor(e.Product_Color) || undefined,
    mrp: Math.max(0, num(e.Product_mrp)),
    stock: Math.max(0, fresh - onHold), // available to sell online
    group: slugify(category),
    cat: slugify(`${category}-${sub}`),
    series: text(e.Product_Series) && text(e.Product_Series) !== 'Generic' ? text(e.Product_Series) : undefined,
    gst: num(e.Product_gst) || undefined,
    erpImage: publicImage(text(e.Prod_image)),
    erp: {
      id: text(e._id),
      prodId: text(e.Prod_ID),
      category,
      subCategory: sub,
      flag: text(e.Product_Flag),
      freshStock: fresh,
      onHold,
      showroomStock: num(e.Prod_Showroom_stock),
      damageStock: num(e.Product_Damage_stock),
      sampleStock: num(e.Product_sample_stock),
      orderedQty: num(e.Product_Ordered_Quantity),
      inTransitQty: num(e.Product_In_Transit_Quantity),
      saleDiscountLow: num(e.Product_Discount_sale_low),
      saleDiscountHigh: num(e.Product_discount_sale_high),
      ecomDiscount: e.Product_ecom_discount === undefined || e.Product_ecom_discount === null ? undefined : num(e.Product_ecom_discount),
      showEcommerce: typeof e.Product_show_ecommerce === 'boolean' ? e.Product_show_ecommerce : undefined,
      notes: text(e.Product_Notes) || undefined,
      mustOrder: text(e.Product_mustorder) && text(e.Product_mustorder) !== 'NA' ? text(e.Product_mustorder) : undefined,
      fragile: Boolean(e.Product_fragile),
      updatedAt: e.updatedAt ? new Date(e.updatedAt) : undefined,
    },
    _categoryLabel: category,
    _subLabel: sub,
  }
}

async function fetchErpProducts() {
  const res = await fetch(config.productApi.url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(config.productApi.timeoutMs) })
  if (!res.ok) throw new Error(`Product API answered ${res.status}`)
  const body = await res.json()
  if (!body?.success || !Array.isArray(body.data)) throw new Error('Product API returned an unexpected response')
  return body.data
}

// Demo products and categories from the seed are hidden once real products arrive
const DEMO_BRANDS = ['Grandeur Bath', 'Ishan Tubes', 'AquaMax', 'Kami']
async function hideDemoOnce(settings) {
  if (settings?.demoHidden) return 0
  const out = await Product.updateMany({ source: { $exists: false } }, { $set: { showOnWebsite: false } })
  const real = { source: { $in: ['erp', 'manual'] } }
  const used = new Set(await Product.distinct('cat', real))
  const groups = new Set(await Product.distinct('group', real))
  await Category.updateMany({ key: { $nin: [...used, ...groups] } }, { $set: { active: false } })
  const erpBrands = await Product.distinct('brand', { source: 'erp' })
  await Brand.updateMany({ name: { $in: DEMO_BRANDS.filter((b) => !erpBrands.includes(b)) } }, { $set: { active: false } })
  await Setting.updateOne({ key: 'website' }, { $set: { demoHidden: true } }, { upsert: true })
  return out.modifiedCount
}

// Runs a full sync. Returns the status object that is also saved on the website settings.
export async function syncProducts({ by = 'system', rows } = {}) {
  const started = Date.now()
  const now = new Date()
  // Only one sync at a time, also across serverless instances (the lock expires after 10 minutes)
  const lock = await Setting.findOneAndUpdate(
    { key: 'website', $or: [{ productSyncLock: null }, { productSyncLock: { $lt: new Date(started - 10 * 60 * 1000) } }] },
    { $set: { productSyncLock: now } },
    { returnDocument: 'before' },
  )
  if (!lock) {
    const exists = await Setting.exists({ key: 'website' })
    if (exists) return { ok: false, running: true, message: 'A product sync is already running. Please wait a minute.' }
    await Setting.create({ key: 'website', productSyncLock: now })
  }

  try {
    const data = rows || (await fetchErpProducts())
    const mapped = data.map(mapErpProduct).filter((p) => p.code && p.mrp > 0)
    const existing = new Map((await Product.find({ code: { $in: mapped.map((p) => p.code) } }).select('code slug stock source websiteDiscount erp.ecomDiscount erp.showEcommerce showOnWebsite')).map((p) => [p.code, p]))
    const slugs = new Set(await Product.distinct('slug'))
    const restocked = []
    const ops = []
    const demoTaken = [] // demo products whose SKU turned out to be a real ERP product

    for (const { _categoryLabel, _subLabel, ...p } of mapped) {
      const old = existing.get(p.code)
      const set = { ...p, source: 'erp', syncedAt: now }
      // ERP changed its own e-commerce switches: apply them; otherwise keep the admin's choices
      if (p.erp.ecomDiscount !== undefined && p.erp.ecomDiscount !== old?.erp?.ecomDiscount) set.websiteDiscount = p.erp.ecomDiscount
      if (p.erp.showEcommerce !== undefined && p.erp.showEcommerce !== old?.erp?.showEcommerce) set.showOnWebsite = p.erp.showEcommerce
      set.price = priceFor(p.mrp, set.websiteDiscount ?? old?.websiteDiscount)
      if (old && old.stock <= 0 && p.stock > 0) restocked.push(old.slug)

      if (old && !old.source) {
        // A demo product with a real SKU: drop its demo photos, text and made-up rating
        demoTaken.push(old.slug)
        Object.assign(set, { images: [], highlights: [], rating: 0, reviewsCount: 0, sold: 0, showOnWebsite: set.showOnWebsite ?? true })
        ops.push({ updateOne: { filter: { code: p.code }, update: { $set: set, $unset: { description: 1, tag: 1, art: 1, material: 1, size: 1, capacity: 1, warranty: 1, weight: 1, video: 1, dims: 1 } } } })
      } else if (old) {
        ops.push({ updateOne: { filter: { code: p.code }, update: { $set: set } } })
      } else {
        let slug = slugify(`${p.name}-${p.code}`) || slugify(p.code)
        while (slugs.has(slug)) slug = `${slug}-${p.code.length}`
        slugs.add(slug)
        ops.push({
          insertOne: {
            document: { ...set, slug, showOnWebsite: set.showOnWebsite ?? true, active: true, images: [], highlights: [], websiteOrder: 0 },
          },
        })
      }
    }
    // Products that disappeared from the ERP are hidden, not deleted (old orders still point to them)
    const gone = await Product.updateMany({ source: 'erp', code: { $nin: mapped.map((p) => p.code) }, showOnWebsite: true }, { $set: { showOnWebsite: false } })

    let created = 0
    let updated = 0
    for (let i = 0; i < ops.length; i += 500) {
      const res = await Product.bulkWrite(ops.slice(i, i + 500), { ordered: false })
      created += res.insertedCount
      updated += res.modifiedCount
    }

    // Categories and brands from the ERP: added when missing, admin edits are kept
    // Category photo: the first in-stock product with a photo (their photos are the best kept), else any photo
    const pickImage = (c, p) => {
      if (!p.erpImage || c.inStockImage) return
      if (p.stock > 0) Object.assign(c, { image: p.erpImage, inStockImage: true })
      else c.image ||= p.erpImage
    }
    const groups = new Map()
    mapped.forEach((p) => {
      const g = groups.get(p.group) || { label: p._categoryLabel, count: 0, image: undefined, subs: new Map() }
      g.count += 1
      pickImage(g, p)
      const s = g.subs.get(p.cat) || { label: p._subLabel, count: 0, image: undefined }
      s.count += 1
      pickImage(s, p)
      g.subs.set(p.cat, s)
      groups.set(p.group, g)
    })
    const catOps = []
    ;[...groups].sort((a, b) => b[1].count - a[1].count).forEach(([key, g], gi) => {
      catOps.push({ updateOne: { filter: { key }, update: { $setOnInsert: { key, label: g.label, parent: null, image: g.image, order: gi, active: true } }, upsert: true } })
      // A category that got a local-only image from an earlier sync gets a usable one
      catOps.push({ updateOne: { filter: { key, image: LOCAL_HOST }, update: g.image ? { $set: { image: g.image } } : { $unset: { image: 1 } } } })
      ;[...g.subs].sort((a, b) => b[1].count - a[1].count).forEach(([skey, s], si) => {
        catOps.push({ updateOne: { filter: { key: skey }, update: { $setOnInsert: { key: skey, label: s.label, parent: key, image: s.image, order: si, active: true } }, upsert: true } })
        catOps.push({ updateOne: { filter: { key: skey, image: LOCAL_HOST }, update: s.image ? { $set: { image: s.image } } : { $unset: { image: 1 } } } })
      })
    })
    if (catOps.length) await Category.bulkWrite(catOps, { ordered: false })
    const brandCounts = new Map()
    mapped.forEach((p) => brandCounts.set(p.brand, (brandCounts.get(p.brand) || 0) + 1))
    const brandOps = [...brandCounts]
      .filter(([name]) => name !== 'General')
      .sort((a, b) => b[1] - a[1])
      .map(([name], i) => ({ updateOne: { filter: { name }, update: { $setOnInsert: { name, order: i, active: true } }, upsert: true } }))
    if (brandOps.length) await Brand.bulkWrite(brandOps, { ordered: false })

    // Reviews written for the demo version of these products are not real: hide them
    if (demoTaken.length) await Review.updateMany({ product: { $in: demoTaken } }, { $set: { approved: false } })

    const settings = await Setting.findOne({ key: 'website' }).lean()
    const demoHidden = mapped.length ? await hideDemoOnce(settings) : 0
    if (restocked.length) await notifyBackInStock(restocked)

    const status = {
      ok: true,
      at: now,
      by,
      durationMs: Date.now() - started,
      received: data.length,
      total: mapped.length,
      skipped: data.length - mapped.length,
      created,
      updated,
      hiddenMissing: gone.modifiedCount,
      demoHidden,
      demoReplaced: demoTaken.length,
      categories: groups.size,
      subCategories: [...groups.values()].reduce((n, g) => n + g.subs.size, 0),
      brands: brandCounts.size,
    }
    await Setting.updateOne({ key: 'website' }, { $set: { productSync: status, productSyncLock: null } })
    emit('product.synced', { actor: { type: by === 'system' ? 'system' : 'admin' }, entity: { type: 'product', id: 'sync' }, data: status })
    return status
  } catch (err) {
    const status = { ok: false, at: now, by, durationMs: Date.now() - started, error: err.name === 'TimeoutError' ? 'The product API did not answer in time' : err.message }
    const prev = (await Setting.findOne({ key: 'website' }).lean())?.productSync || {}
    await Setting.updateOne({ key: 'website' }, { $set: { productSyncLock: null, productSync: { ...prev, lastError: status } } })
    emit('product.sync_failed', { actor: { type: by === 'system' ? 'system' : 'admin' }, entity: { type: 'product', id: 'sync' }, data: status })
    return status
  }
}

export async function syncStatus() {
  const s = await Setting.findOne({ key: 'website' }).lean()
  const [erp, manual, other, shown] = await Promise.all([
    Product.countDocuments({ source: 'erp' }),
    Product.countDocuments({ source: 'manual' }),
    Product.countDocuments({ source: { $exists: false } }),
    Product.countDocuments({ active: true, showOnWebsite: true }),
  ])
  return { ...(s?.productSync || {}), running: Boolean(s?.productSyncLock && Date.now() - new Date(s.productSyncLock) < 10 * 60 * 1000), apiUrl: config.productApi.url, everyHours: config.productApi.everyHours, counts: { erp, manual, demo: other, shown } }
}

// Sync when the last good sync is older than the configured interval (used on start-up and by the timer)
export async function syncIfStale() {
  if (!config.productApi.url) return null
  const s = await Setting.findOne({ key: 'website' }).lean()
  const last = s?.productSync?.at ? new Date(s.productSync.at).getTime() : 0
  if (Date.now() - last < config.productApi.everyHours * 3600 * 1000) return null
  return syncProducts({ by: 'system' })
}
