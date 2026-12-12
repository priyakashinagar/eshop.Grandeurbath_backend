import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MongoMemoryServer } from 'mongodb-memory-server'
import request from 'supertest'
import { signUp } from './helpers.js'

process.env.NODE_ENV = 'test'
process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test'
process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-uploads-'))
const ADMIN = { email: 'admin@test.local', password: 'admin12345' }


// Orders need a logged-in customer
let buyer
const makeBuyer = async (app, request) => {
  const res = await signUp(app, request, { name: 'Test Buyer Account', mobile: '9700000001', email: 'buyer.account@test.local', password: 'buyerpass1' })
  return { Authorization: `Bearer ${res.body.token}` }
}

let mongo, app, mongoose, Order, admin

before(async () => {
  mongo = await MongoMemoryServer.create()
  const { connectDb } = await import('../src/db.js')
  const { seed } = await import('../src/seed/seed.js')
  const { createApp } = await import('../src/app.js')
  ;({ Order } = await import('../src/models/index.js'))
  mongoose = (await import('mongoose')).default
  await connectDb(mongo.getUri())
  await seed({ admin: ADMIN, log: () => {} })
  app = createApp()
  buyer = await makeBuyer(app, request)
  const token = (await request(app).post('/api/auth/login').send({ id: ADMIN.email, password: ADMIN.password })).body.token
  admin = { Authorization: `Bearer ${token}` }
})

after(async () => {
  await mongoose.disconnect()
  await mongo.stop()
  fs.rmSync(process.env.UPLOAD_DIR, { recursive: true, force: true })
})

const customer = { name: 'Return Tester', mobile: '9811100000', email: 'returns@test.local' }
const address = { line1: '7 Test Lane, Sector 2', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201005' }
const anyProduct = async () => (await request(app).get('/api/products')).body.products.find((p) => p.stock >= 10 && p.price < 3000)

describe('store content', () => {
  test('categories, brands, banners and settings', async () => {
    const cats = (await request(app).get('/api/categories').expect(200)).body.groups
    assert.equal(cats.length, 4)
    assert.ok(cats.find((g) => g.key === 'water-tank').subs.some((s) => s.key === 'overhead'))
    assert.equal((await request(app).get('/api/brands')).body.brands.length, 5)
    const b = (await request(app).get('/api/banners')).body
    assert.equal(b.hero.length, 3)
    assert.equal(b.side.length, 2)
    assert.equal((await request(app).get('/api/settings')).body.settings.freeAbove, 999)
  })

  test('admin can add a category and a banner', async () => {
    await request(app).post('/api/admin/categories').set(admin).send({ key: 'geysers', label: 'Geysers' }).expect(201)
    assert.ok((await request(app).get('/api/categories')).body.groups.some((g) => g.key === 'geysers'))
    const created = await request(app).post('/api/admin/banners').set(admin).send({ title: 'Monsoon Sale', placement: 'hero', endsAt: '2020-01-01' }).expect(201)
    assert.ok(!(await request(app).get('/api/banners')).body.hero.some((x) => x.title === 'Monsoon Sale'), 'expired banner is hidden')
    await request(app).delete(`/api/admin/banners/${created.body.item._id}`).set(admin).expect(200)
  })
})

describe('product search and filters', () => {
  test('filter, sort, paginate and facets', async () => {
    const res = await request(app).get('/api/products').query({ group: 'water-tank', sort: 'price-asc', limit: 2, page: 1 }).expect(200)
    assert.equal(res.body.total, 6)
    assert.equal(res.body.products.length, 2)
    assert.equal(res.body.pages, 3)
    assert.ok(res.body.products[0].price <= res.body.products[1].price)
    assert.ok(res.body.facets.brand.some((b) => b.value === 'AquaMax'))

    const q = await request(app).get('/api/products').query({ q: 'cpvc  pipe' })
    assert.ok(q.body.products.length > 0, 'multi-word search finds products')
    assert.ok(q.body.products.every((p) => /cpvc/i.test(p.name)))
    const multi = await request(app).get('/api/products').query({ brand: 'Delta,Kami', max: 5000 })
    assert.ok(multi.body.products.every((p) => ['Delta', 'Kami'].includes(p.brand) && p.price <= 5000))
    await request(app).get('/api/products').query({ sort: 'bogus' }).expect(400)
  })
})

describe('reviews', () => {
  test('helpful votes and verified buyer tag', async () => {
    const p = await anyProduct()
    const review = { name: 'Review Tester', rating: 5, text: 'Great finish and easy to fit.' }
    const guest = await request(app).post(`/api/products/${p.id}/reviews`).send(review).expect(201)
    assert.equal(guest.body.review.verified, false)
    assert.equal(guest.body.review.helpful, 0)

    const vote = await request(app).post(`/api/reviews/${guest.body.review.id}/helpful`).expect(200)
    assert.equal(vote.body.helpful, 1)
    await request(app).post('/api/reviews/not-an-id/helpful').expect(404)
    const { flushEvents } = await import('../src/events.js')
    await flushEvents()
    const logged = (await request(app).get('/api/admin/logs/events').query({ name: 'review.helpful', entityId: guest.body.review.id }).set(admin).expect(200)).body.items
    assert.equal(logged.length, 1, 'the helpful vote is in the activity log')
    const listed = (await request(app).get(`/api/products/${p.id}/reviews`)).body.reviews.find((r) => r.id === guest.body.review.id)
    assert.equal(listed.helpful, 1)

    // The buyer receives the product, then reviews it
    const order = (await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer: { ...customer, mobile: '9700000001' }, address, payment: 'cod' }).expect(201)).body.order
    for (const status of ['confirmed', 'shipped', 'out_for_delivery', 'delivered']) await request(app).patch(`/api/admin/orders/${order.id}/status`).set(admin).send({ status }).expect(200)
    const bought = await request(app).post(`/api/products/${p.id}/reviews`).set(buyer).send(review).expect(201)
    assert.equal(bought.body.review.verified, true)
  })
})

describe('sign-up: form and emailed code', () => {
  test('no account until the code; wrong code, duplicates and resend', async () => {
    const { User } = await import('../src/models/index.js')
    const form = { name: 'Signup Tester', mobile: '9700000088', email: 'signup.tester@test.local', password: 'signup123' }
    const first = await request(app).post('/api/auth/signup').send(form).expect(200)
    assert.equal(first.body.otpRequired, true)
    assert.equal(first.body.token, undefined)
    assert.equal(await User.exists({ mobile: form.mobile }), null, 'no account before the code')
    const code = first.headers['x-test-otp']
    assert.match(code, /^[0-9]{6}$/)

    await request(app).post('/api/auth/signup/resend').send({ challenge: first.body.challenge }).expect(429)
    const wrong = code === '111111' ? '222222' : '111111'
    await request(app).post('/api/auth/signup/verify').send({ challenge: first.body.challenge, code: wrong }).expect(400)
    const done = await request(app).post('/api/auth/signup/verify').send({ challenge: first.body.challenge, code }).expect(201)
    assert.ok(done.body.token)
    assert.equal(done.body.user.email, form.email)
    await request(app).post('/api/auth/signup/verify').send({ challenge: first.body.challenge, code }).expect(400) // used up

    // The same mobile or email cannot sign up again
    await request(app).post('/api/auth/signup').send({ ...form, email: 'other@test.local' }).expect(409)
  })
})

describe('login: password and emailed code', () => {
  test('customers need both; wrong, reused or missing steps fail', async () => {
    // Wrong password: no code is sent
    const bad = await request(app).post('/api/auth/login').send({ id: '9700000001', password: 'wrong-pass' }).expect(401)
    assert.equal(bad.headers['x-test-otp'], undefined)

    // Right password: no token yet, a code goes to the email
    const first = await request(app).post('/api/auth/login').send({ id: '9700000001', password: 'buyerpass1' }).expect(200)
    assert.equal(first.body.otpRequired, true)
    assert.equal(first.body.token, undefined, 'no token before the code')
    assert.equal(first.body.email, 'b********@test.local') // at most 8 stars
    const code = first.headers['x-test-otp']
    assert.match(code, /^[0-9]{6}$/)

    // The OTP-only login is gone
    await request(app).post('/api/auth/otp/request').send({ id: '9700000001' }).expect(404)

    // Resend within a minute is refused; logging in again keeps the same code
    await request(app).post('/api/auth/login/resend').send({ challenge: first.body.challenge }).expect(429)
    const again = await request(app).post('/api/auth/login').send({ id: 'buyer.account@test.local', password: 'buyerpass1' }).expect(200)
    assert.equal(again.headers['x-test-otp'], undefined, 'a fresh code is not replaced')

    const wrong = code === '111111' ? '222222' : '111111'
    await request(app).post('/api/auth/login/verify').send({ challenge: first.body.challenge, code: wrong }).expect(400)
    await request(app).post('/api/auth/login/verify').send({ challenge: 'not-a-real-challenge-string', code }).expect(400)
    const ok = await request(app).post('/api/auth/login/verify').send({ challenge: again.body.challenge, code }).expect(200)
    assert.ok(ok.body.token)
    assert.equal(ok.body.user.mobile, '9700000001')
    await request(app).post('/api/auth/login/verify').send({ challenge: first.body.challenge, code }).expect(400) // used up

    // Admins sign in with the password only (the admin panel has no code step)
    const adminLogin = await request(app).post('/api/auth/login').send({ id: ADMIN.email, password: ADMIN.password }).expect(200)
    assert.ok(adminLogin.body.token)
    assert.equal(adminLogin.body.otpRequired, undefined)
  })

  test('five wrong codes end the code', async () => {
    await signUp(app, request, { name: 'Code Tester', mobile: '9700000077', email: 'codes@test.local', password: 'codes123' })
    const first = await request(app).post('/api/auth/login').send({ id: 'codes@test.local', password: 'codes123' }).expect(200)
    const code = first.headers['x-test-otp']
    const wrong = code === '111111' ? '222222' : '111111'
    // 400 for a wrong code, or 429 once the shared attempt limit (10 per 15 minutes) is used up
    const refused = (r) => assert.ok([400, 429].includes(r.status), `got ${r.status}`)
    for (let i = 0; i < 5; i++) refused(await request(app).post('/api/auth/login/verify').send({ challenge: first.body.challenge, code: wrong }))
    const after = await request(app).post('/api/auth/login/verify').send({ challenge: first.body.challenge, code })
    refused(after)
    assert.equal(after.body.token, undefined, 'the right code no longer works')
  })
})

describe('back in stock alerts', () => {
  test('customers are notified once when stock returns', async () => {
    const { Product, StockAlert } = await import('../src/models/index.js')
    const p = await Product.findOne({ showOnWebsite: true, active: true, stock: { $gt: 0 } })
    await request(app).post(`/api/products/${p.slug}/notify`).send({ email: 'waiting@test.local' }).expect(200) // still in stock
    await request(app).patch(`/api/admin/products/${p._id}`).set(admin).send({ stock: 0 }).expect(200)
    await request(app).post(`/api/products/${p.slug}/notify`).send({ email: 'waiting@test.local' }).expect(201)
    await request(app).post(`/api/products/${p.slug}/notify`).send({ email: 'waiting@test.local' }).expect(201)
    assert.equal(await StockAlert.countDocuments({ product: p.slug, notifiedAt: null }), 1, 'no duplicate alerts')

    await request(app).patch(`/api/admin/products/${p._id}`).set(admin).send({ stock: 5 }).expect(200)
    assert.equal(await StockAlert.countDocuments({ product: p.slug, notifiedAt: null }), 0)
    assert.equal(await StockAlert.countDocuments({ product: p.slug, notifiedAt: { $ne: null } }), 1)
  })
})

describe('shipment details', () => {
  test('expected delivery on order, courier details when shipped', async () => {
    const p = await anyProduct()
    const order = (await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer: { ...customer, mobile: '9700000001' }, address, payment: 'cod' }).expect(201)).body.order
    assert.ok(new Date(order.expectedBy) > new Date())
    assert.equal(order.shipment, undefined)
    await request(app).patch(`/api/admin/orders/${order.id}/status`).set(admin).send({ status: 'shipped', courier: 'Delhivery', awb: 'DL123456', trackingUrl: 'not a url' }).expect(400)
    const shipped = await request(app).patch(`/api/admin/orders/${order.id}/status`).set(admin).send({ status: 'shipped', courier: 'Delhivery', awb: 'DL123456', trackingUrl: 'https://www.delhivery.com/track/package/DL123456' }).expect(200)
    assert.deepEqual(shipped.body.order.shipment, { courier: 'Delhivery', awb: 'DL123456', trackingUrl: 'https://www.delhivery.com/track/package/DL123456' })
    const tracked = await request(app).get('/api/orders/track').query({ id: order.id, mobile: '9700000001' }).expect(200)
    assert.equal(tracked.body.order.shipment.awb, 'DL123456')
  })
})

describe('store settings change checkout', () => {
  test('delivery charge, COD limit and blocked pincodes come from admin settings', async () => {
    const p = await anyProduct()
    await request(app).put('/api/admin/settings').set(admin).send({ freeAbove: 100000, deliveryCharge: 150, codLimit: 100, unserviceablePincodes: ['194'] }).expect(200)

    assert.equal((await request(app).get('/api/delivery/194101')).body.ok, false)
    await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer, address: { ...address, pincode: '194101' }, payment: 'razorpay' }).expect(400)
    await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer, address, payment: 'cod' }).expect(400)
    const online = await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer, address, payment: 'razorpay' }).expect(201)
    assert.equal(online.body.order.summary.shipping, 150)

    await request(app).put('/api/admin/settings').set(admin).send({ freeAbove: 999, deliveryCharge: 99, codLimit: 50000, unserviceablePincodes: [] }).expect(200)
  })
})

describe('accounts', () => {
  let auth
  before(async () => {
    const res = await signUp(app, request, { name: 'Meera', mobile: '9822200000', email: 'meera@test.local', password: 'oldpass1' })
    auth = { Authorization: `Bearer ${res.body.token}` }
  })

  test('change password', async () => {
    await request(app).post('/api/me/password').set(auth).send({ currentPassword: 'wrong', newPassword: 'newpass1' }).expect(400)
    await request(app).post('/api/me/password').set(auth).send({ currentPassword: 'oldpass1', newPassword: 'newpass1' }).expect(200)
    const changed = await request(app).post('/api/auth/login').send({ id: 'meera@test.local', password: 'newpass1' }).expect(200)
    assert.equal(changed.body.otpRequired, true, 'the new password passes the first step')
  })

  test('forgot and reset password', async () => {
    const unknown = await request(app).post('/api/auth/forgot-password').send({ email: 'nobody@test.local' }).expect(200)
    assert.equal(unknown.headers['x-test-reset-token'], undefined)
    const res = await request(app).post('/api/auth/forgot-password').send({ email: 'meera@test.local' }).expect(200)
    const token = res.headers['x-test-reset-token']
    assert.equal(token.length, 64)
    await request(app).post('/api/auth/reset-password').send({ token: 'a'.repeat(64), password: 'resetpw1' }).expect(400)
    await request(app).post('/api/auth/reset-password').send({ token, password: 'resetpw1' }).expect(200)
    await request(app).post('/api/auth/reset-password').send({ token, password: 'again123' }).expect(400) // single use
    const reset = await request(app).post('/api/auth/login').send({ id: 'meera@test.local', password: 'resetpw1' }).expect(200)
    assert.equal(reset.body.otpRequired, true)
  })

  test('address book keeps one default', async () => {
    const a1 = await request(app).post('/api/me/addresses').set(auth).send({ ...address, label: 'Home' }).expect(201)
    assert.equal(a1.body.addresses[0].isDefault, true)
    const a2 = await request(app).post('/api/me/addresses').set(auth).send({ ...address, label: 'Office', isDefault: true }).expect(201)
    assert.deepEqual(a2.body.addresses.map((a) => a.isDefault), [false, true])
    const del = await request(app).delete(`/api/me/addresses/${a2.body.addresses[1]._id}`).set(auth).expect(200)
    assert.equal(del.body.addresses[0].isDefault, true)
  })

  test('blocked users cannot log in', async () => {
    const users = (await request(app).get('/api/admin/users').set(admin).query({ q: 'meera' })).body.users
    await request(app).patch(`/api/admin/users/${users[0].id}`).set(admin).send({ active: false }).expect(200)
    await request(app).post('/api/auth/login').send({ id: 'meera@test.local', password: 'resetpw1' }).expect(403)
    await request(app).get('/api/me').set(auth).expect(401)
  })
})

describe('returns, refunds and invoices', () => {
  test('delivered order can be returned, received and refunded', async () => {
    const p = await anyProduct()
    const placed = (await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 2 }], customer, address, payment: 'cod' }).expect(201)).body.order
    await request(app).post(`/api/orders/${placed.id}/return`).query({ mobile: customer.mobile }).send({ reason: 'damaged', details: 'Box arrived broken' }).expect(400)

    await request(app).patch(`/api/admin/orders/${placed.id}/status`).set(admin).send({ status: 'delivered' }).expect(200)
    const afterSale = (await request(app).get(`/api/products/${p.id}`)).body.product.stock

    await request(app).post(`/api/orders/${placed.id}/return`).query({ mobile: customer.mobile }).send({ reason: 'damaged', details: 'Box arrived broken' }).expect(201)
    await request(app).post(`/api/orders/${placed.id}/return`).query({ mobile: customer.mobile }).send({ reason: 'damaged', details: 'Box arrived broken' }).expect(409)
    await request(app).patch(`/api/admin/returns/${placed.id}`).set(admin).send({ status: 'refunded' }).expect(400) // must be received first
    await request(app).patch(`/api/admin/returns/${placed.id}`).set(admin).send({ status: 'approved' }).expect(200)
    await request(app).patch(`/api/admin/returns/${placed.id}`).set(admin).send({ status: 'received' }).expect(200)
    assert.equal((await request(app).get(`/api/products/${p.id}`)).body.product.stock, afterSale + 2, 'stock comes back')
    const done = await request(app).patch(`/api/admin/returns/${placed.id}`).set(admin).send({ status: 'refunded' }).expect(200)
    assert.equal(done.body.order.paymentStatus, 'refunded')
    assert.equal(done.body.order.returnRequest.status, 'refunded')
  })

  test('invoice is only for the owner', async () => {
    const p = await anyProduct()
    const placed = (await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer, address, payment: 'cod' }).expect(201)).body.order
    const inv = await request(app).get(`/api/orders/${placed.id}/invoice`).query({ mobile: customer.mobile }).expect(200)
    assert.match(inv.headers['content-type'], /html/)
    assert.match(inv.text, /Tax Invoice/)
    assert.match(inv.text, /CGST 9%/) // Uttar Pradesh is intra-state
    await request(app).get(`/api/orders/${placed.id}/invoice`).query({ mobile: '9000000009' }).expect(404)
  })
})

describe('admin tools', () => {
  test('dashboard numbers', async () => {
    const d = (await request(app).get('/api/admin/dashboard').set(admin).expect(200)).body
    assert.ok(d.totals.orders >= 2)
    assert.ok(d.totals.revenue > 0)
    assert.ok(Array.isArray(d.lowStock))
  })

  test('import creates hidden products and updates existing ones by SKU', async () => {
    const res = await request(app)
      .post('/api/admin/products/import')
      .set(admin)
      .send({ products: [
        { code: 'NEW-001', name: 'Imported Geyser 15 L', brand: 'Grandeur Bath', group: 'bathroom', cat: 'showers', type: 'Geyser', mrp: 9000, price: 7000, stock: 5 },
        { code: 'ISH1118', name: 'Delta 10 inch H2Okinetic Rain Shower', brand: 'Delta', group: 'bathroom', cat: 'showers', type: 'Rain Shower', mrp: 21100, price: 16000, stock: 30 },
        { code: 'BAD-1', name: 'Bad price', brand: 'X', group: 'bathroom', cat: 'showers', type: 'T', mrp: 10, price: 20 },
        { name: 'missing code' },
      ] })
      .expect(200)
    assert.equal(res.body.created, 1)
    assert.equal(res.body.updated, 1)
    assert.equal(res.body.errors.length, 2)
    assert.ok(!(await request(app).get('/api/products')).body.products.some((p) => p.code === 'NEW-001'), 'new import is hidden until allowed')
    assert.equal((await request(app).get('/api/products/ISH1118')).body.product.price, 16000)
  })

  test('image upload accepts images only', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    const ok = await request(app).post('/api/admin/uploads').set(admin).attach('files', png, { filename: 'tap.png', contentType: 'image/png' }).expect(201)
    assert.match(ok.body.urls[0], /\/uploads\/.+\.png$/)
    const file = ok.body.urls[0].split('/uploads/')[1]
    await request(app).get(`/uploads/${file}`).expect(200)
    await request(app).post('/api/admin/uploads').set(admin).attach('files', Buffer.from('hi'), { filename: 'x.exe', contentType: 'application/octet-stream' }).expect(400)
  })
})

describe('razorpay webhook', () => {
  test('rejects bad signatures and confirms a pending order', async () => {
    const p = await anyProduct()
    const placed = (await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer, address, payment: 'razorpay' }).expect(201)).body.order
    await Order.updateOne({ orderNo: placed.id }, { $set: { 'razorpay.orderId': 'order_TEST123' } })
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_TEST1', order_id: 'order_TEST123' } } } })

    await request(app).post('/api/payments/razorpay/webhook').set('Content-Type', 'application/json').set('X-Razorpay-Signature', 'bad').send(body).expect(400)
    const sig = crypto.createHmac('sha256', 'whsec_test').update(body).digest('hex')
    await request(app).post('/api/payments/razorpay/webhook').set('Content-Type', 'application/json').set('X-Razorpay-Signature', sig).send(body).expect(200)
    const o = (await request(app).get('/api/orders/track').query({ id: placed.id, mobile: customer.mobile })).body.order
    assert.equal(o.status, 'placed')
    assert.equal(o.paymentStatus, 'paid')
  })
})

describe('dispatch messages', () => {
  const place = async () => {
    const p = await anyProduct()
    return (await request(app).post('/api/orders').set(buyer).send({ items: [{ id: p.id, qty: 1 }], customer: { ...customer, mobile: '9700000001' }, address, payment: 'cod' }).expect(201)).body.order
  }

  test('party arranges transport: packed message, status confirmed', async () => {
    const order = await place()
    const res = await request(app).post(`/api/admin/orders/${order.id}/dispatch`).set(admin).send({ mode: 'party_transport' }).expect(200)
    assert.equal(res.body.order.status, 'confirmed')
    assert.equal(res.body.order.dispatch.mode, 'party_transport')
    assert.equal(
      res.body.message,
      `Hello ${customer.name},\nYour order ${order.id} is packed and ready for dispatch! 📦✨\nPlease arrange transport for pickup at your convenience. Kindly share the vehicle and driver details with us in advance so we can ensure a smooth loading process.\n\nThank you for choosing Grandeur Bath!`,
    )
    assert.ok(res.body.whatsappUrl.startsWith('https://wa.me/919700000001?text='))
    await request(app).post(`/api/admin/orders/${order.id}/dispatch`).send({ mode: 'party_transport' }).expect(401)
  })

  test('party pays freight: needs vehicle and driver, status shipped', async () => {
    const order = await place()
    await request(app).post(`/api/admin/orders/${order.id}/dispatch`).set(admin).send({ mode: 'freight_to_pay', vehicleNo: 'UP14AB1234' }).expect(400)
    const res = await request(app)
      .post(`/api/admin/orders/${order.id}/dispatch`)
      .set(admin)
      .send({ mode: 'freight_to_pay', vehicleNo: 'up14ab1234', driverName: 'Ramesh Kumar', driverPhone: '9876543210', freightAmount: 1500 })
      .expect(200)
    assert.equal(res.body.order.status, 'shipped')
    assert.equal(
      res.body.message,
      `Dear ${customer.name},\nYour order ${order.id} has been dispatched.\nVehicle: UP14AB1234, Driver: Ramesh Kumar (9876543210).\nPayable freight charges: ₹1,500 upon delivery.\nPlease arrange unloading at site.\n\nThank you for choosing Grandeur Bath!`,
    )
    const tracked = (await request(app).get('/api/orders/track').query({ id: order.id, mobile: '9700000001' })).body.order
    assert.equal(tracked.dispatch.driverName, 'Ramesh Kumar')

    await request(app).post(`/api/orders/${order.id}/cancel`).set(buyer).expect(400) // shipped orders cannot be cancelled
  })

  test('cancelled orders cannot be dispatched', async () => {
    const order = await place()
    await request(app).post(`/api/orders/${order.id}/cancel`).set(buyer).expect(200)
    await request(app).post(`/api/admin/orders/${order.id}/dispatch`).set(admin).send({ mode: 'party_transport' }).expect(400)
  })
})

describe('admin edits keep fields they do not send', () => {
  test('toggling a product, coupon or banner does not reset stock, minimum or placement', async () => {
    const { Product } = await import('../src/models/index.js')
    const p = await Product.findOne({ stock: { $gt: 0 } })
    const stock = p.stock
    await request(app).patch(`/api/admin/products/${p._id}`).set(admin).send({ showOnWebsite: !p.showOnWebsite }).expect(200)
    assert.equal((await Product.findById(p._id)).stock, stock)

    await request(app).post('/api/admin/products/import').set(admin).send({ products: [{ code: p.code, name: p.name, brand: p.brand, group: p.group, cat: p.cat, type: p.type, mrp: p.mrp, price: p.price }] }).expect(200)
    assert.equal((await Product.findById(p._id)).stock, stock, 'import without a stock column keeps stock')
    await request(app).patch(`/api/admin/products/${p._id}`).set(admin).send({ showOnWebsite: p.showOnWebsite }).expect(200)

    const c = (await request(app).post('/api/admin/coupons').set(admin).send({ code: 'KEEPMIN', type: 'flat', value: 100, min: 2000 }).expect(201)).body.coupon
    const paused = (await request(app).patch(`/api/admin/coupons/${c._id}`).set(admin).send({ active: false }).expect(200)).body.coupon
    assert.equal(paused.min, 2000)
    await request(app).delete(`/api/admin/coupons/${c._id}`).set(admin).expect(200)

    const b = (await request(app).post('/api/admin/banners').set(admin).send({ title: 'Side Promo', placement: 'side' }).expect(201)).body.item
    const off = (await request(app).patch(`/api/admin/banners/${b._id}`).set(admin).send({ active: false }).expect(200)).body.item
    assert.equal(off.placement, 'side')
    await request(app).delete(`/api/admin/banners/${b._id}`).set(admin).expect(200)
  })
})

describe('hide out-of-stock products', () => {
  test('the admin setting removes sold-out products from the website until stock is back', async () => {
    const { Product } = await import('../src/models/index.js')
    const p = await Product.findOne({ active: true, showOnWebsite: true, stock: { $gt: 0 } })
    const stock = p.stock
    await request(app).patch(`/api/admin/products/${p._id}`).set(admin).send({ stock: 0 }).expect(200)

    const shown = async () => (await request(app).get('/api/products').expect(200)).body.products.some((x) => x.code === p.code)
    assert.equal(await shown(), true, 'sold-out products are shown by default')

    const saved = (await request(app).put('/api/admin/settings').set(admin).send({ hideOutOfStock: true }).expect(200)).body.settings
    assert.equal(saved.hideOutOfStock, true)
    assert.equal(await shown(), false)
    await request(app).get(`/api/products/${p.slug}`).expect(404)
    const counts = (await request(app).get('/api/admin/settings').set(admin).expect(200)).body.counts
    assert.ok(counts.outOfStock >= 1)

    await request(app).patch(`/api/admin/products/${p._id}`).set(admin).send({ stock }).expect(200)
    assert.equal(await shown(), true, 'back on the website as soon as it has stock')

    await request(app).put('/api/admin/settings').set(admin).send({ hideOutOfStock: false }).expect(200)
  })
})
