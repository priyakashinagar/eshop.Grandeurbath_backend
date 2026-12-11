import { Router } from 'express'
import { z } from 'zod'
import { Coupon, Enquiry, Order, ORDER_STATUSES, Product, Question, Review, Setting, Subscriber } from '../models/index.js'
import { HttpError, requireAdmin, validate } from '../middleware.js'
import { getWebsiteSettings, restoreStock, notifyBackInStock, websiteFilter } from '../services.js'
import { emit } from '../events.js'
import { diff } from '../logging.js'
import { startRefund } from './orders.js'
import { config } from '../config.js'
import { dispatchMessage } from '../mail.js'
import { priceFor, syncProducts, syncStatus } from '../productSync.js'

const r = Router()
r.use('/admin', requireAdmin)

const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')

/* ---------- Website settings: how many products the website may show ---------- */

r.get('/admin/settings', async (_req, res) => {
  const settings = await getWebsiteSettings()
  // Counting is enough here; the website shows the allowed products up to the admin's limit
  const [visible, outOfStock] = await Promise.all([
    Product.countDocuments(websiteFilter(settings)),
    Product.countDocuments({ active: true, showOnWebsite: true, stock: { $lte: 0 } }),
  ])
  const shown = settings.maxWebsiteProducts > 0 ? Math.min(visible, settings.maxWebsiteProducts) : visible
  res.json({ ok: true, settings, counts: { allowed: visible, shownOnWebsite: shown, outOfStock }, websiteUrl: config.websiteUrl })
})

// Any field can be sent on its own, e.g. { maxWebsiteProducts: 50 } or { freeAbove: 1499, codLimit: 30000 }
r.put(
  '/admin/settings',
  validate(
    z.object({
      maxWebsiteProducts: z.number().int().min(0).max(100000).optional(),
      freeAbove: z.number().min(0).optional(),
      deliveryCharge: z.number().min(0).optional(),
      codLimit: z.number().min(0).optional(),
      gstRate: z.number().min(0).max(28).optional(),
      returnDays: z.number().int().min(0).max(60).optional(),
      unserviceablePincodes: z.array(z.string().trim().regex(/^[0-9]{2,6}$/, 'Use a pincode or its first 2 to 5 digits')).max(5000).optional(),
      announcement: z.string().trim().max(200).optional(),
      hideOutOfStock: z.boolean().optional(),
    }),
  ),
  async (req, res) => {
    const before = await getWebsiteSettings()
    await Setting.updateOne({ key: 'website' }, { $set: req.body }, { upsert: true })
    const after = await getWebsiteSettings()
    emit('settings.updated', { entity: { type: 'settings', id: 'website' }, changes: diff(before, after, Object.keys(req.body)) })
    res.json({ ok: true, settings: after })
  },
)

/* ---------- Products ---------- */

const productFields = z.object({
  code: z.string().trim().min(1).max(40),
  name: z.string().trim().min(2).max(200),
  brand: z.string().trim().min(1).max(80),
  group: z.string().trim().min(1).max(40),
  cat: z.string().trim().min(1).max(40),
  type: z.string().trim().min(1).max(80),
  mrp: z.number().min(0),
  price: z.number().min(0),
  stock: z.number().int().min(0).optional(), // no default here: edits that leave it out must keep the stock
  material: z.string().trim().max(80).optional(),
  color: z.string().trim().max(80).optional(),
  size: z.string().trim().max(80).optional(),
  capacity: z.string().trim().max(80).optional(),
  dims: z.array(z.number().min(0)).length(3).optional(),
  weight: z.number().min(0).optional(),
  warranty: z.string().trim().max(80).optional(),
  images: z.array(z.string().trim().max(500)).max(20).optional(),
  video: z.string().trim().max(500).optional(),
  art: z.object({ kind: z.string().max(20), color: z.string().max(20) }).optional(),
  tag: z.string().trim().max(30).optional(),
  description: z.string().trim().max(5000).optional(),
  highlights: z.array(z.string().trim().max(200)).max(20).optional(),
  active: z.boolean().optional(),
  showOnWebsite: z.boolean().optional(),
  websiteOrder: z.number().int().optional(),
  websiteDiscount: z.number().min(0).max(100).nullable().optional(), // % off MRP; sets the price of ERP products
})

// These come from the ERP for synced products and are overwritten on every sync, so edits to them are ignored
const ERP_FIELDS = ['code', 'name', 'brand', 'group', 'cat', 'type', 'mrp', 'stock', 'color']

const adminView = (p) => ({
  ...p.toPublic(),
  _id: p._id,
  active: p.active,
  showOnWebsite: p.showOnWebsite,
  websiteOrder: p.websiteOrder,
  description: p.description,
  source: p.source || 'demo',
  ownImages: p.images, // photos added in the admin (toPublic falls back to the ERP image)
  erpImage: p.erpImage,
  websiteDiscount: p.websiteDiscount ?? null,
  gst: p.gst,
  erp: p.erp,
  syncedAt: p.syncedAt,
})

const LIST_FIELDS = 'slug code name brand group cat type mrp price stock sold rating reviewsCount images erpImage source showOnWebsite websiteOrder websiteDiscount active'
const listView = (p) => ({
  _id: p._id,
  id: p.slug,
  code: p.code,
  name: p.name,
  brand: p.brand,
  group: p.group,
  cat: p.cat,
  type: p.type,
  mrp: p.mrp,
  price: p.price,
  off: p.mrp > 0 ? Math.round(((p.mrp - p.price) / p.mrp) * 100) : 0,
  stock: p.stock,
  sold: p.sold,
  rating: p.rating,
  reviews: p.reviewsCount,
  img: p.images?.[0] || p.erpImage,
  source: p.source || 'demo',
  showOnWebsite: p.showOnWebsite,
  websiteOrder: p.websiteOrder,
  websiteDiscount: p.websiteDiscount ?? null,
  active: p.active,
})

r.get('/admin/products', async (req, res) => {
  const { q, visible, group } = req.query
  const filter = {}
  if (typeof q === 'string' && q.trim()) {
    const rx = new RegExp(q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    filter.$or = [{ name: rx }, { code: rx }, { brand: rx }]
  }
  if (visible === 'true' || visible === 'false') filter.showOnWebsite = visible === 'true'
  if (typeof group === 'string' && group) filter.group = group
  if (typeof req.query.source === 'string' && ['erp', 'manual'].includes(req.query.source)) filter.source = req.query.source
  // ?fields=names: only slug, SKU and name (for showing which product a review or question is about)
  if (req.query.fields === 'names') {
    const list = await Product.find(filter).select('slug code name').lean()
    return res.json({ ok: true, total: list.length, products: list.map((p) => ({ id: p.slug, code: p.code, name: p.name })) })
  }
  // The list carries only what the table needs (about 2,000 ERP products); GET /admin/products/:id has everything
  const list = await Product.find(filter).sort({ websiteOrder: 1, createdAt: -1 }).select(LIST_FIELDS).lean()
  res.json({ ok: true, total: list.length, products: list.map(listView) })
})

// Only real ids land here, so /admin/products/sync (below) still reaches its own route
r.get('/admin/products/:id', async (req, res, next) => {
  if (!/^[a-f0-9]{24}$/.test(req.params.id)) return next()
  const p = await Product.findById(req.params.id)
  if (!p) throw new HttpError(404, 'Product not found')
  res.json({ ok: true, product: adminView(p) })
})

r.post('/admin/products', validate(productFields), async (req, res) => {
  if (req.body.price > req.body.mrp) throw new HttpError(400, 'Selling price cannot be more than MRP')
  const p = await Product.create({ ...req.body, source: 'manual', slug: slugify(`${req.body.name}-${req.body.code}`) })
  emit('product.created', { entity: { type: 'product', id: p.code }, data: { name: p.name, price: p.price, stock: p.stock, showOnWebsite: p.showOnWebsite } })
  res.status(201).json({ ok: true, product: adminView(p) })
})

r.patch('/admin/products/:id', validate(productFields.partial()), async (req, res) => {
  const p = await Product.findById(req.params.id)
  if (!p) throw new HttpError(404, 'Product not found')
  const before = p.toObject()
  const body = { ...req.body }
  if (p.source === 'erp') {
    ERP_FIELDS.forEach((k) => delete body[k])
    delete body.price // the price of an ERP product follows its website discount
    if ('websiteDiscount' in body) body.price = priceFor(p.mrp, body.websiteDiscount)
  } else if (body.websiteDiscount != null && body.price === undefined) {
    body.price = priceFor(body.mrp ?? p.mrp, body.websiteDiscount)
  }
  Object.assign(p, body)
  if (p.price > p.mrp) throw new HttpError(400, 'Selling price cannot be more than MRP')
  await p.save()
  if (before.stock <= 0 && p.stock > 0) await notifyBackInStock([p.slug])
  emit('product.updated', { entity: { type: 'product', id: p.code }, changes: diff(before, p.toObject(), Object.keys(req.body)) })
  res.json({ ok: true, product: adminView(p) })
})

// Show or hide many products on the website in one go
r.patch(
  '/admin/products-visibility',
  validate(z.object({ ids: z.array(z.string().regex(/^[a-f0-9]{24}$/)).min(1).max(1000), showOnWebsite: z.boolean() })),
  async (req, res) => {
    const out = await Product.updateMany({ _id: { $in: req.body.ids } }, { $set: { showOnWebsite: req.body.showOnWebsite } })
    const codes = (await Product.find({ _id: { $in: req.body.ids } }).select('code')).map((p) => p.code)
    emit('product.visibility_changed', { entity: { type: 'product', id: codes.length === 1 ? codes[0] : 'many' }, data: { showOnWebsite: req.body.showOnWebsite, codes, updated: out.modifiedCount } })
    res.json({ ok: true, updated: out.modifiedCount })
  },
)

// Soft delete: hides the product everywhere but keeps it for old orders
r.delete('/admin/products/:id', async (req, res) => {
  const p = await Product.findByIdAndUpdate(req.params.id, { active: false, showOnWebsite: false }, { returnDocument: 'after' })
  if (!p) throw new HttpError(404, 'Product not found')
  emit('product.deleted', { entity: { type: 'product', id: p.code }, data: { name: p.name, soft: true } })
  res.json({ ok: true })
})

// Same website discount (% off MRP) for many products; null removes it (price = MRP)
r.patch(
  '/admin/products-discount',
  validate(z.object({ ids: z.array(z.string().regex(/^[a-f0-9]{24}$/)).min(1).max(5000), discount: z.number().min(0).max(100).nullable() })),
  async (req, res) => {
    const list = await Product.find({ _id: { $in: req.body.ids } }).select('code mrp')
    if (list.length) {
      await Product.bulkWrite(list.map((p) => ({ updateOne: { filter: { _id: p._id }, update: { $set: { websiteDiscount: req.body.discount, price: priceFor(p.mrp, req.body.discount) } } } })))
    }
    emit('product.discount_changed', { entity: { type: 'product', id: list.length === 1 ? list[0].code : 'many' }, data: { discount: req.body.discount, updated: list.length } })
    res.json({ ok: true, updated: list.length })
  },
)

/* ---------- Product sync from the company product API (ERP) ---------- */

r.get('/admin/products/sync', async (_req, res) => res.json({ ok: true, sync: await syncStatus() }))

r.post('/admin/products/sync', async (_req, res) => {
  const result = await syncProducts({ by: 'admin' })
  if (result.running) throw new HttpError(409, result.message)
  if (!result.ok) throw new HttpError(502, `Product sync failed: ${result.error}`)
  res.json({ ok: true, result, sync: await syncStatus() })
})

/* ---------- Orders ---------- */

r.get('/admin/orders', async (req, res) => {
  const filter = {}
  if (typeof req.query.status === 'string' && ORDER_STATUSES.includes(req.query.status)) filter.status = req.query.status
  const list = await Order.find(filter).sort({ createdAt: -1 }).limit(500)
  res.json({ ok: true, total: list.length, orders: list.map((o) => ({ ...o.toPublic(), razorpay: o.razorpay })) })
})

r.patch(
  '/admin/orders/:id/status',
  validate(
    z.object({
      status: z.enum(ORDER_STATUSES.filter((s) => s !== 'payment_pending')),
      note: z.string().trim().max(300).optional(),
      // Optional courier details, usually sent with "shipped"
      courier: z.string().trim().max(80).optional(),
      awb: z.string().trim().max(60).optional(),
      trackingUrl: z.url().max(500).optional(),
      expectedBy: z.coerce.date().optional(),
    }),
  ),
  async (req, res) => {
    const order = await Order.findOne({ orderNo: req.params.id })
    if (!order) throw new HttpError(404, 'Order not found')
    const from = order.status
    if (order.status === 'cancelled') throw new HttpError(400, 'Cancelled orders cannot be changed')
    if (order.status === 'payment_pending') throw new HttpError(400, 'This order has not been paid yet')
    if (req.body.status === 'cancelled') {
      if (order.stockDeducted) await restoreStock(order.items)
      order.stockDeducted = false
      order.cancelledAt = new Date()
    }
    order.status = req.body.status
    order.statusHistory.push({ status: req.body.status, note: req.body.note })
    const { courier, awb, trackingUrl, expectedBy } = req.body
    if (courier || awb || trackingUrl) order.shipment = { ...order.shipment?.toObject?.(), ...(courier && { courier }), ...(awb && { awb }), ...(trackingUrl && { trackingUrl }) }
    if (expectedBy) order.expectedBy = expectedBy
    if (req.body.status === 'delivered') {
      order.deliveredAt = new Date()
      if (order.payment === 'cod') order.paymentStatus = 'paid'
    }
    if (req.body.status === 'cancelled') await startRefund(order)
    await order.save()
    emit('order.status_changed', { entity: { type: 'order', id: order.orderNo }, data: { from, to: order.status, note: req.body.note }, changes: { before: { status: from }, after: { status: order.status } }, payload: { order } })
    res.json({ ok: true, order: order.toPublic() })
  },
)

// POST /admin/orders/:id/dispatch: the admin picks how the goods go out and the party gets the matching message
// (email now; the response also has the text and a WhatsApp link so the admin can send it there too).
// party_transport: order is packed, the party sends its own vehicle (status becomes confirmed)
// freight_to_pay: we dispatched it, the party pays the freight on delivery (status becomes shipped)
const dispatchFields = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('party_transport') }),
  z.object({
    mode: z.literal('freight_to_pay'),
    vehicleNo: z.string().trim().toUpperCase().min(4, 'Enter the vehicle number').max(20),
    driverName: z.string().trim().min(2, 'Enter the driver name').max(60),
    driverPhone: z.string().trim().regex(/^[6-9][0-9]{9}$/, 'Enter a valid 10 digit driver mobile number'),
    freightAmount: z.number().min(0).max(10000000),
  }),
])

r.post('/admin/orders/:id/dispatch', validate(dispatchFields), async (req, res) => {
  const order = await Order.findOne({ orderNo: req.params.id })
  if (!order) throw new HttpError(404, 'Order not found')
  if (!['placed', 'confirmed', 'shipped'].includes(order.status)) throw new HttpError(400, `An order that is ${order.status.replace(/_/g, ' ')} cannot be dispatched`)
  const from = order.status
  order.dispatch = { ...req.body, at: new Date() }
  const to = req.body.mode === 'freight_to_pay' ? 'shipped' : from === 'placed' ? 'confirmed' : from
  const note = req.body.mode === 'freight_to_pay' ? `Dispatched in ${order.dispatch.vehicleNo}, freight payable on delivery` : 'Packed and ready. Party will arrange transport.'
  order.status = to
  order.statusHistory.push({ status: to, note })
  await order.save()
  emit('order.dispatched', { entity: { type: 'order', id: order.orderNo }, data: { mode: req.body.mode, from, to, vehicleNo: order.dispatch.vehicleNo, freightAmount: order.dispatch.freightAmount }, payload: { order } })
  const { text } = dispatchMessage(order)
  res.json({ ok: true, order: order.toPublic(), message: text, whatsappUrl: `https://wa.me/91${order.customer.mobile}?text=${encodeURIComponent(text)}` })
})

/* ---------- Coupons ---------- */

const couponFields = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,30}$/, 'Use 3 to 30 letters or numbers'),
  text: z.string().trim().max(200).optional(),
  type: z.enum(['percent', 'flat']),
  value: z.number().min(0),
  max: z.number().min(0).optional(),
  min: z.number().min(0).optional(), // model default 0
  active: z.boolean().optional(),
  expiresAt: z.coerce.date().optional(),
})

r.get('/admin/coupons', async (_req, res) => res.json({ ok: true, coupons: await Coupon.find().sort({ createdAt: -1 }) }))
r.post('/admin/coupons', validate(couponFields), async (req, res) => {
  const c = await Coupon.create(req.body)
  emit('coupon.created', { entity: { type: 'coupon', id: c.code }, data: req.body })
  res.status(201).json({ ok: true, coupon: c })
})
r.patch('/admin/coupons/:id', validate(couponFields.partial()), async (req, res) => {
  const before = await Coupon.findById(req.params.id).lean()
  if (!before) throw new HttpError(404, 'Coupon not found')
  const c = await Coupon.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after', runValidators: true })
  emit('coupon.updated', { entity: { type: 'coupon', id: c.code }, changes: diff(before, c.toObject(), Object.keys(req.body)) })
  res.json({ ok: true, coupon: c })
})
r.delete('/admin/coupons/:id', async (req, res) => {
  const c = await Coupon.findByIdAndDelete(req.params.id)
  if (c) emit('coupon.deleted', { entity: { type: 'coupon', id: c.code } })
  res.json({ ok: true })
})

/* ---------- Enquiries, subscribers, reviews, questions ---------- */

r.get('/admin/enquiries', async (_req, res) => res.json({ ok: true, enquiries: await Enquiry.find().sort({ createdAt: -1 }).limit(500) }))
r.patch('/admin/enquiries/:id', validate(z.object({ status: z.enum(['new', 'contacted', 'closed']) })), async (req, res) => {
  const e = await Enquiry.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after' })
  if (!e) throw new HttpError(404, 'Enquiry not found')
  emit('enquiry.updated', { entity: { type: 'enquiry', id: e._id.toString() }, data: { status: e.status } })
  res.json({ ok: true, enquiry: e })
})

r.get('/admin/subscribers', async (_req, res) => res.json({ ok: true, subscribers: await Subscriber.find().sort({ createdAt: -1 }) }))

r.patch('/admin/reviews/:id', validate(z.object({ approved: z.boolean() })), async (req, res) => {
  const rv = await Review.findByIdAndUpdate(req.params.id, req.body, { returnDocument: 'after' })
  if (!rv) throw new HttpError(404, 'Review not found')
  emit('review.moderated', { entity: { type: 'review', id: rv._id.toString() }, data: { product: rv.product, approved: rv.approved } })
  res.json({ ok: true, review: rv })
})

r.get('/admin/questions', async (_req, res) => res.json({ ok: true, questions: await Question.find().sort({ a: 1, createdAt: -1 }).limit(500) }))
r.patch('/admin/questions/:id', validate(z.object({ a: z.string().trim().min(1).max(2000) })), async (req, res) => {
  const q = await Question.findByIdAndUpdate(req.params.id, { a: req.body.a }, { returnDocument: 'after' })
  if (!q) throw new HttpError(404, 'Question not found')
  emit('question.answered', { entity: { type: 'question', id: q._id.toString() }, data: { product: q.product } })
  res.json({ ok: true, question: q })
})

export default r
