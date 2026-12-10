import type { By } from '../../model.ts'
import { who } from './store.ts'

/**
 * Whether `by` is an agent: an actor with a profile. The page imports no code of muster's, so it reads the rule
 * every client reads (`actorKind` in model.ts) itself; a test holds the two to the same answers.
 */
export const isAgent = (by: By) => Boolean(by.profile)

/**
 * Who wrote a message, as the page says it, and `agent` beside an agent's name. An outlined word in the dim ink,
 * as a label is, never a colour: the `.by .kind` rule in style.ts.
 */
export function Author(props: { by: By }) {
  return (
    <>
      {who(props.by)}
      {isAgent(props.by) && (
        <>
          {' '}
          <code className="kind">agent</code>
        </>
      )}
    </>
  )
}
