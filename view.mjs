// Host-side copy of the last complete observation, for one worker.
// Never reads the browser, guesses replacement IDs, or dispatches input.
const layers = new Set(['dialog', 'alertdialog', 'menu', 'panel', 'listbox'])
const empty = Object.freeze([])
// Match the reader's native picker preview. Keep flags on exceptional
// choices, spell ordinary labels only once, and never include DOM values.
function menu(id, options, next, open) {
  const choices = []
  let picked
  for (const o of options) {
    if (o.selected) picked = choices.length
    const { label, group, disabled, clipped } = o
    choices.push(group || disabled || clipped ? {label, group, disabled, clipped} : label)
  }
  return { id, choices, picked, next: next ?? undefined, open }
}

function targetState(row) {
  if (!row || row.masked) return
  const { checked, pressed, selected, disabled } = row
  return { name: row.name.slice(0, 96), checked, pressed, selected, disabled }
}

function copyRow(row) {
  const copy = { ...row }
  if (row.choices)
    copy.choices = Object.freeze(row.choices.map(choice => Object.freeze({ ...choice })))
  return Object.freeze(copy)
}

export class QueView {
  #worker
  #last = 0
  #context
  #tab
  #saved = new Map()
  #document
  #revision
  #order = []
  #index = new Map()
  #closed = false
  #changedCells = new Set()
  #dialog = false

  get ready() {
    return this.#revision !== undefined
  }
  get closedLayer() {
    return this.#closed
  }
  get rows() {
    return this.ready ? Object.freeze(this.#order.map((id) => this.#index.get(id))) : empty
  }

  #clear() {
    this.#revision = this.#document = undefined
    this.#index.clear()
    this.#order = []
    this.#closed = false
    this.#changedCells.clear()
    this.#dialog = false
    return false
  }

  // The driver sends only the outstanding delta when returning to a tab
  // or frame. Reuse exactly its own baseline, never a sibling with a
  // coincidentally equal revision. Move the arrays without copying rows.
  #select({ context, tab }, closedTab) {
    if (closedTab !== undefined) {
      for (const [id, saved] of this.#saved)
        if (saved.tab === closedTab) this.#saved.delete(id)
    }
    if (context === this.#context && tab === this.#tab) return
    const saved = this.#saved.get(context)
    this.#saved.delete(context)
    if (this.ready && this.#context !== undefined && this.#tab !== closedTab) {
      this.#saved.set(this.#context, {
        tab: this.#tab, document: this.#document, revision: this.#revision,
        order: this.#order, index: this.#index,
      })
      let size = 0
      for (const entry of this.#saved.values()) size += entry.index.size
      for (const [id, entry] of this.#saved) {
        if (this.#saved.size <= 8 && size <= 8192) break
        size -= entry.index.size
        this.#saved.delete(id)
      }
    }
    this.#context = context
    this.#tab = tab
    const prior = saved?.tab === tab ? saved : undefined
    this.#document = prior?.document
    this.#revision = prior?.revision
    this.#order = prior?.order ?? []
    this.#index = prior?.index ?? new Map()
  }

  // Supply every reply in order. Never join partial observations or silently
  // splice a parent preview into a child frame.
  apply(reply) {
    this.#worker ??= reply.worker
    if (reply.worker !== this.#worker)
      throw new RangeError('Use a separate QueView for each worker')
    if (reply.id <= this.#last) throw new RangeError('Supply Que replies in order')
    this.#last = reply.id
    this.#closed = false
    this.#dialog = false
    this.#changedCells.clear()
    if (!reply.changes || reply.status === 'ERROR' || reply.dispatched === null) {
      this.#saved.clear()
      this.#context = this.#tab = undefined
      return this.#clear()
    }
    if (reply.view) this.#select(reply.view, reply.closedTab)
    else if (this.#context !== undefined || /^(TAB|FRAME) /u.test(reply.text ?? '')) this.#clear()
    if (
      (reply.reason === 'navigation' && !reply.changes.some((c) => c.scope === 'selected' && c.nodes)) ||
      ['popup', 'observation_unavailable', 'post_click_unavailable'].includes(
        reply.reason,
      )
    )
      return this.#clear()

    for (const c of reply.changes) {
      if (c.scope !== 'selected') continue
      if (c.refresh || c.brief || c.outline || c.viewport) {
        this.#clear()
        continue
      }
      if (c.nodes) {
        this.#clear()
        if (c.document === undefined || c.revision === undefined) continue
        this.#document = c.document
        this.#revision = c.revision
        this.#order = c.nodes.map((n) => n.id)
        for (const n of c.nodes) this.#index.set(n.id, copyRow(n))
        continue
      }
      // A "row" lookup can echo already indexed rows without a new revision.
      if (c.from === undefined && c.revision === undefined && c.upsert && !c.remove && !c.splice)
        continue
      if (
        !this.ready ||
        c.document !== this.#document ||
        c.from !== this.#revision ||
        c.revision === undefined ||
        c.revision < c.from
      ) {
        this.#clear()
        continue
      }
      if (c.remove) {
        for (const id of c.remove) {
          if (layers.has(this.#index.get(id)?.role)) this.#closed = true
          this.#index.delete(id)
        }
        this.#order = this.#order.filter((id) => this.#index.has(id))
      }
      for (const n of c.upsert ?? []) {
        if (n.role === 'dialog' || n.role === 'alertdialog') this.#dialog = true
        if (n.role === 'cell' && this.#index.has(n.id)) this.#changedCells.add(n.id)
        if (!c.splice && !this.#index.has(n.id)) this.#order.push(n.id)
        this.#index.set(n.id, copyRow(n))
      }
      if (c.splice) {
        const [offset, count, ids] = c.splice
        this.#order.splice(offset, count, ...ids)
        if (
          this.#order.length !== this.#index.size ||
          new Set(this.#order).size !== this.#order.length ||
          this.#order.some((id) => !this.#index.has(id))
        )
          return this.#clear()
      }
      this.#revision = c.revision
    }
    if (reply.view && (reply.view.document !== this.#document || reply.view.revision !== this.#revision))
      return this.#clear()
    return this.ready
  }

  // Use only observed labels. Table cells disambiguate repeated controls.
  // Preserve the actual observation separately, including any delivery flags.
  recap(limit = 12) {
    return this.#describe(limit)
  }

  // Optional, same-reply context for an agent whose normal projection
  // omits picker labels and delivery details. Never dispatch or suggest an
  // action. Keep delivery counters and the normal observation separately.
  feedback(reply) {
    if (reply.worker !== this.#worker || reply.id !== this.#last)
      throw new RangeError('Apply this reply before reading feedback')
    if (reply.status === 'ERROR' || reply.dispatched === null) return ''
    if (reply.feedback) return JSON.stringify(reply.feedback)
    const facts = {}
    if (reply.startupBlank) facts.startupBlank = true
    if (reply.unconfirmedRef !== undefined) facts.unconfirmedRef = reply.unconfirmedRef
    if (reply.reason === 'value_out_of_range' && reply.dispatched === false && reply.limits)
      facts.limits = reply.limits
    if (reply.reason === 'occluded' && reply.dispatched === false) {
      const { step, command } = reply.at ?? {}
      const target = reply.blocker?.target ?? reply.at?.target
      const row = this.#index.get(target)
      facts.blocked = {
        step, command, target, dispatched: false, observed: targetState(row),
        blocker: reply.blocker,
      }
    }
    if (this.ready) {
      const menus = new Map()
      for (const change of reply.changes ?? []) {
        if (change.scope !== 'selected') continue
        for (const { id } of change.nodes ?? change.upsert ?? empty) {
          const n = this.#index.get(id)
          if (n?.choices && !n.masked)
            menus.set(id, menu(id, n.choices, n.nextChoice, n.menuOpen))
        }
      }
      // A failed select can supply a fresh preview even for a closed
      // menu without choices enabled. Ignore earlier, unrelated queries.
      const q = reply.query
      if (reply.at?.command === 'select' && reply.dispatched === false &&
          ['no_match', 'ambiguous'].includes(reply.reason) && q?.options &&
          reply.executed === reply.at.step && this.#index.has(q.id)) {
        const n = this.#index.get(q.id)
        if (!n.masked && (reply.at.target === q.id || reply.at.target === n.name))
          menus.set(q.id, menu(q.id, q.options, q.next, n.menuOpen))
      }
      if (menus.size) facts.menus = [...menus.values()]
    }
    return Object.keys(facts).length ? JSON.stringify(facts) : ''
  }

  // Show only the affected table when a dialog accompanies a revision.
  // This is context for review, never permission to click through a dialog.
  alternatives(limit = 12) {
    if (!this.ready || !this.#dialog || !this.#changedCells.size) return ''
    const tables = new Set()
    for (const cell of this.#changedCells) {
      const table = this.#table(this.#index.get(cell))
      if (table === undefined) return ''
      tables.add(table)
    }
    if (tables.size !== 1) return ''
    return this.#describe(limit, tables.values().next().value)
  }

  #table(n) {
    for (let i = 0; n && i < this.#index.size; i++) {
      if (n.role === 'table' || n.role === 'grid') return n.id
      n = this.#index.get(n.parent)
    }
  }

  #describe(limit, table) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('Expected 1–100 actions')
    if (!this.ready) return ''
    const rows = this.rows
    const group = new Map(),
      cells = new Map()
    for (const n of rows) {
      if (n.role === 'row') cells.set(n.id, [])
      const owner = n.role === 'row' ? n.id : group.get(n.parent)
      if (owner !== undefined) {
        group.set(n.id, owner)
        if (n.role === 'cell' && n.name && !n.action && !n.masked) cells.get(owner).push(n.name)
      }
    }
    const actions = rows.filter((n) => n.action && !n.masked &&
      (table === undefined || (group.has(n.id) && this.#table(n) === table)))
    const lines = []
    for (const n of actions.slice(0, limit)) {
      const state = ['disabled', 'checked', 'selected', 'pressed', 'expanded']
        .filter((k) => n[k] !== undefined)
        .map((k) => k + '=' + JSON.stringify(n[k]))
      const context = cells.get(group.get(n.id))
      const line = [
        n.id,
        n.role,
        JSON.stringify(n.name),
        ...state,
        ...(context?.length ? [JSON.stringify(context)] : []),
      ].join(' ')
      if (line.length > 240 || lines.join('\n').length + line.length > 1200) break
      lines.push(line)
    }
    if (lines.length < actions.length)
      lines.push('… ' + (actions.length - lines.length) + ' more actions')
    return lines.join('\n')
  }
}
