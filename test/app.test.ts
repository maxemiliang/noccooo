import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type CryptoKey } from 'jose'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { app, type Env } from '../src/app'
import { accessAuth, authFromEnv, parseRaters } from '../src/auth'
import { createDb } from '../src/db'
import { doors, flavours, rankings, users } from '../src/db/schema'

// Expect tests: each scenario drives the app through its HTTP API and snapshots a readable
// transcript of what it sent and got back. To accept a changed transcript, run
// `make test-update` and read the diff.
//
// A real Postgres (make test starts one and sets TEST_DATABASE_URL); createDb applies the
// pending migrations. Auth is the real Cloudflare Access verifier, with a local signing key
// standing in for the team's. The scenarios build on each other and run in order.
const TEAM = 'https://noccooo-test.cloudflareaccess.com'
const AUD = 'test-aud-tag'
let env: Env
let signingKey: CryptoKey
let otherKey: CryptoKey

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL
  if (!url) throw new Error("TEST_DATABASE_URL isn't set (make test starts the test Postgres)")
  const pair = await generateKeyPair('ES256')
  signingKey = pair.privateKey
  otherKey = (await generateKeyPair('ES256')).privateKey
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' }
  env = {
    DB: createDb(url),
    AUTH: accessAuth({ teamDomain: TEAM, aud: AUD, keys: createLocalJWKSet({ keys: [jwk] }) })
  }
  await env.DB.ready
  // The test container keeps its data between runs; start every run from a clean slate.
  await env.DB.db.delete(rankings)
  await env.DB.db.delete(doors)
  await env.DB.db.delete(flavours)
  await env.DB.db.delete(users)
})

afterAll(async () => {
  await env.DB.close()
})

type JwtOpts = { aud?: string; iss?: string; exp?: string | number; key?: CryptoKey }

/** A Cf-Access-Jwt-Assertion like the one Access adds for `email`. */
function accessJwt(email: string, opts: JwtOpts = {}) {
  return new SignJWT({ email, type: 'app' })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(opts.iss ?? TEAM)
    .setAudience([opts.aud ?? AUD])
    .setSubject(email)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.key ?? signingKey)
}

const PEOPLE = { alice: 'alice@noccooo.dev', bob: 'bob@noccooo.dev', eve: 'eve@noccooo.dev' }

// 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

// ---- Transcript -------------------------------------------------------------------------

const log: string[] = []
beforeEach(() => {
  log.length = 0
})
const transcript = () => log.join('\n')

/**
 * Database ids differ between runs, so requests name them: `{alice}` and `{pepp}` in a path
 * or as a JSON string value stand for the ids remembered under those names.
 */
const ids: Record<string, number> = {}
function idOf(name: string) {
  const id = ids[name]
  if (id === undefined) throw new Error(`no id remembered as {${name}}`)
  return id
}

/** Responses show users as u1, u2… in the order first seen, so "the same row" stays visible. */
const userAliases = new Map<number, string>()
const userAlias = (id: number) => {
  if (!userAliases.has(id)) userAliases.set(id, `u${userAliases.size + 1}`)
  return userAliases.get(id)!
}

type Req = {
  /** Whose Access token (default alice); `email` for any other address. */
  as?: keyof typeof PEOPLE
  email?: string
  /** No token at all, or this one, described in the transcript by `label`. */
  anon?: boolean
  jwt?: string
  label?: string
  headers?: Record<string, string>
  json?: unknown
  body?: string | Uint8Array
  type?: string
  env?: Env
}

/** Send a request, add a line for it to the transcript and return the JSON body (if any). */
async function req(method: string, path: string, opts: Req = {}): Promise<any> {
  const headers: Record<string, string> = { ...opts.headers }
  const jwt = opts.anon ? undefined : (opts.jwt ?? (await accessJwt(opts.email ?? PEOPLE[opts.as ?? 'alice'])))
  if (jwt) headers['cf-access-jwt-assertion'] = jwt

  let body: string | Uint8Array | undefined
  let sent = ''
  if (opts.json !== undefined) {
    // Long strings are shortened in the transcript only.
    const raw = JSON.stringify(opts.json)
    const short = JSON.stringify(opts.json, (_, v) => (typeof v === 'string' && v.length > 40 ? `${v.slice(0, 8)}… (${v.length} chars)` : v))
    headers['content-type'] = 'application/json'
    body = raw.replace(/"\{(\w+)\}"/g, (_, name: string) => String(idOf(name)))
    sent = ' ' + short.replace(/"(\{\w+\})"/g, '$1')
  } else if (opts.body !== undefined) {
    headers['content-type'] = opts.type ?? 'application/octet-stream'
    body = opts.body
    sent = ` <${headers['content-type']}, ${typeof body === 'string' ? body.length : body.byteLength} bytes>`
  }

  const url = 'http://localhost' + path.replace(/\{(\w+)\}/g, (_, name: string) => String(idOf(name)))
  const res = await app.fetch(new Request(url, { method, headers, body }), opts.env ?? env)

  const type = res.headers.get('content-type') ?? ''
  const bytes = Buffer.from(await res.arrayBuffer())
  let json: unknown
  let shown: string
  if (type.includes('application/json')) {
    json = JSON.parse(bytes.toString('utf8'))
    shown = show(json)
  } else if (type.includes('text/html')) {
    // Parses (does not run) the page script: catches broken escaping in src/page.ts
    const script = /<script>([\s\S]*)<\/script>/.exec(bytes.toString('utf8'))?.[1]
    new Function(script ?? 'throw new Error("no script")')
    shown = 'page, script parses'
  } else {
    shown = bytes.length ? `<${type}, ${bytes.length} bytes${bytes.equals(PNG) ? ', the PNG' : ''}>` : ''
  }

  const who = opts.label ?? (opts.anon ? 'no token' : (opts.email ?? (opts.as && opts.as !== 'alice' ? opts.as : '')))
  log.push(then(`${method} ${path}${who ? ` (${who})` : ''}${sent} → ${res.status}`, shown))
  return json
}

/** A heading line in the transcript. */
const note = (text: string) => log.push(`-- ${text}`)

type J = any

/** `head` followed by `rest`: inline, or below it when `rest` is an indented list. */
const then = (head: string, rest: string) => (!rest ? head : rest.startsWith('\n') ? head + rest : `${head} ${rest}`)

const list = (items: J[], fmt: (x: J) => string) => (items.length ? items.map(x => '\n    ' + fmt(x)).join('') : '(none)')

const fmtUser = (u: J) => `${u.name}${u.email ? ` <${u.email}>` : ''} ${userAlias(u.id)}`

const fmtFlavour = (f: J) => {
  const own = `/api/flavours/${f.id}/image`
  if (f.hasImage) return `${f.name} +picture${f.imageUrl === own ? '' : ` at ${f.imageUrl}`}`
  return f.imageUrl === null ? f.name : `${f.name} imageUrl ${f.imageUrl} without a picture`
}

const fmtDoor = (d: J) => `${d.day}: ${d.flavour.name}${d.notes ? ` "${d.notes}"` : ''}${d.flavourId === d.flavour.id ? '' : ' (flavourId mismatch)'}`

const fmtRanking = (r: J) => `${r.tier} #${r.rank} ${r.flavour.name}${r.flavourId === r.flavour.id ? '' : ' (flavourId mismatch)'}`

const fmtSide = (tier: string | null, rank: number | null) => (tier ? `${tier} #${rank}` : '-')

/** A response body, compactly, by its shape. */
function show(b: J): string {
  if (b.error) return `${b.error}: ${b.message}`
  if (b.status) return `${b.status}, ${String(b.database).split(' ')[0]}`
  if ('maxRaters' in b) return `${b.email}: ${b.user ? `rater ${fmtUser(b.user)}` : 'viewer'}, maxRaters ${b.maxRaters}, dev ${b.dev}`
  if ('agreement' in b) {
    return then(
      `${b.a.name} vs ${b.b.name}: agreement ${b.agreement}, ${b.bothPlaced} both placed, ${b.sameTier} same tier`,
      list(
        b.entries,
        (e: J) =>
          `${e.flavour.name}: ${fmtSide(e.tierA, e.rankA)} | ${fmtSide(e.tierB, e.rankB)}` +
          (e.tierGap === null ? '' : `, tier gap ${e.tierGap}`)
      ) + then('\n  disagree most:', list(b.biggestDisagreements, (e: J) => e.flavour.name))
    )
  }
  if (b.rankings) return b.user ? then(`${b.user.name}:`, list(b.rankings, fmtRanking)) : list(b.rankings, fmtRanking)
  if (b.user) return fmtUser(b.user)
  if (b.users) return list(b.users, fmtUser)
  if (b.flavour) return fmtFlavour(b.flavour)
  if (b.flavours) return list(b.flavours, fmtFlavour)
  if (b.door) return fmtDoor(b.door)
  if (b.doors) return list(b.doors, fmtDoor)
  return JSON.stringify(b)
}

// ---- Scenarios --------------------------------------------------------------------------

it('auth: Cloudflare Access, raters and viewers', async () => {
  note('the cluster probe needs no Access; everything else does')
  await req('GET', '/health', { anon: true })
  await req('GET', '/', { anon: true })
  await req('GET', '/api/flavours', { anon: true })
  await req('GET', '/api/me', { jwt: 'not.a.jwt', label: 'garbage token' })
  await req('GET', '/api/me', { jwt: await accessJwt(PEOPLE.alice, { aud: 'other-app' }), label: 'other audience' })
  await req('GET', '/api/me', { jwt: await accessJwt(PEOPLE.alice, { iss: 'https://evil.cloudflareaccess.com' }), label: 'other issuer' })
  await req('GET', '/api/me', { jwt: await accessJwt(PEOPLE.alice, { exp: Math.floor(Date.now() / 1000) - 60 }), label: 'expired' })
  await req('GET', '/api/me', { jwt: await accessJwt(PEOPLE.alice, { key: otherKey }), label: 'other key' })
  await req('GET', '/api/me', { anon: true, headers: { 'cf-access-authenticated-user-email': PEOPLE.alice }, label: 'email header only' })
  await req('GET', '/api/me', { env: { DB: env.DB, AUTH: authFromEnv({}) }, label: 'auth not configured' })

  note('the first two people become raters, named after their email; the third is a viewer')
  ids.alice = (await req('GET', '/api/me', { email: 'Alice@Noccooo.dev' })).user.id
  await req('GET', '/api/me')
  ids.bob = (await req('GET', '/api/me', { as: 'bob' })).user.id
  await req('GET', '/api/me', { as: 'eve' })
  await req('GET', '/', { as: 'eve' })
  await req('GET', '/api/users', { as: 'eve' })
  await req('POST', '/api/flavours', { as: 'eve', json: { name: 'x' } })
  await req('PATCH', '/api/me', { as: 'eve', json: { name: 'Eve' } })

  note('raters rename themselves')
  await req('PATCH', '/api/me', { json: { name: '  Alice G  ' } })
  await req('PATCH', '/api/me', { json: { name: '' } })
  await req('PATCH', '/api/me', { json: { name: 'Alice' } })
  await req('GET', '/api/users/{alice}')
  await req('GET', '/api/users/999999')
  await req('GET', '/nope')

  expect(transcript()).toMatchInlineSnapshot(`
    "-- the cluster probe needs no Access; everything else does
    GET /health (no token) → 200 ok, PostgreSQL
    GET / (no token) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/flavours (no token) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (garbage token) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (other audience) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (other issuer) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (expired) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (other key) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (email header only) → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    GET /api/me (auth not configured) → 503 auth_unconfigured: auth is not configured: set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD (or AUTH_DEV=1 locally)
    -- the first two people become raters, named after their email; the third is a viewer
    GET /api/me (Alice@Noccooo.dev) → 200 alice@noccooo.dev: rater Alice <alice@noccooo.dev> u1, maxRaters 2, dev false
    GET /api/me → 200 alice@noccooo.dev: rater Alice <alice@noccooo.dev> u1, maxRaters 2, dev false
    GET /api/me (bob) → 200 bob@noccooo.dev: rater Bob <bob@noccooo.dev> u2, maxRaters 2, dev false
    GET /api/me (eve) → 200 eve@noccooo.dev: viewer, maxRaters 2, dev false
    GET / (eve) → 200 page, script parses
    GET /api/users (eve) → 200
        Alice <alice@noccooo.dev> u1
        Bob <bob@noccooo.dev> u2
    POST /api/flavours (eve) {"name":"x"} → 403 forbidden: only the 2 raters can make changes; you're signed in as a viewer
    PATCH /api/me (eve) {"name":"Eve"} → 403 forbidden: only the 2 raters can make changes; you're signed in as a viewer
    -- raters rename themselves
    PATCH /api/me {"name":"  Alice G  "} → 200 Alice G <alice@noccooo.dev> u1
    PATCH /api/me {"name":""} → 422 invalid_input: invalid input
    PATCH /api/me {"name":"Alice"} → 200 Alice <alice@noccooo.dev> u1
    GET /api/users/{alice} → 200 Alice <alice@noccooo.dev> u1
    GET /api/users/999999 → 404 not_found: no such user
    GET /nope → 404 not_found: no such route"
  `)
})

it('flavours and pictures', async () => {
  ids.pepp = (await req('POST', '/api/flavours', { json: { name: '  Peppermint ' } })).flavour.id
  await req('POST', '/api/flavours', { json: { name: 'peppermint' } })
  await req('POST', '/api/flavours', { json: { name: '  ' } })
  await req('POST', '/api/flavours', { json: {} })
  ids.salt = (await req('POST', '/api/flavours', { as: 'bob', json: { name: 'Salted caramel' } })).flavour.id
  ids.ginger = (await req('POST', '/api/flavours', { as: 'bob', json: { name: 'Gingerbread' } })).flavour.id
  await req('GET', '/api/flavours')
  await req('GET', '/api/flavours/{pepp}')
  await req('GET', '/api/flavours/999999')
  await req('PATCH', '/api/flavours/{pepp}', { json: { name: 'Peppermint bark' } })
  await req('PATCH', '/api/flavours/{pepp}', { json: { name: 'GINGERBREAD' } })

  note('pictures')
  await req('POST', '/api/flavours/{pepp}/image', { body: PNG, type: 'image/png' })
  await req('GET', '/api/flavours/{pepp}/image')
  await req('GET', '/api/flavours/{salt}/image')
  await req('POST', '/api/flavours/{salt}/image', { body: 'hello', type: 'text/plain' })
  await req('POST', '/api/flavours/{salt}/image', { body: Buffer.alloc(5 * 1024 * 1024 + 1), type: 'image/png' })
  await req('POST', '/api/flavours/{salt}/image', { as: 'eve', body: PNG, type: 'image/png' })
  await req('GET', '/api/flavours')

  note('deleting')
  ids.temp = (await req('POST', '/api/flavours', { json: { name: 'Temporary' } })).flavour.id
  await req('DELETE', '/api/flavours/{temp}', { as: 'eve' })
  await req('DELETE', '/api/flavours/{temp}')
  await req('GET', '/api/flavours/{temp}')

  expect(transcript()).toMatchInlineSnapshot(`
    "POST /api/flavours {"name":"  Peppermint "} → 201 Peppermint
    POST /api/flavours {"name":"peppermint"} → 409 conflict: there is already a flavour with that name
    POST /api/flavours {"name":"  "} → 422 invalid_input: invalid input
    POST /api/flavours {} → 422 invalid_input: invalid input
    POST /api/flavours (bob) {"name":"Salted caramel"} → 201 Salted caramel
    POST /api/flavours (bob) {"name":"Gingerbread"} → 201 Gingerbread
    GET /api/flavours → 200
        Gingerbread
        Peppermint
        Salted caramel
    GET /api/flavours/{pepp} → 200 Peppermint
    GET /api/flavours/999999 → 404 not_found: no such flavour
    PATCH /api/flavours/{pepp} {"name":"Peppermint bark"} → 200 Peppermint bark
    PATCH /api/flavours/{pepp} {"name":"GINGERBREAD"} → 409 conflict: there is already a flavour with that name
    -- pictures
    POST /api/flavours/{pepp}/image <image/png, 70 bytes> → 200 Peppermint bark +picture
    GET /api/flavours/{pepp}/image → 200 <image/png, 70 bytes, the PNG>
    GET /api/flavours/{salt}/image → 404 not_found: no such flavour or it has no picture
    POST /api/flavours/{salt}/image <text/plain, 5 bytes> → 415 unsupported_media_type: content-type must be one of image/png, image/jpeg, image/webp, image/gif, image/avif
    POST /api/flavours/{salt}/image <image/png, 5242881 bytes> → 413 too_large: image must be at most 5 MiB
    POST /api/flavours/{salt}/image (eve) <image/png, 70 bytes> → 403 forbidden: only the 2 raters can make changes; you're signed in as a viewer
    GET /api/flavours → 200
        Gingerbread
        Peppermint bark +picture
        Salted caramel
    -- deleting
    POST /api/flavours {"name":"Temporary"} → 201 Temporary
    DELETE /api/flavours/{temp} (eve) → 403 forbidden: only the 2 raters can make changes; you're signed in as a viewer
    DELETE /api/flavours/{temp} → 204
    GET /api/flavours/{temp} → 404 not_found: no such flavour"
  `)
})

it('doors: each rater their own calendar', async () => {
  await req('PUT', '/api/users/{alice}/doors/1', { json: { flavourId: '{pepp}', notes: '  minty, a bit sweet ' } })
  await req('PUT', '/api/users/{alice}/doors/2', { json: { flavourId: '{salt}' } })
  await req('PUT', '/api/users/{alice}/doors/3', { json: { flavourId: '{ginger}' } })
  await req('PUT', '/api/users/{bob}/doors/1', { as: 'bob', json: { flavourId: '{ginger}', notes: 'Mystery can: pear?' } })
  await req('PUT', '/api/users/{bob}/doors/2', { as: 'bob', json: { flavourId: '{pepp}' } })
  await req('PUT', '/api/users/{bob}/doors/5', { as: 'bob', json: { flavourId: '{salt}' } })
  await req('PUT', '/api/users/{alice}/doors/2', { json: { flavourId: '{salt}', notes: 'salty!' } })
  await req('GET', '/api/users/{alice}/doors', { as: 'eve' })
  await req('GET', '/api/users/{bob}/doors', { as: 'eve' })

  note('only the rater changes their doors; input is validated')
  await req('PUT', '/api/users/{alice}/doors/1', { anon: true, json: { flavourId: '{pepp}' } })
  await req('PUT', '/api/users/{alice}/doors/1', { as: 'bob', json: { flavourId: '{pepp}' } })
  await req('PUT', '/api/users/{alice}/doors/1', { as: 'eve', json: { flavourId: '{pepp}' } })
  await req('DELETE', '/api/users/{alice}/doors/1', { as: 'bob' })
  await req('PUT', '/api/users/{alice}/doors/25', { json: { flavourId: '{pepp}' } })
  await req('PUT', '/api/users/{alice}/doors/0', { json: { flavourId: '{pepp}' } })
  await req('PUT', '/api/users/{alice}/doors/1', { json: { flavourId: 999999 } })
  await req('PUT', '/api/users/{alice}/doors/1', { json: { name: 'x' } })
  await req('PUT', '/api/users/{alice}/doors/1', { json: { flavourId: '{pepp}', notes: 'x'.repeat(2001) } })
  await req('PUT', '/api/users/999999/doors/1', { json: { flavourId: '{pepp}' } })

  note('a flavour already behind another of your doors moves')
  await req('PUT', '/api/users/{alice}/doors/4', { json: { flavourId: '{ginger}' } })
  await req('PUT', '/api/users/{alice}/doors/3', { json: { flavourId: '{ginger}' } })

  note('a flavour that leaves your calendar leaves your tier list')
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: ['{pepp}'], A: ['{salt}'] } } })
  await req('PUT', '/api/users/{alice}/doors/1', { json: { flavourId: '{ginger}' } })
  await req('GET', '/api/users/{alice}/rankings')
  await req('DELETE', '/api/users/{alice}/doors/2')
  await req('DELETE', '/api/users/{alice}/doors/2')
  await req('GET', '/api/users/{alice}/rankings')

  note('back as it was; Bob’s calendar never moved')
  await req('PUT', '/api/users/{alice}/doors/1', { json: { flavourId: '{pepp}', notes: 'minty, a bit sweet' } })
  await req('PUT', '/api/users/{alice}/doors/2', { json: { flavourId: '{salt}', notes: 'salty!' } })
  await req('PUT', '/api/users/{alice}/doors/3', { json: { flavourId: '{ginger}' } })
  await req('GET', '/api/users/{alice}/doors')
  await req('GET', '/api/users/{bob}/doors')

  expect(transcript()).toMatchInlineSnapshot(`
    "PUT /api/users/{alice}/doors/1 {"flavourId":{pepp},"notes":"  minty, a bit sweet "} → 200 1: Peppermint bark "minty, a bit sweet"
    PUT /api/users/{alice}/doors/2 {"flavourId":{salt}} → 200 2: Salted caramel
    PUT /api/users/{alice}/doors/3 {"flavourId":{ginger}} → 200 3: Gingerbread
    PUT /api/users/{bob}/doors/1 (bob) {"flavourId":{ginger},"notes":"Mystery can: pear?"} → 200 1: Gingerbread "Mystery can: pear?"
    PUT /api/users/{bob}/doors/2 (bob) {"flavourId":{pepp}} → 200 2: Peppermint bark
    PUT /api/users/{bob}/doors/5 (bob) {"flavourId":{salt}} → 200 5: Salted caramel
    PUT /api/users/{alice}/doors/2 {"flavourId":{salt},"notes":"salty!"} → 200 2: Salted caramel "salty!"
    GET /api/users/{alice}/doors (eve) → 200
        1: Peppermint bark "minty, a bit sweet"
        2: Salted caramel "salty!"
        3: Gingerbread
    GET /api/users/{bob}/doors (eve) → 200
        1: Gingerbread "Mystery can: pear?"
        2: Peppermint bark
        5: Salted caramel
    -- only the rater changes their doors; input is validated
    PUT /api/users/{alice}/doors/1 (no token) {"flavourId":{pepp}} → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    PUT /api/users/{alice}/doors/1 (bob) {"flavourId":{pepp}} → 403 forbidden: you can only change your own doors
    PUT /api/users/{alice}/doors/1 (eve) {"flavourId":{pepp}} → 403 forbidden: only the 2 raters can make changes; you're signed in as a viewer
    DELETE /api/users/{alice}/doors/1 (bob) → 403 forbidden: you can only change your own doors
    PUT /api/users/{alice}/doors/25 {"flavourId":{pepp}} → 422 invalid_input: the door must be 1..24
    PUT /api/users/{alice}/doors/0 {"flavourId":{pepp}} → 422 invalid_input: the door must be 1..24
    PUT /api/users/{alice}/doors/1 {"flavourId":999999} → 422 invalid_input: no such flavour
    PUT /api/users/{alice}/doors/1 {"name":"x"} → 422 invalid_input: invalid input
    PUT /api/users/{alice}/doors/1 {"flavourId":{pepp},"notes":"xxxxxxxx… (2001 chars)"} → 422 invalid_input: invalid input
    PUT /api/users/999999/doors/1 {"flavourId":{pepp}} → 404 not_found: no such user
    -- a flavour already behind another of your doors moves
    PUT /api/users/{alice}/doors/4 {"flavourId":{ginger}} → 200 4: Gingerbread
    PUT /api/users/{alice}/doors/3 {"flavourId":{ginger}} → 200 3: Gingerbread
    -- a flavour that leaves your calendar leaves your tier list
    PUT /api/users/{alice}/rankings {"tiers":{"S":[{pepp}],"A":[{salt}]}} → 200
        S #1 Peppermint bark
        A #2 Salted caramel
    PUT /api/users/{alice}/doors/1 {"flavourId":{ginger}} → 200 1: Gingerbread
    GET /api/users/{alice}/rankings → 200 Alice:
        A #1 Salted caramel
    DELETE /api/users/{alice}/doors/2 → 204
    DELETE /api/users/{alice}/doors/2 → 404 not_found: nothing behind that door yet
    GET /api/users/{alice}/rankings → 200 Alice: (none)
    -- back as it was; Bob’s calendar never moved
    PUT /api/users/{alice}/doors/1 {"flavourId":{pepp},"notes":"minty, a bit sweet"} → 200 1: Peppermint bark "minty, a bit sweet"
    PUT /api/users/{alice}/doors/2 {"flavourId":{salt},"notes":"salty!"} → 200 2: Salted caramel "salty!"
    PUT /api/users/{alice}/doors/3 {"flavourId":{ginger}} → 200 3: Gingerbread
    GET /api/users/{alice}/doors → 200
        1: Peppermint bark "minty, a bit sweet"
        2: Salted caramel "salty!"
        3: Gingerbread
    GET /api/users/{bob}/doors → 200
        1: Gingerbread "Mystery can: pear?"
        2: Peppermint bark
        5: Salted caramel"
  `)
})

it('tier lists and compare', async () => {
  note('validation: your own list, only flavours behind your doors')
  await req('PUT', '/api/users/{alice}/rankings', { anon: true, json: { tiers: { S: ['{pepp}'] } } })
  await req('PUT', '/api/users/{alice}/rankings', { as: 'bob', json: { tiers: { S: ['{pepp}'] } } })
  await req('PUT', '/api/users/{alice}/rankings', { as: 'eve', json: { tiers: { S: ['{pepp}'] } } })
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: ['{pepp}'], A: ['{pepp}'] } } })
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: [999999] } } })
  ids.elsewhere = (await req('POST', '/api/flavours', { json: { name: 'Not in my calendar' } })).flavour.id
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: ['{elsewhere}'] } } })
  await req('DELETE', '/api/flavours/{elsewhere}')
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { Z: ['{pepp}'] } } })
  await req('PUT', '/api/users/{alice}/rankings', { json: { order: ['{pepp}'] } })
  await req('PUT', '/api/users/999999/rankings', { json: { tiers: {} } })

  note('a write replaces the whole list; ranks run in reading order')
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { A: ['{ginger}'], C: ['{pepp}', '{salt}'] } } })
  await req('GET', '/api/users/{alice}/rankings', { as: 'eve' })
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: {} } })

  note('compare')
  await req('GET', '/api/compare')
  await req('GET', '/api/compare?a={alice}&b={alice}')
  await req('GET', '/api/compare?a={alice}&b=999999')
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: ['{pepp}'], B: ['{salt}'], F: ['{ginger}'] } } })
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { S: ['{ginger}'], B: ['{salt}'], D: ['{pepp}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { S: ['{pepp}'], B: ['{salt}'], F: ['{ginger}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { A: ['{salt}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')

  note('only the flavours both placed count: Alice ranks one Bob doesn’t have between the shared ones')
  ids.extra = (await req('POST', '/api/flavours', { json: { name: 'Only Alice has it' } })).flavour.id
  await req('PUT', '/api/users/{alice}/doors/10', { json: { flavourId: '{extra}' } })
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: ['{pepp}', '{extra}'], B: ['{salt}'], F: ['{ginger}'] } } })
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { S: ['{pepp}'], A: ['{salt}'], F: ['{ginger}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { S: ['{ginger}'], A: ['{salt}'], F: ['{pepp}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')

  note('deleting a flavour takes it out of tier lists and calendars')
  await req('DELETE', '/api/flavours/{extra}')
  await req('GET', '/api/users/{alice}/rankings')
  await req('GET', '/api/users/{alice}/doors')

  note('agreement: same tier counts 1, a tier apart ½, further 0; order within a tier doesn’t count')
  await req('PUT', '/api/users/{alice}/rankings', { json: { tiers: { S: ['{pepp}', '{salt}'], F: ['{ginger}'] } } })
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { S: ['{salt}', '{pepp}'], F: ['{ginger}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { S: ['{salt}'], A: ['{pepp}'], F: ['{ginger}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')
  await req('PUT', '/api/users/{bob}/rankings', { as: 'bob', json: { tiers: { A: ['{pepp}', '{salt}', '{ginger}'] } } })
  await req('GET', '/api/compare?a={alice}&b={bob}')

  expect(transcript()).toMatchInlineSnapshot(`
    "-- validation: your own list, only flavours behind your doors
    PUT /api/users/{alice}/rankings (no token) {"tiers":{"S":[{pepp}]}} → 401 unauthorized: sign in through Cloudflare Access (no valid Cf-Access-Jwt-Assertion)
    PUT /api/users/{alice}/rankings (bob) {"tiers":{"S":[{pepp}]}} → 403 forbidden: you can only change your own tier list
    PUT /api/users/{alice}/rankings (eve) {"tiers":{"S":[{pepp}]}} → 403 forbidden: only the 2 raters can make changes; you're signed in as a viewer
    PUT /api/users/{alice}/rankings {"tiers":{"S":[{pepp}],"A":[{pepp}]}} → 422 invalid_input: a flavour is in the tier list twice
    PUT /api/users/{alice}/rankings {"tiers":{"S":[999999]}} → 422 invalid_input: those flavours are not behind any of your doors
    POST /api/flavours {"name":"Not in my calendar"} → 201 Not in my calendar
    PUT /api/users/{alice}/rankings {"tiers":{"S":[{elsewhere}]}} → 422 invalid_input: those flavours are not behind any of your doors
    DELETE /api/flavours/{elsewhere} → 204
    PUT /api/users/{alice}/rankings {"tiers":{"Z":[{pepp}]}} → 422 invalid_input: invalid input
    PUT /api/users/{alice}/rankings {"order":[{pepp}]} → 422 invalid_input: invalid input
    PUT /api/users/999999/rankings {"tiers":{}} → 404 not_found: no such user
    -- a write replaces the whole list; ranks run in reading order
    PUT /api/users/{alice}/rankings {"tiers":{"A":[{ginger}],"C":[{pepp},{salt}]}} → 200
        A #1 Gingerbread
        C #2 Peppermint bark
        C #3 Salted caramel
    GET /api/users/{alice}/rankings (eve) → 200 Alice:
        A #1 Gingerbread
        C #2 Peppermint bark
        C #3 Salted caramel
    PUT /api/users/{alice}/rankings {"tiers":{}} → 200 (none)
    -- compare
    GET /api/compare → 422 invalid_input: query params a and b (user ids) are required
    GET /api/compare?a={alice}&b={alice} → 422 invalid_input: a and b must be different users
    GET /api/compare?a={alice}&b=999999 → 404 not_found: no such user
    PUT /api/users/{alice}/rankings {"tiers":{"S":[{pepp}],"B":[{salt}],"F":[{ginger}]}} → 200
        S #1 Peppermint bark
        B #2 Salted caramel
        F #3 Gingerbread
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"S":[{ginger}],"B":[{salt}],"D":[{pepp}]}} → 200
        S #1 Gingerbread
        B #2 Salted caramel
        D #3 Peppermint bark
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 0.3333, 3 both placed, 1 same tier
        Gingerbread: F #3 | S #1, tier gap 5
        Peppermint bark: S #1 | D #3, tier gap 4
        Salted caramel: B #2 | B #2, tier gap 0
      disagree most:
        Gingerbread
        Peppermint bark
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"S":[{pepp}],"B":[{salt}],"F":[{ginger}]}} → 200
        S #1 Peppermint bark
        B #2 Salted caramel
        F #3 Gingerbread
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 1, 3 both placed, 3 same tier
        Gingerbread: F #3 | F #3, tier gap 0
        Peppermint bark: S #1 | S #1, tier gap 0
        Salted caramel: B #2 | B #2, tier gap 0
      disagree most: (none)
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"A":[{salt}]}} → 200
        A #1 Salted caramel
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement null, 1 both placed, 0 same tier
        Gingerbread: F #3 | -
        Peppermint bark: S #1 | -
        Salted caramel: B #2 | A #1, tier gap 1
      disagree most:
        Salted caramel
    -- only the flavours both placed count: Alice ranks one Bob doesn’t have between the shared ones
    POST /api/flavours {"name":"Only Alice has it"} → 201 Only Alice has it
    PUT /api/users/{alice}/doors/10 {"flavourId":{extra}} → 200 10: Only Alice has it
    PUT /api/users/{alice}/rankings {"tiers":{"S":[{pepp},{extra}],"B":[{salt}],"F":[{ginger}]}} → 200
        S #1 Peppermint bark
        S #2 Only Alice has it
        B #3 Salted caramel
        F #4 Gingerbread
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"S":[{pepp}],"A":[{salt}],"F":[{ginger}]}} → 200
        S #1 Peppermint bark
        A #2 Salted caramel
        F #3 Gingerbread
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 0.8333, 3 both placed, 2 same tier
        Gingerbread: F #4 | F #3, tier gap 0
        Only Alice has it: S #2 | -
        Peppermint bark: S #1 | S #1, tier gap 0
        Salted caramel: B #3 | A #2, tier gap 1
      disagree most:
        Salted caramel
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"S":[{ginger}],"A":[{salt}],"F":[{pepp}]}} → 200
        S #1 Gingerbread
        A #2 Salted caramel
        F #3 Peppermint bark
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 0.1667, 3 both placed, 0 same tier
        Gingerbread: F #4 | S #1, tier gap 5
        Only Alice has it: S #2 | -
        Peppermint bark: S #1 | F #3, tier gap 5
        Salted caramel: B #3 | A #2, tier gap 1
      disagree most:
        Gingerbread
        Peppermint bark
        Salted caramel
    -- deleting a flavour takes it out of tier lists and calendars
    DELETE /api/flavours/{extra} → 204
    GET /api/users/{alice}/rankings → 200 Alice:
        S #1 Peppermint bark
        B #2 Salted caramel
        F #3 Gingerbread
    GET /api/users/{alice}/doors → 200
        1: Peppermint bark "minty, a bit sweet"
        2: Salted caramel "salty!"
        3: Gingerbread
    -- agreement: same tier counts 1, a tier apart ½, further 0; order within a tier doesn’t count
    PUT /api/users/{alice}/rankings {"tiers":{"S":[{pepp},{salt}],"F":[{ginger}]}} → 200
        S #1 Peppermint bark
        S #2 Salted caramel
        F #3 Gingerbread
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"S":[{salt},{pepp}],"F":[{ginger}]}} → 200
        S #1 Salted caramel
        S #2 Peppermint bark
        F #3 Gingerbread
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 1, 3 both placed, 3 same tier
        Gingerbread: F #3 | F #3, tier gap 0
        Peppermint bark: S #1 | S #2, tier gap 0
        Salted caramel: S #2 | S #1, tier gap 0
      disagree most: (none)
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"S":[{salt}],"A":[{pepp}],"F":[{ginger}]}} → 200
        S #1 Salted caramel
        A #2 Peppermint bark
        F #3 Gingerbread
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 0.8333, 3 both placed, 2 same tier
        Gingerbread: F #3 | F #3, tier gap 0
        Peppermint bark: S #1 | A #2, tier gap 1
        Salted caramel: S #2 | S #1, tier gap 0
      disagree most:
        Peppermint bark
    PUT /api/users/{bob}/rankings (bob) {"tiers":{"A":[{pepp},{salt},{ginger}]}} → 200
        A #1 Peppermint bark
        A #2 Salted caramel
        A #3 Gingerbread
    GET /api/compare?a={alice}&b={bob} → 200 Alice vs Bob: agreement 0.3333, 3 both placed, 0 same tier
        Gingerbread: F #3 | A #3, tier gap 4
        Peppermint bark: S #1 | A #1, tier gap 1
        Salted caramel: S #2 | A #2, tier gap 1
      disagree most:
        Gingerbread
        Peppermint bark
        Salted caramel"
  `)
})

it('RATERS: configured raters and their names', async () => {
  for (const raw of [undefined, '  ', 'Maxi <A@B.fi>,Jabanan<c@d.fi>', 'maxi@b.fi', 'A <a@b.fi>, B <b@b.fi>, C <c@b.fi>']) {
    let result: string
    try {
      result = JSON.stringify(parseRaters(raw))
    } catch (e) {
      result = `throws ${(e as Error).message}`
    }
    log.push(`parseRaters(${JSON.stringify(raw)}) → ${result}`)
  }

  note('same database, raters named up front: Alice has a row from before but is not on the list')
  const configured = { ...env, RATERS: parseRaters('Maxi <Maxi@noccooo.dev>, Jabanan <janina@noccooo.dev>') }
  await req('GET', '/api/me', { env: configured, email: 'maxi@noccooo.dev' })
  await req('GET', '/api/me', { env: configured, email: 'janina@noccooo.dev' })
  await req('GET', '/api/me', { env: configured })
  await req('GET', '/api/users', { env: configured })

  expect(transcript()).toMatchInlineSnapshot(`
    "parseRaters(undefined) → null
    parseRaters("  ") → null
    parseRaters("Maxi <A@B.fi>,Jabanan<c@d.fi>") → [{"name":"Maxi","email":"a@b.fi"},{"name":"Jabanan","email":"c@d.fi"}]
    parseRaters("maxi@b.fi") → throws RATERS: expected "Name <email>", got "maxi@b.fi"
    parseRaters("A <a@b.fi>, B <b@b.fi>, C <c@b.fi>") → throws RATERS: at most 2 raters
    -- same database, raters named up front: Alice has a row from before but is not on the list
    GET /api/me (maxi@noccooo.dev) → 200 maxi@noccooo.dev: rater Maxi <maxi@noccooo.dev> u3, maxRaters 2, dev false
    GET /api/me (janina@noccooo.dev) → 200 janina@noccooo.dev: rater Jabanan <janina@noccooo.dev> u4, maxRaters 2, dev false
    GET /api/me → 200 alice@noccooo.dev: viewer, maxRaters 2, dev false
    GET /api/users → 200
        Maxi <maxi@noccooo.dev> u3
        Jabanan <janina@noccooo.dev> u4"
  `)
})
