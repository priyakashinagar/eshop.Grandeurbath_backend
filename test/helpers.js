// Sign up the way the website does: the form, then the code emailed to the address.
// Tests read the code from the X-Test-Otp header. Returns the final response (201 with token and user).
import assert from 'node:assert/strict'

export async function signUp(app, request, body) {
  const first = await request(app).post('/api/auth/signup').send(body)
  assert.equal(first.status, 200, `sign-up form: ${first.status} ${first.body.message || ''}`)
  const done = await request(app).post('/api/auth/signup/verify').send({ challenge: first.body.challenge, code: first.headers['x-test-otp'] })
  assert.equal(done.status, 201, `sign-up code: ${done.status} ${done.body.message || ''}`)
  return done
}
