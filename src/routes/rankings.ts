import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app'
import { doors, flavours, rankings, TIERS, type Tier } from '../db/schema'
import { findUser, flavourJson, parseId } from './shared'

export const rankingsApi = new Hono<AppEnv>()

const flavourIds = z.array(z.int().positive()).optional()

/** The whole tier list: flavour ids per tier, best first within the tier. Missing tiers are empty. */
const SetTiers = z.object({
  tiers: z.strictObject({ S: flavourIds, A: flavourIds, B: flavourIds, C: flavourIds, D: flavourIds, F: flavourIds })
})

type RankingEntry = {
  flavourId: number
  rank: number
  tier: Tier
  flavour: ReturnType<typeof flavourJson>
}

async function listRankings(c: Context<AppEnv>, userId: number): Promise<RankingEntry[]> {
  const rows = await c.env.DB.db
    .select({ rank: rankings.rank, tier: rankings.tier, flavour: flavours })
    .from(rankings)
    .innerJoin(flavours, eq(rankings.flavourId, flavours.id))
    .where(eq(rankings.userId, userId))
    .orderBy(asc(rankings.rank))
  // Numbered from the stored order, so a deleted flavour leaves no gap.
  return rows.map((row, i) => ({
    flavourId: row.flavour.id,
    rank: i + 1,
    tier: row.tier,
    flavour: flavourJson(row.flavour)
  }))
}

/**
 * Replace a rater's whole tier list. Only the rater themself may do it, and only with the
 * flavours behind their own doors. Ranks number the placed flavours in reading order: S left
 * to right, then A, and so on.
 */
rankingsApi.put('/users/:userId/rankings', async c => {
  const userId = parseId(c.req.param('userId'))
  const rater = c.get('rater')
  const user = userId ? await findUser(c, userId) : null
  if (!userId || !user) return c.json({ error: 'not_found', message: 'no such user' }, 404)
  if (rater?.id !== userId) {
    return c.json({ error: 'forbidden', message: 'you can only change your own tier list' }, 403)
  }

  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_json', message: 'request body is not valid JSON' }, 400)
  }
  const parsed = SetTiers.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'invalid_input', message: 'invalid input', details: parsed.error.issues }, 422)
  }
  const placed = TIERS.flatMap(tier => (parsed.data.tiers[tier] ?? []).map(flavourId => ({ tier, flavourId })))
  const order = placed.map(p => p.flavourId)
  if (new Set(order).size !== order.length) {
    return c.json({ error: 'invalid_input', message: 'a flavour is in the tier list twice' }, 422)
  }
  // You rank what you've found behind your own doors.
  if (order.length > 0) {
    const found = await c.env.DB.db
      .select({ id: doors.flavourId })
      .from(doors)
      .where(and(eq(doors.userId, userId), inArray(doors.flavourId, order)))
    if (found.length !== order.length) {
      const known = new Set(found.map(f => f.id))
      return c.json(
        {
          error: 'invalid_input',
          message: 'those flavours are not behind any of your doors',
          details: { missing: order.filter(id => !known.has(id)) }
        },
        422
      )
    }
  }

  await c.env.DB.db.transaction(async tx => {
    await tx.delete(rankings).where(eq(rankings.userId, userId))
    if (order.length > 0) {
      await tx.insert(rankings).values(placed.map(({ tier, flavourId }, i) => ({ userId, flavourId, tier, rank: i + 1 })))
    }
  })
  return c.json({ rankings: await listRankings(c, userId) })
})

rankingsApi.get('/users/:userId/rankings', async c => {
  const userId = parseId(c.req.param('userId'))
  const user = userId ? await findUser(c, userId) : null
  if (!userId || !user) return c.json({ error: 'not_found', message: 'no such user' }, 404)
  return c.json({ user: { id: user.id, name: user.name }, rankings: await listRankings(c, userId) })
})

/**
 * How much one flavour counts towards agreement, by how many tiers apart the two raters put
 * it: the same tier fully, the next tier half (a near miss), anything further not at all.
 */
const TIER_CREDIT = [1, 0.5]

/**
 * Compare two raters over the flavours both placed (each ranks only what's behind their own
 * doors): each flavour with both tiers and the tier gap, how many share a tier, the
 * agreement (the average TIER_CREDIT, 0..1) and the biggest disagreements. The order within
 * a tier doesn't count.
 */
rankingsApi.get('/compare', async c => {
  const a = parseId(c.req.query('a'))
  const b = parseId(c.req.query('b'))
  if (!a || !b) {
    return c.json({ error: 'invalid_input', message: 'query params a and b (user ids) are required' }, 422)
  }
  if (a === b) {
    return c.json({ error: 'invalid_input', message: 'a and b must be different users' }, 422)
  }
  const [userA, userB] = await Promise.all([findUser(c, a), findUser(c, b)])
  if (!userA || !userB) return c.json({ error: 'not_found', message: 'no such user' }, 404)

  const [rankA, rankB, allFlavours] = await Promise.all([
    listRankings(c, a),
    listRankings(c, b),
    c.env.DB.db.select().from(flavours).orderBy(asc(sql`lower(${flavours.name})`), asc(flavours.id))
  ])
  const byA = new Map(rankA.map(r => [r.flavourId, r]))
  const byB = new Map(rankB.map(r => [r.flavourId, r]))

  const entries = allFlavours.map(f => {
    const ea = byA.get(f.id)
    const eb = byB.get(f.id)
    return {
      flavour: flavourJson(f),
      tierA: ea?.tier ?? null,
      tierB: eb?.tier ?? null,
      rankA: ea?.rank ?? null,
      rankB: eb?.rank ?? null,
      // How many tiers apart; null unless both placed it.
      tierGap: ea && eb ? Math.abs(TIERS.indexOf(ea.tier) - TIERS.indexOf(eb.tier)) : null
    }
  })

  const both = entries.filter(e => e.tierGap !== null)
  const n = both.length
  const credit = both.reduce((sum, e) => sum + (TIER_CREDIT[e.tierGap!] ?? 0), 0)
  // A single flavour in common says too little to put a number on.
  const agreement = n >= 2 ? Math.round((credit / n) * 10000) / 10000 : null
  const sameTier = both.filter(e => e.tierGap === 0).length
  // Widest tier gap first; equal gaps keep the name order.
  const biggestDisagreements = both
    .filter(e => e.tierGap! > 0)
    .sort((x, y) => y.tierGap! - x.tierGap!)
    .slice(0, 5)

  return c.json({
    a: { id: userA.id, name: userA.name },
    b: { id: userB.id, name: userB.name },
    agreement,
    bothPlaced: n,
    sameTier,
    entries,
    biggestDisagreements
  })
})
