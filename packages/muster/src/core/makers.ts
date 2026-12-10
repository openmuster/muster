// The maker the board's owner confirms for an actor. An actor may say what client it is (presence.ts notes the claim);
// only the owner says what it really is. muster records both and acts on neither: no permission, claim, route or limit
// reads them. A client such as a UI decides what each looks like.
import { Failure, misuse } from '../failure.ts'
import { actorId, MAKER, type Caller } from '../model.ts'
import { appendAs, byOf, type Context } from './context.ts'

/**
 * Whether `caller` is the board's owner: a caller held to no channels, writing as the principal itself, and not a
 * run's token. The same caller that may change anyone's message. An agent's profile never is.
 */
const ownsBoard = (caller: Caller): boolean => caller.can === undefined && caller.profile === null && caller.run === undefined

/**
 * Confirms the maker of the actor `actor` (its whole ID, as `actors()` gives it), or clears it with null, back to
 * what the actor claims. Only the board's owner may. The confirmation is an event, `actor.maker`, so it is in the
 * log and survives every later claim the actor makes. Refuses an actor that has never written here.
 */
export function confirmMaker(ctx: Context, caller: Caller, request: { actor: string; maker: string | null }): { actor: string; maker: string | null } {
  const given = typeof request?.actor === 'string' ? request.actor : ''
  if (given.length === 0) throw misuse('invalid_actor', 'Name the actor by its whole ID, as mu actors prints it.')
  const maker = request.maker
  if (maker !== null && (typeof maker !== 'string' || !MAKER.test(maker))) {
    throw misuse('invalid_maker', `${JSON.stringify(maker)} isn't a maker's name.`, 'A maker is lowercase letters, numbers, ".", "_" and "-", up to 32 of them, such as claude or codex; none clears it.')
  }
  if (!ownsBoard(caller)) throw new Failure('forbidden', "Only the board's owner confirms an actor's maker.", { hint: 'Ask whoever runs the board.' })
  const plus = given.indexOf('+')
  const principal = plus === -1 ? given : given.slice(0, plus)
  const profile = plus === -1 ? '' : given.slice(plus + 1)
  return ctx.db.write(() => {
    const known = ctx.db.raw.prepare("select 1 from actors where principal = ? and profile = ? and principal != 'board'").get(principal, profile)
    if (!known) throw new Failure('not_found', `No actor ${given} has written on this board.`, { hint: 'mu actors lists them, by their whole IDs.' })
    appendAs(ctx, caller, { type: 'actor.maker', by: byOf(caller), data: { principal, profile: profile || null, maker } }, ctx.now().toISOString())
    return { actor: actorId({ principal, profile: profile || null }), maker }
  })
}
