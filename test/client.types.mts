import { QueError, withQue, type ExpectedUI, type Control, type Que } from 'que'
import { QueView } from 'que/view'

export async function compare(q: Que) {
  const saved = await q.remember(0, 'flight', 3, 7)
  const count: number | undefined = saved.query?.count
  const source: number | undefined = saved.view?.context
  const index = await q.notes(0)
  const names: string[] | undefined = index.query?.keys
  const bytes: number | undefined = index.query?.bytes
  void [names, bytes]
  // @ts-expect-error The note index omits saved items.
  void index.query?.notes
  const recalled = await q.recall(0, 'flight')
  const item = recalled.query?.notes[0].items[0]
  if (item) {
    const text: string = item.text
    // @ts-expect-error A historical observation has no current click target.
    await q.click(0, item.id)
    void text
  }
  // @ts-expect-error Remember only explicitly observed numeric references.
  await q.remember(0, 'flight', 'Fare')
  // @ts-expect-error Use forgetAll for deliberate clearing.
  await q.forget(0)
  const removed: number | undefined = (await q.forget(0, 'flight')).query?.forgotten
  return { count, source, removed }
}

export async function recap(q: Que) {
  const view = new QueView()
  const reply = await q.run(0, 'full')
  if (view.apply(reply)) {
    const feedback: string = view.feedback(reply)
    const sent: false | undefined = reply.feedback?.blocked?.dispatched
    const choice = reply.feedback?.menus?.[0].choices[0]
    const label: string | undefined = typeof choice === 'string' ? choice : choice?.label
    void sent
    void label
    void feedback
    // @ts-expect-error The last observed browser state is read-only.
    view.rows[0].name = 'New'
    const first = view.rows[0].choices?.[0]
    if (first) {
      const name: string = first.label
      // @ts-expect-error Nested choice records in the view are read-only.
      first.label = name
    }
    const offset: number | undefined = view.rows[0].nextChoice
    const opened: true | undefined = view.rows[0].menuOpen
    return view.recap()
  }
}

export async function review(q: Que) {
  const width: number | undefined = (await q.viewport(0)).query?.width
  const blocked = (await q.click(0, 'Review')).blocker
  if (blocked?.modal) {
    const choice: number | undefined = blocked.controls.at(0)?.id
    void choice
    // @ts-expect-error Blocking layers expose only observed labels and roles.
    void blocked.value
  }
  if (width && width < 1024) {
    const change = await q.resize(0, 1024, 720)
    const offset: number | undefined = change.query?.scrollY
    void offset
  }
  // @ts-expect-error Dimensions are integer CSS pixel counts.
  await q.resize(0, '100%', 720)
  const ready = await q.open(0, 'about:blank', {
    waitUntil: 'dom',
    ready: { role: 'button', name: 'Check', timeoutMs: 200 },
  })
  const enabled: boolean | undefined = ready.query?.hits[0]?.enabled
  if (enabled) {
    const update = await q.click(0, 'Check', {
      fresh: { role: 'status', name: 'Saved 73', within: 1, timeoutMs: 500 },
    })
    const proof = await q.verifyReceipt(update, 'Saved 73')
    const sent: number = update.sentInputs
    const startup: true | undefined = update.startupBlank
    void [proof.verified, sent, startup]
  }
  // @ts-expect-error DOM readiness alone cannot verify an application target.
  await q.open(0, 'about:blank', { waitUntil: 'dom' })
  const controls = await q.find(0, { role: 'switch', iname: 'Voices', enabled: true, details: true, wait: 500 })
  // @ts-expect-error enabled is a boolean
  await q.find(0, { enabled: 'true' })
  const match: Control | undefined = controls.query?.hits[0]
  const nearby: string | undefined = match?.nearbyLabel
  const earliest: string | undefined = match?.limits?.min
  const refusedTarget: number | undefined = controls.limits?.target
  void [nearby, earliest, refusedTarget]
  const expected: ExpectedUI[] = [
    { role: 'panel', name: 'Review' },
    { role: 'button', name: 'Accept', enabled: true },
  ]
  if (match?.enabled) await q.click(0, match.id, { allowRemounts: true, expect: expected })
  const light = await q.find(0, { name: 'Save' })
  const menu = await q.options(0, 'Service', { contains: 'Plan' })
  const failed: number | undefined = menu.unconfirmedRef
  void failed
  if (menu.status === 'DONE' && menu.query) {
    const { id, next, options } = menu.query
    if (next !== null) await q.options(0, id, { contains: 'Plan', from: next })
    const option = options.find((o) => !o.disabled && !o.clipped && o.label === 'Plan A')
    if (option) {
      const selection = await q.select(0, id, option.label)
      const suggestion: string | undefined = selection.query?.options[0]?.label
      const chosen: string | undefined = match?.selectedLabel
      void [suggestion, chosen]
    }
    // @ts-expect-error Discovery returns labels without internal option values.
    void options[0].value
  }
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

export const run = () => withQue({ offline: true, choices: true, compactTables: true, compactResults: true, workers: 2, metrics: 'tokens' }, review)
