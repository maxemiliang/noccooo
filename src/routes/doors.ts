import { and, asc, eq, ne } from 'drizzle-orm'
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../app'
import { doors, flavours, rankings, type User } from '../db/schema'
import { doorJson, findFlavour, findUser, parseId } from './shared'

/**
 * Each rater's own calendar: the two calendars hide the same flavours behind different
 * doors, so every rater says which flavour was behind each of their doors, with notes of
 * their own. Everyone may read every calendar; only its rater changes it.
 */
export const doorsApi = new Hono<AppEnv>()

const SetDoor = z.object({
  flavourId: z.int().positive(),
  notes: z.string().max(2000).optional()
})

function parseDay(raw: string | undefined): number | null {
  const day = parseId(raw)
  return day !== null && day <= 24 ? day : null
}

/** The user in :userId, or the response to send: 404 for nobody, 403 for someone else's calendar. */
async function ownCalendar(c: Context<AppEnv>): Promise<User | Response> {
  const userId = parseId(c.req.param('userId'))
  const user = userId ? await findUser(c, userId) : null
  if (!user) return c.json({ error: 'not_found', message: 'no such user' }, 404)
  if (c.get('rater')?.id !== user.id) {
    return c.json({ error: 'forbidden', message: 'you can only change your own doors' }, 403)
  }
  return user
}

doorsApi.get('/users/:userId/doors', async c => {
  const userId = parseId(c.req.param('userId'))
  const user = userId ? await findUser(c, userId) : null
  if (!user) return c.json({ error: 'not_found', message: 'no such user' }, 404)
  const rows = await c.env.DB.db
    .select({ door: doors, flavour: flavours })
    .from(doors)
    .innerJoin(flavours, eq(doors.flavourId, flavours.id))
    .where(eq(doors.userId, user.id))
    .orderBy(asc(doors.day))
  return c.json({ doors: rows.map(r => doorJson(r.door, r.flavour)) })
})

/**
 * Put a flavour behind one of your doors, with your notes. A flavour is behind at most one
 * of your doors, so if it was behind another one it moves here. The flavour that was behind
 * this door before leaves your tier list, since it's no longer in your calendar.
 */
doorsApi.put('/users/:userId/doors/:day', async c => {
  const user = await ownCalendar(c)
  if (user instanceof Response) return user
  const day = parseDay(c.req.param('day'))
  if (!day) return c.json({ error: 'invalid_input', message: 'the door must be 1..24' }, 422)

  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'invalid_json', message: 'request body is not valid JSON' }, 400)
  }
  const parsed = SetDoor.safeParse(body)
  if (!parsed.success) {
    return c.json({ error: 'invalid_input', message: 'invalid input', details: parsed.error.issues }, 422)
  }
  const flavour = await findFlavour(c, parsed.data.flavourId)
  if (!flavour) return c.json({ error: 'invalid_input', message: 'no such flavour' }, 422)
  const notes = parsed.data.notes?.trim() ?? ''

  const door = await c.env.DB.db.transaction(async tx => {
    const [before] = await tx
      .select()
      .from(doors)
      .where(and(eq(doors.userId, user.id), eq(doors.day, day)))
      .for('update')
    if (before && before.flavourId !== flavour.id) {
      await tx.delete(rankings).where(and(eq(rankings.userId, user.id), eq(rankings.flavourId, before.flavourId)))
    }
    // Behind another of your doors: it moves here.
    await tx
      .delete(doors)
      .where(and(eq(doors.userId, user.id), eq(doors.flavourId, flavour.id), ne(doors.day, day)))
    const [row] = await tx
      .insert(doors)
      .values({ userId: user.id, day, flavourId: flavour.id, notes })
      .onConflictDoUpdate({ target: [doors.userId, doors.day], set: { flavourId: flavour.id, notes, updatedAt: new Date() } })
      .returning()
    return row!
  })
  return c.json({ door: doorJson(door, flavour) })
})

/** Empty one of your doors; its flavour leaves your tier list too. */
doorsApi.delete('/users/:userId/doors/:day', async c => {
  const user = await ownCalendar(c)
  if (user instanceof Response) return user
  const day = parseDay(c.req.param('day'))
  if (!day) return c.json({ error: 'invalid_input', message: 'the door must be 1..24' }, 422)
  const removed = await c.env.DB.db.transaction(async tx => {
    const [door] = await tx
      .delete(doors)
      .where(and(eq(doors.userId, user.id), eq(doors.day, day)))
      .returning()
    if (door) {
      await tx.delete(rankings).where(and(eq(rankings.userId, user.id), eq(rankings.flavourId, door.flavourId)))
    }
    return door
  })
  if (!removed) return c.json({ error: 'not_found', message: 'nothing behind that door yet' }, 404)
  return c.body(null, 204)
})
