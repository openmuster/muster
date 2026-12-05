import { describe, expect, it } from 'vitest'
import { CRON_MAX, nextFire, parseCron, TZ_MAX, ZONE_CACHE_MAX, zoneOf, zonesCached } from '../src/core/cron.ts'
import { Failure } from '../src/failure.ts'

/** The fire after `after`, as an ISO string, or null for none. Expected values were checked with Intl on its own. */
const next = (expr: string, after: string, tz = 'UTC') => {
  const at = nextFire(parseCron(expr), tz, Date.parse(after))
  return at === null ? null : new Date(at).toISOString()
}

/** The next `n` fires after `after`, each from the one before. */
const fires = (expr: string, after: string, tz: string, n: number) => {
  const out: string[] = []
  let at = Date.parse(after)
  for (let i = 0; i < n; i++) {
    at = nextFire(parseCron(expr), tz, at)!
    out.push(new Date(at).toISOString())
  }
  return out
}

/** What a refusal says, as data. */
const refused = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof Failure) return error.toJSON()
    throw error
  }
  throw new Error('expected a refusal')
}

describe('cron expressions', () => {
  // 2026-01-01 is a Thursday.
  it.each([
    ['* * * * *', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'],
    ['* * * * *', '2026-01-01T00:00:30.000Z', '2026-01-01T00:01:00.000Z'],
    ['*/15 * * * *', '2026-01-01T00:07:00.000Z', '2026-01-01T00:15:00.000Z'],
    ['5-10/2 * * * *', '2026-01-01T00:06:00.000Z', '2026-01-01T00:07:00.000Z'],
    ['0,30 9-17 * * *', '2026-01-01T09:30:00.000Z', '2026-01-01T10:00:00.000Z'],
    ['0 9 * * MON-FRI', '2026-01-01T00:00:00.000Z', '2026-01-01T09:00:00.000Z'],
    ['0 9 * * MON-FRI', '2026-01-02T09:00:00.000Z', '2026-01-05T09:00:00.000Z'],
    ['0 0 * * 7', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z'],
    ['0 0 * * sun', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z'],
    ['30 2 1 * *', '2026-01-01T00:00:00.000Z', '2026-01-01T02:30:00.000Z'],
    ['0 0 1 JAN,jul *', '2026-01-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'],
    ['0 0 1 */3 *', '2026-01-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'],
    // A day of the month and a day of the week, both given: either one.
    ['0 12 13 * FRI', '2026-01-01T00:00:00.000Z', '2026-01-02T12:00:00.000Z'],
    ['0 12 13 * FRI', '2026-01-09T12:00:00.000Z', '2026-01-13T12:00:00.000Z'],
    ['0 0 29 2 *', '2026-01-01T00:00:00.000Z', '2028-02-29T00:00:00.000Z'],
    ['@hourly', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z'],
    ['@daily', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'],
    ['@weekly', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z'],
    ['@monthly', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'],
  ])('%s after %s is %s (UTC)', (expr, after, expected) => {
    expect(next(expr, after)).toBe(expected)
  })

  it('reads the fields in the zone it is given', () => {
    expect(next('0 22 * * 1-5', '2026-01-01T00:00:00.000Z', 'Europe/Bucharest')).toBe('2026-01-01T20:00:00.000Z')
    expect(next('0 9 * * *', '2026-01-01T00:00:00.000Z', 'America/New_York')).toBe('2026-01-01T14:00:00.000Z')
  })

  describe('a local time the clocks skip fires once, at the next minute there is', () => {
    it('Europe/Bucharest, 29 March 2026: 03:00 to 03:59 never happen', () => {
      expect(fires('30 3 * * *', '2026-03-28T12:00:00.000Z', 'Europe/Bucharest', 2)).toEqual(['2026-03-29T01:00:00.000Z', '2026-03-30T00:30:00.000Z'])
    })

    it('America/New_York, 8 March 2026: 02:00 to 02:59 never happen', () => {
      expect(fires('30 2 * * *', '2026-03-07T12:00:00.000Z', 'America/New_York', 2)).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-09T06:30:00.000Z'])
    })

    it('every fifteen minutes across the gap: the four skipped times and 04:00 are one send, in order', () => {
      expect(fires('*/15 * * * *', '2026-03-29T00:30:00.000Z', 'Europe/Bucharest', 4)).toEqual(['2026-03-29T00:45:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-29T01:15:00.000Z', '2026-03-29T01:30:00.000Z'])
    })
  })

  describe('a local time the clocks pass twice fires once, the first time', () => {
    it('Europe/Bucharest, 25 October 2026: 03:00 to 03:59 happen twice', () => {
      expect(fires('30 3 * * *', '2026-10-24T12:00:00.000Z', 'Europe/Bucharest', 2)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z'])
    })

    it('America/New_York, 1 November 2026: 01:00 to 01:59 happen twice', () => {
      expect(fires('30 1 * * *', '2026-10-31T12:00:00.000Z', 'America/New_York', 2)).toEqual(['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z'])
    })

    it('asked during the second pass, it waits for the next day rather than sending that time again', () => {
      expect(next('30 1 * * *', '2026-11-01T06:00:00.000Z', 'America/New_York')).toBe('2026-11-02T06:30:00.000Z')
    })

    it('every thirty minutes across it: the repeated times are not sent again', () => {
      expect(fires('*/30 * * * *', '2026-10-25T00:00:00.000Z', 'Europe/Bucharest', 3)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-25T02:00:00.000Z', '2026-10-25T02:30:00.000Z'])
    })
  })

  it('refuses what is not an expression, as invalid_schedule with what was wrong', () => {
    for (const expr of ['* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '10-5 * * * *', 'a * * * *', '1,,2 * * * *', '', '@reboot']) {
      expect(refused(() => parseCron(expr)), expr).toMatchObject({ reason: 'invalid_schedule' })
    }
  })

  it('suggests the name it was probably meant to be', () => {
    expect(refused(() => parseCron('0 9 * * MOM'))).toMatchObject({ reason: 'invalid_schedule', hint: 'Did you mean MON?' })
    expect(refused(() => parseCron('0 9 1 JNA *'))).toMatchObject({ hint: 'Did you mean JAN?' })
    expect(refused(() => parseCron('@dayly'))).toMatchObject({ hint: 'Did you mean @daily?' })
  })

  it('refuses one that never fires, such as 31 February', () => {
    expect(refused(() => parseCron('0 0 31 2 *'))).toMatchObject({ reason: 'invalid_schedule', message: expect.stringContaining('never') })
    expect(refused(() => parseCron('0 0 31 4,6,9,11 *'))).toMatchObject({ reason: 'invalid_schedule' })
  })

  it('keeps one formatter per zone however it is spelled, and no more than its cap', () => {
    const before = zonesCached()
    const spellings = ['Europe/Bucharest', 'europe/bucharest', 'EUROPE/BUCHAREST', 'eUrOpE/bUcHaReSt', 'Europe/BUCHAREST']
    for (const tz of spellings) expect(zoneOf(tz)).toBe('Europe/Bucharest')
    for (const tz of spellings) nextFire(parseCron('@daily'), tz, Date.parse('2026-01-01T00:00:00.000Z'))
    for (const tz of ['US/Eastern', 'us/eastern', 'America/New_York', 'america/new_york']) {
      expect(zoneOf(tz)).toBe('America/New_York')
      nextFire(parseCron('@daily'), tz, Date.parse('2026-01-01T00:00:00.000Z'))
    }
    expect(zonesCached() - before).toBeLessThanOrEqual(2)
    for (const tz of Intl.supportedValuesOf('timeZone')) nextFire(parseCron('@daily'), tz, Date.parse('2026-01-01T00:00:00.000Z'))
    expect(zonesCached()).toBeLessThanOrEqual(ZONE_CACHE_MAX)
  })

  it('refuses an over-long zone or expression before reading it', () => {
    expect(refused(() => zoneOf('A'.repeat(TZ_MAX + 1)))).toMatchObject({ reason: 'invalid_schedule', message: `A time zone is at most ${TZ_MAX} characters.` })
    expect(refused(() => parseCron(`${'1,'.repeat(CRON_MAX)}1 * * * *`))).toMatchObject({ reason: 'invalid_schedule', message: `A cron expression is at most ${CRON_MAX} characters.` })
  })

  it('takes an IANA zone and refuses one that is not', () => {
    expect(zoneOf('Europe/Bucharest')).toBe('Europe/Bucharest')
    expect(refused(() => zoneOf('Mars/Olympus_Mons'))).toMatchObject({ reason: 'invalid_schedule', message: expect.stringContaining('Mars/Olympus_Mons') })
  })
})
