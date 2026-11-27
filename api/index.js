// Vercel serverless entry: every request is rewritten here (see vercel.json).
// `npm start` (src/index.js) is still used on normal Node hosts like Render or Railway.
let ready = null

async function init() {
  const { config } = await import('../src/config.js')
  const { connectDb } = await import('../src/db.js')
  const { createApp } = await import('../src/app.js')
  await connectDb(config.mongoUri)
  return createApp()
}

export default async function handler(req, res) {
  // Reuse the app and the MongoDB connection while the function stays warm
  ready ??= init().catch((err) => {
    ready = null
    throw err
  })
  let app
  try {
    app = await ready
  } catch (err) {
    console.error('Startup failed:', err)
    res.statusCode = 500
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ ok: false, message: `Server startup failed: ${err.message}` }))
    return
  }
  return app(req, res)
}
