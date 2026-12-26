// Host-side copy of the last complete observation, for one worker.
// Never reads the browser, guesses replacement IDs, or dispatches input.
const layers = new Set(['dialog', 'alertdialog', 'menu', 'panel', 'listbox'])
const empty = Object.freeze([])
function copyRow(row) {
  const copy = { ...row }
  if (row.choices)
    copy.choices = Object.freeze(row.choices.map(choice => Object.freeze({ ...choice })))
  return Object.freeze(copy)
}

export class QueView {
  #worker
  #last = 0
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
    if (
      !reply.changes ||
      reply.status === 'ERROR' ||
      reply.dispatched === null ||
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
    return this.ready
  }

  // Use only observed labels. Table cells disambiguate repeated controls.
  // Preserve the actual observation separately, including any delivery flags.
  recap(limit = 12) {
    return this.#describe(limit)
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
