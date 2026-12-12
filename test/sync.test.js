import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { MongoMemoryServer } from 'mongodb-memory-server'
import request from 'supertest'
import { signUp } from './helpers.js'

process.env.NODE_ENV = 'test'
process.env.CRON_SECRET = 'cron-test-secret'
const ADMIN = { email: 'sync-admin@test.local', password: 'admin12345' }

// Rows in the shape of GET https://api.gb-itpl.in/api/product/all
const erpRow = (over = {}) => ({
  _id: '6a50e6a20ed61fd8fe5185f7',
  Product_code: '0014061000',
  Product_Description: 'Nozzle 12,7mm for hand shower,',
  Product_Brand: 'Duravit',
  Product_Type: 'Trim',
  Product_Color: 'NA- Not applicable',
  Product_mrp: 1090,
  Product_Flag: 'O2s',
  Product_Category: 'Spares',
  Product_Sub_Category: 'Spares',
  Product_Series: 'Generic',
  Product_Discount_sale_low: 0,
  Product_discount_sale_high: 10,
  Product_Fresh_Stock: 10,
  Product_On_Hold_Qty: 2,
  Prod_Showroom_stock: 0,
  Product_Damage_stock: 0,
  Product_sample_stock: 0,
  Product_Ordered_Quantity: 94,
  Product_In_Transit_Quantity: 0,
  Product_Total_Sold: 0,
  Prod_image: 'https://example.com/nozzle.jpg',
  Product_gst: 18,
  Product_fragile: false,
  Product_Notes: '',
  Product_mustorder: 'NA',
  Prod_ID: 'PROD1980',
  updatedAt: '2026-10-18T09:05:56.721Z',
  ...over,
})

const rows = () => [
  erpRow(),
  erpRow({ _id: 'b2', Product_code: '12927IN-AF', Product_Description: 'COMPLEMENTARY HEALTH FAUCET W HOSE', Product_Brand: 'Kohler', Product_Type: 'Health Faucet', Product_Color: 'AF- French Gold', Product_mrp: 5250, Product_Category: 'Fittings & Allied', Product_Sub_Category: 'Health Faucet', Product_Fresh_Stock: 9, Product_On_Hold_Qty: 0, Product_Notes: 'Popular', Prod_image: '' }),
  erpRow({ _id: 'b3', Product_code: '0063790037', Product_Description: 'Seat and cover Durastyle white', Product_Category: 'Sanitaryware', Product_Sub_Category: 'Seat Cover', Product_mrp: 12800, Product_Fresh_Stock: 0, Product_On_Hold_Qty: 0, Product_ecom_discount: 0, Product_show_ecommerce: false }),
  erpRow({ _id: 'b4', Product_code: 'ZERO-MRP', Product_mrp: 0 }), // skipped: no price
]

let mongo, app, mongoose, admin, sync, Product, Category, Brand

before(async () => {
  mongo = await MongoMemoryServer.create()
  const { connectDb } = await import('../src/db.js')
  const { seed } = await import('../src/seed/seed.js')
  const { createApp } = await import('../src/app.js')
  ;({ Product, Category, Brand } = await import('../src/models/index.js'))
  sync = await import('../src/productSync.js')
  mongoose = (await import('mongoose')).default
  await connectDb(mongo.getUri())
  await seed({ admin: ADMIN, log: () => {} })
  app = createApp()
  const token = (await request(app).post('/api/auth/login').send({ id: ADMIN.email, password: ADMIN.password })).body.token
  admin = { Authorization: `Bearer ${token}` }
})

after(async () => {
  await mongoose.disconnect()
  await mongo.stop()
})

describe('ERP product sync', () => {
  test('field clean-up helpers', () => {
    assert.equal(sync.cleanColor('CP- Polished Chrome'), 'Polished Chrome')
    assert.equal(sync.cleanColor('NA- Not applicable'), '')
    assert.equal(sync.cleanColor('White'), 'White')
    assert.equal(sync.cleanName('COMPLEMENTARY HEALTH FAUCET W HOSE'), 'Complementary Health Faucet w Hose')
    assert.equal(sync.cleanName('INLINE STOP VALVE G3/4 G19MM'), 'Inline Stop Valve G3/4 G19MM')
    assert.equal(sync.cleanName('Seat and cover Durastyle white'), 'Seat and cover Durastyle white')
    assert.equal(sync.cleanName('SHOWER ARM 410mm'), 'Shower Arm 410mm')
    assert.equal(sync.cleanName('Nuvola 10" Square H2Okinetic Showerhead'), 'Nuvola 10" Square H2Okinetic Showerhead')
    assert.equal(sync.priceFor(1000, 15), 850)
  })

  test('first sync adds products, categories and brands and hides the demo catalogue', async () => {
    const result = await sync.syncProducts({ rows: rows(), by: 'admin' })
    assert.equal(result.ok, true)
    assert.equal(result.received, 4)
    assert.equal(result.total, 3)
    assert.equal(result.created, 3)
    assert.ok(result.demoHidden > 0)

    const health = await Product.findOne({ code: '12927IN-AF' })
    assert.equal(health.name, 'Complementary Health Faucet w Hose')
    assert.equal(health.color, 'French Gold')
    assert.equal(health.price, 5250)
    assert.equal(health.stock, 9)
    assert.equal(health.cat, 'fittings-allied-health-faucet')
    assert.equal(health.showOnWebsite, true)
    assert.equal(health.erp.notes, 'Popular')

    const nozzle = await Product.findOne({ code: '0014061000' })
    assert.equal(nozzle.stock, 8, 'fresh stock minus on hold')
    assert.equal(nozzle.name, 'Nozzle 12,7mm for hand shower')
    assert.equal(nozzle.color, undefined)
    assert.equal((await Product.findOne({ code: '0063790037' })).showOnWebsite, false, 'ERP said not for e-commerce')

    const group = await Category.findOne({ key: 'fittings-allied' })
    assert.equal(group.label, 'Fittings & Allied')
    assert.equal((await Category.findOne({ key: 'fittings-allied-health-faucet' })).parent, 'fittings-allied')
    assert.equal((await Category.findOne({ key: 'water-tank' })).active, false, 'demo category hidden')
    assert.ok(await Brand.exists({ name: 'Kohler' }))
    assert.equal((await Brand.findOne({ name: 'AquaMax' })).active, false)

    const site = (await request(app).get('/api/products').expect(200)).body
    assert.deepEqual(site.products.map((p) => p.code).sort(), ['0014061000', '12927IN-AF'])
    const p = site.products.find((x) => x.code === '12927IN-AF')
    assert.deepEqual(p.images, [])
    assert.equal(p.img, undefined)
    const nozzlePublic = site.products.find((x) => x.code === '0014061000')
    assert.deepEqual(nozzlePublic.images, ['https://example.com/nozzle.jpg'], 'ERP image is used when there are no photos')
    const cats = (await request(app).get('/api/categories')).body.groups.map((g) => g.key)
    assert.ok(cats.includes('spares') && !cats.includes('bathtub'))
  })

  test('a demo product with a real SKU loses its demo photos, rating and reviews', async () => {
    const { Review } = await import('../src/models/index.js')
    const demo = await Product.findOne({ code: 'ISH1118' })
    assert.ok(demo.images.length && demo.rating > 0, 'seed demo product has photos and a rating')
    assert.ok(await Review.exists({ product: demo.slug, approved: true }))

    const result = await sync.syncProducts({ rows: [...rows(), erpRow({ _id: 'b9', Product_code: 'ISH1118', Product_Description: 'Nuvola 10" Square Single Function H2Okinetic Showerhead', Product_Brand: 'Delta', Product_Category: 'Showering', Product_Sub_Category: 'SH - 1F Square / Rect.', Product_mrp: 23000, Prod_image: '' })] })
    assert.equal(result.demoReplaced, 1)
    const real = await Product.findOne({ code: 'ISH1118' })
    assert.equal(real.source, 'erp')
    assert.deepEqual([...real.images], [])
    assert.equal(real.rating, 0)
    assert.equal(real.warranty, undefined)
    assert.equal(real.showOnWebsite, true)
    assert.equal(await Review.exists({ product: real.slug, approved: true }), null)
  })

  test('admin edits survive the next sync; ERP fields cannot be edited', async () => {
    const health = await Product.findOne({ code: '12927IN-AF' })
    const res = await request(app)
      .patch(`/api/admin/products/${health._id}`)
      .set(admin)
      .send({ name: 'Hacked name', mrp: 1, websiteDiscount: 20, description: 'Gold health faucet with 1.2 m hose', highlights: ['French Gold finish'] })
      .expect(200)
    assert.equal(res.body.product.name, 'Complementary Health Faucet w Hose', 'ERP name kept')
    assert.equal(res.body.product.mrp, 5250)
    assert.equal(res.body.product.price, 4200)
    assert.equal(res.body.product.source, 'erp')

    const next = rows()
    next[1].Product_mrp = 6000
    next[1].Product_Fresh_Stock = 3
    next.splice(0, 1) // the nozzle left the ERP
    const result = await sync.syncProducts({ rows: next })
    assert.equal(result.ok, true)
    assert.equal(result.hiddenMissing, 2) // the nozzle and ISH1118 are not in this ERP list

    const after = await Product.findOne({ code: '12927IN-AF' })
    assert.equal(after.mrp, 6000)
    assert.equal(after.price, 4800, 'admin discount applied to the new MRP')
    assert.equal(after.stock, 3)
    assert.equal(after.description, 'Gold health faucet with 1.2 m hose')
    assert.equal((await Product.findOne({ code: '0014061000' })).showOnWebsite, false)
  })

  test('the ERP can switch a product on and set its discount', async () => {
    const next = rows()
    next[2].Product_show_ecommerce = true
    next[2].Product_ecom_discount = 10
    next[2].Product_Fresh_Stock = 4
    await sync.syncProducts({ rows: next })
    const seat = await Product.findOne({ code: '0063790037' })
    assert.equal(seat.showOnWebsite, true)
    assert.equal(seat.websiteDiscount, 10)
    assert.equal(seat.price, 11520)

    // Unchanged ERP values do not undo the admin's later choice
    await request(app).patch(`/api/admin/products/${seat._id}`).set(admin).send({ showOnWebsite: false }).expect(200)
    await sync.syncProducts({ rows: next })
    assert.equal((await Product.findOne({ code: '0063790037' })).showOnWebsite, false)
  })

  test('bulk discount, sync status and the admin sync button', async () => {
    const ids = (await Product.find({ source: 'erp' })).map((p) => p._id.toString())
    const res = await request(app).patch('/api/admin/products-discount').set(admin).send({ ids, discount: 5 }).expect(200)
    assert.equal(res.body.updated, ids.length)
    assert.equal((await Product.findOne({ code: '12927IN-AF' })).price, 4988) // 5% off the MRP of 5250
    await request(app).patch('/api/admin/products-discount').set(admin).send({ ids, discount: null }).expect(200)
    assert.equal((await Product.findOne({ code: '12927IN-AF' })).price, 5250)

    const status = (await request(app).get('/api/admin/products/sync').set(admin).expect(200)).body.sync
    assert.equal(status.ok, true)
    assert.equal(status.counts.erp, 4)
    assert.ok(status.apiUrl.startsWith('https://'))

    // The real API is not called in tests: point it at a dead address and expect a clean failure
    const { config } = await import('../src/config.js')
    const saved = config.productApi.url
    config.productApi.url = 'http://127.0.0.1:9/none'
    const failed = await request(app).post('/api/admin/products/sync').set(admin).expect(502)
    assert.match(failed.body.message, /Product sync failed/)
    config.productApi.url = saved
    assert.ok((await request(app).get('/api/admin/products/sync').set(admin)).body.sync.lastError)
  })

  test('cron endpoint needs the secret', async () => {
    await request(app).get('/api/cron/product-sync').expect(401)
    await request(app).get('/api/cron/product-sync').set('Authorization', 'Bearer wrong').expect(401)
  })
})

describe('admin settings', () => {
  test('include the website address for the admin panel link', async () => {
    const res = await request(app).get('/api/admin/settings').set(admin).expect(200)
    assert.match(res.body.websiteUrl, /^https?:\/\//)
    assert.ok(res.body.counts.shownOnWebsite >= 0)
  })
})

describe('admin product lists stay light', () => {
  test('list has table fields only; one product has everything; names list for reviews', async () => {
    const list = (await request(app).get('/api/admin/products').set(admin).expect(200)).body.products
    const row = list.find((p) => p.code === '12927IN-AF')
    assert.equal(row.source, 'erp')
    assert.equal(row.erp, undefined, 'no ERP breakdown in the list')
    assert.equal(typeof row.price, 'number')

    const full = (await request(app).get(`/api/admin/products/${row._id}`).set(admin).expect(200)).body.product
    assert.equal(full.erp.notes, 'Popular')
    assert.equal(full.code, '12927IN-AF')
    await request(app).get('/api/admin/products/0123456789abcdef01234567').set(admin).expect(404)
    await request(app).get('/api/admin/products/sync').set(admin).expect(200)

    const names = (await request(app).get('/api/admin/products').query({ fields: 'names' }).set(admin).expect(200)).body.products
    assert.deepEqual(Object.keys(names[0]).sort(), ['code', 'id', 'name'])
  })
})

describe('local-only images', () => {
  test('ERP images on localhost are ignored and old category images are replaced', async () => {
    assert.equal(sync.publicImage('http://localhost:5173/src/assets/img/logo.png'), undefined)
    assert.equal(sync.publicImage('http://192.168.1.4/a.jpg'), undefined)
    assert.equal(sync.publicImage('https://kohler.scene7.com/is/image/x'), 'https://kohler.scene7.com/is/image/x')

    await Category.updateOne({ key: 'spares' }, { $set: { image: 'http://localhost:5173/src/assets/img/logo.png' } })
    const next = rows()
    next.push(erpRow({ _id: 'b10', Product_code: 'PRO0002', Product_Category: 'Spares', Product_Sub_Category: 'Spares', Prod_image: 'http://localhost:5173/src/assets/img/logo.png' }))
    await sync.syncProducts({ rows: next })
    assert.equal((await Product.findOne({ code: 'PRO0002' })).erpImage, undefined)
    const spares = await Category.findOne({ key: 'spares' })
    assert.ok(!/localhost/.test(spares.image || ''), 'category image no longer points to localhost')
  })
})

describe('orders of ERP products', () => {
  test('keep the ERP photo on the order item', async () => {
    const p = await Product.findOne({ code: '12927IN-AF' })
    await Product.updateOne({ _id: p._id }, { $set: { erpImage: 'https://example.com/faucet.jpg', images: [], stock: 5, showOnWebsite: true } })
    const signup = await signUp(app, request, { name: 'Photo Buyer', mobile: '9811177700', email: 'photo@test.local', password: 'photo123' })
    const order = (
      await request(app)
        .post('/api/orders')
        .set({ Authorization: `Bearer ${signup.body.token}` })
        .send({ items: [{ id: p.slug, qty: 1 }], customer: { name: 'Photo Buyer', mobile: '9811177700', email: 'photo@test.local' }, address: { line1: '7 Test Lane, Sector 2', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201005' }, payment: 'cod' })
        .expect(201)
    ).body.order
    assert.deepEqual(order.items[0].images, ['https://example.com/faucet.jpg'])
  })
})

describe('website speed and photos', () => {
  test('product list and storefront can be cached by the CDN; http photos become https', async () => {
    const list = await request(app).get('/api/products').expect(200)
    assert.match(list.headers['cache-control'], /s-maxage=60/)
    const sf = await request(app).get('/api/storefront').expect(200)
    assert.match(sf.headers['cache-control'], /s-maxage=60/)
    const admin2 = await request(app).get('/api/admin/products').set(admin).expect(200)
    assert.doesNotMatch(admin2.headers['cache-control'] || '', /public/, 'admin data is never shared')
    assert.equal(sync.publicImage('http://kohler.scene7.com/is/image/x'), 'https://kohler.scene7.com/is/image/x')
  })
})
