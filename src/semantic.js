// Included inside the isolated reader closure. Only rendered controls are used.
// Composite controls may change their own menu, never an unrelated panel.
const visible = (e) =>
  !!e?.isConnected &&
  e.getClientRects().length > 0 &&
  e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
  !e.closest('[inert],[aria-hidden=true]')
const buttons =
  'button,a[href],select,input,textarea,aside,dialog,[role=dialog],[role=menu],[role=button],[role=listbox],[role=alert],[contenteditable=true],[onclick]'
const candidates = () =>
  Array.from(document.querySelectorAll(buttons)).filter(visible)
const exact = (a, b) =>
  tidy(a).toLocaleLowerCase() === tidy(b).toLocaleLowerCase()
// A collapsed native option has no page rectangle. Check its own visibility
// and that of its group, using the same rules for discovery and selection.
function offered(option, select) {
  for (let n = option; n && n !== select; n = n.parentElement) {
    if (n.hidden || n.getAttribute('aria-hidden') === 'true') return false
    const style = getComputedStyle(n)
    if (style.display === 'none' || style.visibility !== 'visible' || style.opacity === '0') return false
  }
  return true
}
const optionLabel = (option) => option.label.replace(/\s+/g, ' ').trim()
function nativeMenu(e) {
  return e?.localName === 'select' && !e.multiple && e.size <= 1
}
// The browser owns this popup. Neither focus nor a click proves it opened.
const supportsOpen = CSS.supports('selector(select:open)')
function menuOpen(e) {
  return supportsOpen && nativeMenu(e) && e.matches(':open')
}
// Chromium can issue a second trusted pointerup after a native picker click.
// If it lands between the next press and release it cancels that page click.
// Wait only for this picker, with a bound for engines without the extra event.
let pickerRelease
function afterPickerClick(event) {
  const e = event.target
  if (!event.isTrusted || !menuOpen(e)) return
  const ready = new Promise(resolve => {
    const timer = setTimeout(finish, 32)
    function finish(up) {
      if (up && !up.isTrusted) return
      clearTimeout(timer)
      e.removeEventListener('pointerup', finish, true)
      if (pickerRelease === ready) pickerRelease = null
      resolve()
    }
    e.addEventListener('pointerup', finish, true)
  })
  pickerRelease = ready
}
function displaySelection(e, row) {
  const option = e.options[e.selectedIndex]
  const label = option && offered(option, e) ? optionLabel(option) : ''
  row.value = label.slice(0, 240).toWellFormed()
  if (label.length > 240) row.valueClipped = true
}
function selectOptions(s) {
  const e = live.get(s.ref)
  if (!previous.has(s.ref) || !visible(e)) return { error: 'stale_ref' }
  if (!e.matches('select:not([multiple])')) return { error: 'unsupported_control' }
  return optionPage(e, s, s.preview === true)
}
function optionPage(e, s, preview) {
  const list = e.options, filter = s.contains.toLocaleLowerCase()
  const result = { id: s.ref, options: [], next: null }
  const locked = disabled(e)
  let remaining = 240
  for (let i = s.from; i < list.length; i++) {
    // Bound the walk too. A large dropdown may start with hidden items.
    if (preview && i >= 64) {
      result.next = i
      break
    }
    const option = list[i]
    const label = optionLabel(option)
    if (filter && !label.toLocaleLowerCase().includes(filter)) continue
    if (!offered(option, e)) continue
    if (result.options.length === (preview ? 8 : 20)) {
      result.next = i
      break
    }
    const row = { label: label.slice(0, 240).toWellFormed() }
    if (label.length > 240) row.clipped = true
    const parent = option.parentElement
    if (parent.localName === 'optgroup' && parent.label)
      row.group = tidy(parent.label).slice(0, 120).toWellFormed()
    if (preview) {
      remaining -= row.label.length + (row.group?.length ?? 0)
      if (remaining < 0) {
        result.next = i
        break
      }
    }
    if (option.selected) row.selected = true
    if (locked || disabled(option)) row.disabled = true
    result.options.push(row)
  }
  return result
}
function attachChoices(row, e) {
  const page = optionPage(e, {ref:row.id, from:0, contains:''}, true)
  row.choices = page.options
  if (page.next !== null) row.nextChoice = page.next
}
// Decorate the flat index without mutating cached subtrees. An unchanged
// row keeps its identity, even when other controls are re-read. If a menu
// moves out of the first six, diffing the plain row removes its preview.
const previews = new WeakMap()
function previewChoices(rows) {
  let remaining = 6
  for (let i = 0; i < rows.length && remaining; i++) {
    const n = rows[i]
    if (n.role !== 'combobox' || n.disabled || n.masked || !n.action) continue
    if (choiceNames.length && !choiceNames.includes(n.name)) continue
    const e = live.get(n.id)
    if (!nativeMenu(e) || !visible(e)) continue
    remaining--
    if (n.menuOpen) continue
    let row = previews.get(n)
    if (!row) {
      row = { ...n }
      attachChoices(row, e)
      previews.set(n, row)
    }
    rows[i] = row
  }
}
let guard
function prepare(s) {
  const e = live.get(s.ref)
  if (!visible(e)) return 'stale_ref'
  const hit = target(s.ref, 'click', true)
  if (hit.error) return hit.error
  if (
    s.kind === 'choose' &&
    (!e.matches('input') || e.readOnly || e.type === 'password')
  )
    return 'not_editable'
  if (s.kind === 'date' && !e.matches('input[type=date],input.hasDatepicker'))
    return 'unsupported_date'
  if (s.kind === 'fill' &&
      (!temporal(e) || previous.get(s.ref)?.inputType !== e.type || e.readOnly))
    return 'not_editable'
  if (s.kind === 'date' || (s.kind === 'fill' && e.type === 'date' && s.text !== '')) {
    const parsed = new Date(s.text + 'T00:00:00Z')
    if (
      !/^\d{4}-\d\d-\d\d$/.test(s.text) ||
      isNaN(+parsed) ||
      parsed.toISOString().slice(0, 10) !== s.text
    )
      return 'invalid_date'
  }
  guard = new Set(candidates())
  return s.kind === 'date' && e.matches('.hasDatepicker') ? 'calendar' : 'ready'
}
// A ticker outside the target can mark the document dirty between the
// host's observation and the first validation. No input has been sent.
async function recheckEdit(s, floor) {
  const e = live.get(s.ref)
  // Only a scroll by itself may take this path. A simultaneous mutation
  // must be reviewed even if rescanning would produce the same labels.
  if (refresh || (documentScroll && dirty.size) || windowed || pickerRelease || !e || dirty.has(e) ||
      e.matches('.hasDatepicker') ||
      !(temporal(e) || e.matches('select:not([multiple]),input[type=range]'))) {
    return {mode:'state_changed'}
  }
  const patch = await take(false, 0, null, floor)
  if (patch || live.get(s.ref) !== e) return {mode:'state_changed', patch}
  // No floor on the second validation. Any further mutation must stop.
  return edit(s)
}
// Run validation and one native edit together. Never schedule a second
// control here. A calendar or autocomplete needs trusted browser input
// from the driver before its menu can be examined.
async function edit(s, floor) {
  const mode = prepare(s)
  if (mode !== 'ready' || s.kind === 'choose') {
    if (mode === 'state_changed' && floor != null && s.kind !== 'choose')
      return recheckEdit(s, floor)
    return {mode}
  }
  const issue = await semantic(s)
  if (issue === 'value_out_of_range') {
    const e = live.get(s.ref)
    const limits = fieldLimits(e)
    if (limits) return {mode, issue, limits:{target:s.ref, inputType:e.type, ...limits}}
  }
  return {mode, issue}
}
async function until(find, ms = 1200) {
  const deadline = performance.now() + ms
  do {
    const v = find()
    if (v) return v
    await new Promise((resolve) => setTimeout(resolve, 12))
  } while (performance.now() < deadline)
}
function changedElsewhere(scope) {
  return candidates().some((el) => !guard.has(el) && !scope.contains(el))
}
function safePoint(el) {
  if (!visible(el) || disabled(el)) return false
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  const b = el.getBoundingClientRect()
  return el.contains(
    el
      .getRootNode()
      .elementFromPoint(b.left + b.width / 2, b.top + b.height / 2),
  )
}
async function choose(e, query) {
  const options = await until(() => {
    const list = document.getElementById(
      e.getAttribute('aria-controls') || e.getAttribute('aria-owns'),
    )
    const menus = list
      ? [list]
      : e.matches('.ui-autocomplete-input')
        ? Array.from(document.querySelectorAll('.ui-autocomplete')).filter(
            visible,
          )
        : []
    if (menus.length !== 1 || !visible(menus[0])) return
    const items = Array.from(
      menus[0].querySelectorAll('[role=option],li'),
    ).filter(visible)
    if (items.length) return { menu: menus[0], items }
  })
  if (!options) return 'no_options'
  const { menu, items } = options
  if (!visible(e) || document.activeElement !== e || changedElsewhere(menu))
    return 'new_ui'
  const label = (el) => tidy(el.innerText)
  let matches = items.filter((el) => exact(label(el), query))
  if (!matches.length)
    matches = items.filter((el) =>
      label(el).toLowerCase().startsWith(query.toLowerCase()),
    )
  if (matches.length !== 1 || !query.trim())
    return matches.length ? 'ambiguous' : 'no_match'
  const item = matches[0],
    value = label(item)
  const target = item.querySelector('.ui-menu-item-wrapper') || item
  if (!safePoint(target) || changedElsewhere(menu)) return 'occluded'
  target.click()
  return (await until(
    () => visible(e) && exact(e.value, value) && !visible(menu),
    500,
  ))
    ? null
    : 'selection_unconfirmed'
}
async function calendar(e, iso) {
  const [y, m, d] = iso.split('-').map(Number)
  const picker = await until(() =>
    Array.from(document.querySelectorAll('.ui-datepicker')).find(visible),
  )
  if (!picker) return 'no_calendar'
  for (let i = 0; i <= 24; i++) {
    if (!visible(e) || changedElsewhere(picker)) return 'new_ui'
    const cells = [
      ...picker.querySelectorAll('td[data-year][data-month]'),
    ].filter(visible)
    const cell = cells.find(
      (el) =>
        +el.dataset.year === y &&
        +el.dataset.month === m - 1 &&
        +tidy(el.innerText) === d,
    )
    if (cell) {
      const link = cell.querySelector('a,button')
      if (!safePoint(link) || changedElsewhere(picker)) return 'occluded'
      link.click()
      const expected =
        iso.slice(5, 7) + '/' + iso.slice(8) + '/' + iso.slice(0, 4)
      return (await until(
        () =>
          visible(e) &&
          (e.value === iso || e.value === expected) &&
          !visible(picker),
        650,
      ))
        ? null
        : 'date_unconfirmed'
    }
    if (!cells.length || i === 24) return 'date_unavailable'
    const diff =
      (y - Number(cells[0].dataset.year)) * 12 +
      m -
      1 -
      Number(cells[0].dataset.month)
    if (!diff) return 'date_unavailable'
    const nav = picker.querySelector(
      diff < 0 ? '.ui-datepicker-prev' : '.ui-datepicker-next',
    )
    if (
      !safePoint(nav) ||
      nav.matches('.ui-state-disabled') ||
      changedElsewhere(picker)
    )
      return 'date_unavailable'
    nav.click()
    if (!(await until(() => !cells[0].isConnected, 250)))
      return 'month_unconfirmed'
  }
}
// Keep the option and its private value in this renderer. A list may be
// rebuilt at exactly the same selectedIndex by an input or change handler.
const edits = new WeakMap()
function unconfirmed(refs) {
  return refs?.find(ref => {
    const e = live.get(ref)
    return !e?.isConnected || !edits.get(e)?.()
  })
}
async function semantic(s) {
  const e = live.get(s.ref)
  if (!visible(e)) return 'stale_ref'
  const value = s.text
  if (s.kind === 'choose') return choose(e, value)
  if (s.kind === 'date' && e.matches('.hasDatepicker'))
    return calendar(e, value)
  if (!safePoint(e)) return 'occluded'
  const type = e.type
  let prop = 'value', wanted = value, sameOption
  if (s.kind === 'select' && e.matches('select:not([multiple])')) {
    const label = value.replace(/\s+/g, ' ').trim().toLocaleLowerCase()
    const options = [...e.options].filter(
      (o) => optionLabel(o).toLocaleLowerCase() === label && offered(o, e) && !disabled(o),
    )
    if (options.length !== 1) return options.length ? 'ambiguous' : 'no_match'
    prop = 'selectedIndex'
    const [choice] = options
    const group = choice.parentElement
    const groupName = group.label
    const original = choice.value
    wanted = choice.index
    sameOption = () => e.options[wanted] === choice && choice.selected &&
      choice.value === original && optionLabel(choice).toLocaleLowerCase() === label &&
      choice.parentElement === group && group.label === groupName &&
      !disabled(choice) && offered(choice, e)
  } else if (s.kind === 'set' && e.matches('input[type=range]')) {
    if (!value.trim() || !Number.isFinite(+value)) return 'invalid_number'
    wanted = String(+value)
  } else if (s.kind === 'fill') {
    if (!temporal(e) || previous.get(s.ref)?.inputType !== e.type || e.readOnly || disabled(e))
      return 'unsupported_control'
  } else if (s.kind !== 'date' || e.type !== 'date' || e.readOnly)
    return 'unsupported_control'
  const test = e.cloneNode(true)
  test[prop] = wanted
  if (test[prop] !== wanted || !test.validity.valid) return 'value_out_of_range'
  const matches = () => e.type === type && e[prop] === wanted &&
    (!sameOption || sameOption())
  const confirmed = () => visible(e) && !disabled(e) && matches() && e.validity.valid
  e[prop] = wanted
  e.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  if (!visible(e) || changedElsewhere(e)) return 'new_ui'
  if (!matches()) return 'value_unconfirmed'
  e.dispatchEvent(new Event('change', { bubbles: true }))
  if (!confirmed()) return 'value_unconfirmed'
  edits.set(e, confirmed)
  return null
}
