// All settings come from environment variables (see .env.example)
const env = process.env

export const config = {
  env: env.NODE_ENV || 'development',
  isProd: env.NODE_ENV === 'production',
  port: Number(env.PORT) || 5000,
  mongoUri: env.MONGODB_URI || '',
  jwtSecret: env.JWT_SECRET || 'dev-only-secret-change-me',
  jwtExpiresIn: env.JWT_EXPIRES_IN || '30d',
  // Empty or * = any website may call the API (safe: auth uses Bearer tokens, not cookies). Or a comma separated list.
  corsOrigins: (env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean),
  razorpay: {
    keyId: env.RAZORPAY_KEY_ID || '',
    keySecret: env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || '',
  },
  // Outgoing email. Without SMTP_HOST, emails are printed to the console instead of being sent.
  mail: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT) || 587,
    user: env.SMTP_USER || '',
    pass: (env.SMTP_PASS || '').replace(/\s+/g, ''), // Gmail shows app passwords in groups of four; spaces are dropped
    from: env.MAIL_FROM || 'Grandeur Bath <no-reply@grandeurbath.com>',
    adminTo: env.ADMIN_NOTIFY_EMAIL || '',
  },
  // Used in emails and invoices to link back to the website and to uploaded images
  // The live store, so links in emails and the admin "View website" never point at a developer's computer
  websiteUrl: (env.WEBSITE_URL || 'https://eshop-grandeurbath-u477.vercel.app').replace(/\/$/, ''),
  publicApiUrl: (env.PUBLIC_API_URL || `http://localhost:${Number(env.PORT) || 5000}`).replace(/\/$/, ''),
  // Vercel's disk is read-only except /tmp (files there are temporary)
  // Company product API (ERP). Products are copied into the database by src/productSync.js.
  // PRODUCT_API_URL empty = no sync (the admin manages products by hand).
  productApi: {
    url: env.PRODUCT_API_URL ?? 'https://api.gb-itpl.in/api/product/all',
    everyHours: Number(env.PRODUCT_SYNC_HOURS) || 6, // automatic sync interval on a normal Node host
    timeoutMs: Number(env.PRODUCT_API_TIMEOUT_MS) || 60000,
  },
  cronSecret: env.CRON_SECRET || '', // Vercel sends it as "Authorization: Bearer <CRON_SECRET>" on cron calls
  uploadDir: env.UPLOAD_DIR || (env.VERCEL ? '/tmp/uploads' : 'uploads'),
  company: {
    name: 'Grandeur Bath',
    legal: 'Ishan Tubes Private Limited',
    gstin: '09AACC19122J1ZE',
    address: '100, Prakash Industrial Estate, Near Raj Bagh Metro Station, Sahibabad, Ghaziabad, Uttar Pradesh',
    phone: '+91 88263 77525',
    email: 'info@grandeurbath.com',
  },
  admin: {
    email: env.ADMIN_EMAIL || '',
    password: env.ADMIN_PASSWORD || '',
  },
  // Default store rules; the admin can change them (stored in the Setting document)
  delivery: { freeAbove: 999, charge: 99, codLimit: 50000, gstRate: 18, returnDays: 7 },
}

export const razorpayEnabled = () => Boolean(config.razorpay.keyId && config.razorpay.keySecret)

// 'test' with rzp_test_ keys, 'live' with rzp_live_ keys, 'mock' without keys (development only)
export const paymentMode = () => (!razorpayEnabled() ? 'mock' : config.razorpay.keyId.startsWith('rzp_test_') ? 'test' : 'live')

if (config.razorpay.keyId && !/^rzp_(test|live)_[A-Za-z0-9]+$/.test(config.razorpay.keyId)) {
  console.warn('RAZORPAY_KEY_ID does not look like a Razorpay key (expected rzp_test_... or rzp_live_...)')
}
if (config.razorpay.keyId && !config.razorpay.keySecret) console.warn('RAZORPAY_KEY_SECRET is empty, online payments stay in mock mode')

if (config.isProd && config.jwtSecret === 'dev-only-secret-change-me') {
  throw new Error('JWT_SECRET must be set in production')
}
