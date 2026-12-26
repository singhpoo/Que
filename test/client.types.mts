import { QueError, withQue, type ExpectedUI, type Control, type Que } from 'que'
import { QueView } from 'que/view'

export async function recap(q: Que) {
  const view = new QueView()
  const reply = await q.run(0, 'full')
  if (view.apply(reply)) {
    // @ts-expect-error The last observed browser state is read-only.
    view.rows[0].name = 'New'
    return view.recap()
  }
}

export async function review(q: Que) {
  const controls = await q.find(0, { role: 'switch', iname: 'Voices', details: true, wait: 500 })
  const match: Control | undefined = controls.query?.hits[0]
  const expected: ExpectedUI[] = [
    { role: 'panel', name: 'Review' },
    { role: 'button', name: 'Accept', enabled: true },
  ]
  if (match?.enabled) await q.click(0, match.id, { allowRemounts: true, expect: expected })
  const light = await q.find(0, { name: 'Save' })
  // @ts-expect-error A compact hit has no state.
  void light.query?.hits[0].enabled
  // @ts-expect-error Only numeric references can opt in to this guard.
  await q.click(0, 'Save', { allowRemounts: true })
  // @ts-expect-error Key commands are limited to a fixed set.
  await q.key(0, 'Escape', 'hover')
  try {
    const completed = await q.done(0, 'get Save')
    const state: 'DONE' = completed.status
    return [state, completed.metrics?.elapsedUs] as const
  } catch (e) {
    if (e instanceof QueError) return e.reply?.at?.command
    throw e
  }
}

export const run = () => withQue({ offline: true, workers: 2, metrics: 'tokens' }, review)
