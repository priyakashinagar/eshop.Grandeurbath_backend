import { Router } from 'express'
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { PendingSignup, User, Product } from '../models/index.js'
import { HttpError, requireAuth, rules, signToken, validate } from '../middleware.js'
import { config } from '../config.js'
import { emit } from '../events.js'
import { setCtxUser } from '../context.js'
import { diff } from '../logging.js'

const r = Router()

// Slows down password guessing
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { ok: false, message: 'Too many attempts. Please try again in a few minutes.' } })


/* Login: password, then a one-time code sent to the account's email (both are needed for customers).
   Admin accounts sign in with the password only, because the admin panel login has no code step. */

// Code checks per IP (shared by login and sign-up); off in tests, which all run from one address
const otpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, skip: () => config.env === 'test', standardHeaders: 'draft-8', legacyHeaders: false, message: { ok: false, message: 'Too many attempts. Please try again in a few minutes.' } })
const OTP_MINUTES = 10
const otpHash = (user, code) => crypto.createHash('sha256').update(`${user._id}:${code}`).digest('hex')
const needsCode = (user) => user.role !== 'admin'
const maskEmail = (email) => email.replace(/^(.)(.*)(@.*)$/, (_m, a, mid, domain) => `${a}${'*'.repeat(Math.min(Math.max(mid.length, 3), 8))}${domain}`)

// Proof that the password step passed; only good for the code step of this user, for ten minutes
const challengeFor = (user) => jwt.sign({ sub: user._id.toString(), purpose: 'login-code' }, config.jwtSecret, { expiresIn: `${OTP_MINUTES}m` })
async function userFromChallenge(challenge) {
  let payload
  try {
    payload = jwt.verify(challenge, config.jwtSecret)
  } catch {
    throw new HttpError(400, 'Your login has timed out. Please enter your password again.')
  }
  if (payload.purpose !== 'login-code') throw new HttpError(400, 'Your login has timed out. Please enter your password again.')
  const user = await User.findById(payload.sub).select('+otpHash +otpExpires +otpTries')
  if (!user) throw new HttpError(400, 'Your login has timed out. Please enter your password again.')
  if (user.active === false) throw new HttpError(403, 'This account has been blocked. Please contact support.')
  return user
}

// Emails a new code to a user (login) or a pending sign-up; a code sent less than a minute ago is kept instead
// (resend: refused with 429)
async function sendCode(doc, res, { resend = false, kind = 'login' } = {}) {
  const fresh = doc.otpExpires && doc.otpExpires.getTime() - Date.now() > (OTP_MINUTES - 1) * 60 * 1000
  if (fresh) {
    if (resend) throw new HttpError(429, 'Please wait a minute before asking for a new code.')
    return
  }
  const code = String(crypto.randomInt(100000, 1000000))
  doc.otpHash = otpHash(doc, code)
  doc.otpExpires = new Date(Date.now() + OTP_MINUTES * 60 * 1000)
  doc.otpTries = 0
  await doc.save()
  const entity = kind === 'signup' ? { type: 'signup', id: doc.email } : { type: 'user', id: doc._id.toString() }
  emit('auth.otp_requested', { entity, data: { kind }, payload: { user: doc, code, minutes: OTP_MINUTES, kind } })
  if (config.env === 'test') res.set('X-Test-Otp', code)
}
const sendLoginCode = (user, res, opts) => sendCode(user, res, { ...opts, kind: 'login' })

// Checks a code; five wrong tries end it. Returns true when it matches (and uses it up).
async function useCode(doc, code) {
  if (!doc.otpHash || !doc.otpExpires || doc.otpExpires < new Date()) return false
  const ok = crypto.timingSafeEqual(Buffer.from(otpHash(doc, code)), Buffer.from(doc.otpHash))
  if (!ok) {
    doc.otpTries = (doc.otpTries || 0) + 1
    if (doc.otpTries >= 5) {
      doc.otpHash = undefined
      doc.otpExpires = undefined
    }
  } else {
    doc.otpHash = undefined
    doc.otpExpires = undefined
    doc.otpTries = undefined
  }
  await doc.save()
  return ok
}

const login = (user, res, method) => {
  setCtxUser(user)
  emit('auth.login', { entity: { type: 'user', id: user._id.toString() }, data: { role: user.role, method } })
  res.json({ ok: true, token: signToken(user), user: user.toPublic() })
}

// Step 1: password. Customers get { otpRequired, challenge, email } and a code by email; admins get the token.
r.post('/auth/login', authLimiter, validate(z.object({ id: z.string().trim().min(3).max(120), password: z.string().min(1).max(100) })), async (req, res) => {
  const key = req.body.id.toLowerCase()
  const user = await User.findOne({ $or: [{ mobile: key }, { email: key }] }).select('+passwordHash +otpExpires')
  if (!user || !(await bcrypt.compare(req.body.password, user.passwordHash))) {
    emit('auth.login_failed', { entity: user ? { type: 'user', id: user._id.toString() } : undefined, data: { login: req.body.id, reason: user ? 'wrong_password' : 'unknown_account' } })
    throw new HttpError(401, 'Mobile/email or password is incorrect')
  }
  if (user.active === false) {
    emit('auth.login_failed', { entity: { type: 'user', id: user._id.toString() }, data: { login: req.body.id, reason: 'blocked' } })
    throw new HttpError(403, 'This account has been blocked. Please contact support.')
  }
  if (!needsCode(user)) return login(user, res, 'password')
  if (!user.email) throw new HttpError(400, 'This account has no email for the login code. Please contact support.')
  await sendLoginCode(user, res)
  res.json({
    ok: true,
    otpRequired: true,
    challenge: challengeFor(user),
    email: maskEmail(user.email),
    message: `We sent a 6 digit code to ${maskEmail(user.email)}. It is valid for ${OTP_MINUTES} minutes.`,
  })
})

// Step 2: the code from the email
r.post(
  '/auth/login/verify',
  otpLimiter,
  validate(z.object({ challenge: z.string().min(20).max(2000), code: z.string().trim().regex(/^[0-9]{6}$/, 'Enter the 6 digit code') })),
  async (req, res) => {
    const user = await userFromChallenge(req.body.challenge)
    if (!(await useCode(user, req.body.code))) {
      emit('auth.login_failed', { entity: { type: 'user', id: user._id.toString() }, data: { reason: 'wrong_otp', tries: user.otpTries } })
      throw new HttpError(400, 'This code is wrong or has expired. Please try again or ask for a new code.')
    }
    login(user, res, 'password+otp')
  },
)

/* Sign-up: the form, then the code sent to the email. The account is created only after the code. */

const signupChallenge = (pending) => jwt.sign({ sub: pending._id.toString(), purpose: 'signup-code' }, config.jwtSecret, { expiresIn: `${OTP_MINUTES}m` })
async function pendingFromChallenge(challenge) {
  const expired = () => new HttpError(400, 'Your sign-up has timed out. Please fill in the form again.')
  let payload
  try {
    payload = jwt.verify(challenge, config.jwtSecret)
  } catch {
    throw expired()
  }
  if (payload.purpose !== 'signup-code') throw expired()
  const pending = await PendingSignup.findById(payload.sub)
  if (!pending) throw expired()
  return pending
}
const taken = ({ mobile, email }) => User.exists({ $or: [{ mobile }, { email }] })
const takenError = () => new HttpError(409, 'An account with this mobile or email already exists. Please log in.')

// Step 1: the form. Nothing is created yet; a code goes to the email.
r.post(
  '/auth/signup',
  authLimiter,
  validate(z.object({ name: rules.name, mobile: rules.mobile, email: rules.email, password: z.string().min(6, 'Use at least 6 characters').max(100) })),
  async (req, res) => {
    const { name, mobile, email, password } = req.body
    if (await taken(req.body)) throw takenError()
    await PendingSignup.deleteMany({ $or: [{ mobile }, { email }] }) // a new form replaces an unfinished one
    const pending = await PendingSignup.create({ name, mobile, email, passwordHash: await bcrypt.hash(password, 10) })
    await sendCode(pending, res, { kind: 'signup' })
    res.json({
      ok: true,
      otpRequired: true,
      challenge: signupChallenge(pending),
      email: maskEmail(email),
      message: `We sent a 6 digit code to ${maskEmail(email)} to confirm your account. It is valid for ${OTP_MINUTES} minutes.`,
    })
  },
)

// Step 2: the code. Creates the account and logs in.
r.post(
  '/auth/signup/verify',
  otpLimiter,
  validate(z.object({ challenge: z.string().min(20).max(2000), code: z.string().trim().regex(/^[0-9]{6}$/, 'Enter the 6 digit code') })),
  async (req, res) => {
    const pending = await pendingFromChallenge(req.body.challenge)
    if (!(await useCode(pending, req.body.code))) throw new HttpError(400, 'This code is wrong or has expired. Please try again or ask for a new code.')
    if (await taken(pending)) {
      await pending.deleteOne()
      throw takenError()
    }
    const user = await User.create({ name: pending.name, mobile: pending.mobile, email: pending.email, passwordHash: pending.passwordHash })
    await pending.deleteOne()
    setCtxUser(user)
    emit('auth.signup', { entity: { type: 'user', id: user._id.toString() }, data: { mobile: user.mobile, email: user.email, verified: 'email' } })
    res.status(201).json({ ok: true, token: signToken(user), user: user.toPublic() })
  },
)

r.post('/auth/signup/resend', otpLimiter, validate(z.object({ challenge: z.string().min(20).max(2000) })), async (req, res) => {
  const pending = await pendingFromChallenge(req.body.challenge)
  await sendCode(pending, res, { resend: true, kind: 'signup' })
  res.json({ ok: true, message: `A new code has been sent to ${maskEmail(pending.email)}.` })
})

r.post('/auth/login/resend', otpLimiter, validate(z.object({ challenge: z.string().min(20).max(2000) })), async (req, res) => {
  const user = await userFromChallenge(req.body.challenge)
  await sendLoginCode(user, res, { resend: true })
  res.json({ ok: true, message: `A new code has been sent to ${maskEmail(user.email)}.` })
})

r.get('/me', requireAuth, (req, res) => res.json({ ok: true, user: req.user.toPublic() }))

r.put('/me', requireAuth, validate(z.object({ name: rules.name.optional(), email: rules.email.optional() })), async (req, res) => {
  const before = { name: req.user.name, email: req.user.email }
  Object.assign(req.user, req.body)
  emit('account.updated', { entity: { type: 'user', id: req.user._id.toString() }, changes: diff(before, req.body) })
  await req.user.save()
  res.json({ ok: true, user: req.user.toPublic() })
})

/* Passwords */

r.post(
  '/me/password',
  requireAuth,
  validate(z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(6, 'Use at least 6 characters').max(100) })),
  async (req, res) => {
    const user = await User.findById(req.user._id).select('+passwordHash')
    if (!(await bcrypt.compare(req.body.currentPassword, user.passwordHash))) throw new HttpError(400, 'Current password is incorrect')
    user.passwordHash = await bcrypt.hash(req.body.newPassword, 10)
    await user.save()
    emit('auth.password_changed', { entity: { type: 'user', id: user._id.toString() } })
    res.json({ ok: true, message: 'Password changed' })
  },
)

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex')

// Always answers the same way so nobody can find out which emails have accounts
r.post('/auth/forgot-password', authLimiter, validate(z.object({ email: rules.email })), async (req, res) => {
  const user = await User.findOne({ email: req.body.email, active: { $ne: false } })
  if (user) {
    const token = crypto.randomBytes(32).toString('hex')
    user.resetTokenHash = hashToken(token)
    user.resetTokenExpires = new Date(Date.now() + 30 * 60 * 1000)
    await user.save()
    emit('auth.password_reset_requested', {
      entity: { type: 'user', id: user._id.toString() },
      payload: { user, link: `${config.websiteUrl}/reset-password?token=${token}` },
    })
    // Lets tests and local development continue without an email server
    if (config.env === 'test') res.set('X-Test-Reset-Token', token)
  }
  res.json({ ok: true, message: 'If an account exists for this email, a reset link has been sent.' })
})

r.post('/auth/reset-password', authLimiter, validate(z.object({ token: z.string().length(64), password: z.string().min(6, 'Use at least 6 characters').max(100) })), async (req, res) => {
  const user = await User.findOne({ resetTokenHash: hashToken(req.body.token), resetTokenExpires: { $gt: new Date() } }).select('+resetTokenHash +resetTokenExpires')
  if (!user) throw new HttpError(400, 'This reset link is invalid or has expired. Please request a new one.')
  user.passwordHash = await bcrypt.hash(req.body.password, 10)
  user.resetTokenHash = undefined
  user.resetTokenExpires = undefined
  await user.save()
  setCtxUser(user)
  emit('auth.password_reset', { entity: { type: 'user', id: user._id.toString() } })
  res.json({ ok: true, token: signToken(user), user: user.toPublic(), message: 'Password updated' })
})

/* Saved addresses */

const addressFields = z.object({
  label: z.string().trim().max(30).optional(),
  name: rules.name.optional(),
  mobile: rules.mobile.optional(),
  line1: z.string().trim().min(5, 'Please enter your address').max(300),
  landmark: z.string().trim().max(120).optional(),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  pincode: rules.pincode,
  gstin: z.string().trim().toUpperCase().max(15).optional(),
  isDefault: z.boolean().optional(),
})

const setDefault = (user, id) => user.addresses.forEach((a) => (a.isDefault = a._id.equals(id)))

r.get('/me/addresses', requireAuth, (req, res) => res.json({ ok: true, addresses: req.user.addresses }))

r.post('/me/addresses', requireAuth, validate(addressFields), async (req, res) => {
  if (req.user.addresses.length >= 10) throw new HttpError(400, 'You can save up to 10 addresses')
  req.user.addresses.push(req.body)
  const added = req.user.addresses.at(-1)
  if (req.body.isDefault || req.user.addresses.length === 1) setDefault(req.user, added._id)
  await req.user.save()
  emit('account.address_added', { entity: { type: 'user', id: req.user._id.toString() }, data: { addressId: added._id.toString(), city: added.city, pincode: added.pincode } })
  res.status(201).json({ ok: true, addresses: req.user.addresses })
})

r.patch('/me/addresses/:addressId', requireAuth, validate(addressFields.partial()), async (req, res) => {
  const a = req.user.addresses.id(req.params.addressId)
  if (!a) throw new HttpError(404, 'Address not found')
  Object.assign(a, req.body)
  if (req.body.isDefault) setDefault(req.user, a._id)
  await req.user.save()
  emit('account.address_updated', { entity: { type: 'user', id: req.user._id.toString() }, data: { addressId: a._id.toString(), fields: Object.keys(req.body) } })
  res.json({ ok: true, addresses: req.user.addresses })
})

r.delete('/me/addresses/:addressId', requireAuth, async (req, res) => {
  const a = req.user.addresses.id(req.params.addressId)
  if (!a) throw new HttpError(404, 'Address not found')
  const wasDefault = a.isDefault
  a.deleteOne()
  if (wasDefault && req.user.addresses.length) req.user.addresses[0].isDefault = true
  await req.user.save()
  emit('account.address_removed', { entity: { type: 'user', id: req.user._id.toString() }, data: { addressId: req.params.addressId } })
  res.json({ ok: true, addresses: req.user.addresses })
})

/* Cart and wishlist saved on the account, so they follow the customer across devices */

const knownSlugs = async (slugs) => new Set((await Product.find({ slug: { $in: slugs }, active: true }).select('slug')).map((p) => p.slug))

r.get('/me/cart', requireAuth, (req, res) => {
  res.json({ ok: true, cart: req.user.cart.map((i) => ({ id: i.product, qty: i.qty })), wishlist: req.user.wishlist })
})

r.put(
  '/me/cart',
  requireAuth,
  validate(
    z.object({
      cart: z.array(z.object({ id: z.string().min(1).max(200), qty: z.number().int().min(1).max(999) })).max(100),
      wishlist: z.array(z.string().min(1).max(200)).max(200).optional(),
    }),
  ),
  async (req, res) => {
    const { cart, wishlist } = req.body
    const ok = await knownSlugs([...cart.map((i) => i.id), ...(wishlist || [])])
    req.user.cart = cart.filter((i) => ok.has(i.id)).map((i) => ({ product: i.id, qty: i.qty }))
    if (wishlist) req.user.wishlist = [...new Set(wishlist.filter((id) => ok.has(id)))]
    await req.user.save()
    emit('account.cart_saved', { entity: { type: 'user', id: req.user._id.toString() }, data: { items: req.user.cart.length, wishlist: req.user.wishlist.length } })
    res.json({ ok: true })
  },
)

export default r
