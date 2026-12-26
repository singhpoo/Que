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
let guard
function prepare(s) {
  const e = live.get(s.ref)
  if (!visible(e)) return 'stale_ref'
  const hit = target(s.ref, 'click')
  if (hit.error) return hit.error
  if (
    s.kind === 'choose' &&
    (!e.matches('input') || e.readOnly || e.type === 'password')
  )
    return 'not_editable'
  if (s.kind === 'date' && !e.matches('input[type=date],input.hasDatepicker'))
    return 'unsupported_date'
  if (s.kind === 'date') {
    const parsed = new Date(s.text + 'T00:00:00Z')
    if (
      !/^\d{4}-\d\d-\d\d$/.test(s.text) ||
      isNaN(+parsed) ||
      parsed.toISOString().slice(0, 10) !== s.text
    )
      return 'invalid_date'
  }
  guard = new Set(candidates())
  return e.matches('.hasDatepicker') ? 'calendar' : 'ready'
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
  if (!visible(el) || el.matches(':disabled,[aria-disabled=true]')) return false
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
async function semantic(s) {
  const e = live.get(s.ref)
  if (!visible(e)) return 'stale_ref'
  const value = s.text
  if (s.kind === 'choose') return choose(e, value)
  if (s.kind === 'date' && e.matches('.hasDatepicker'))
    return calendar(e, value)
  if (!safePoint(e)) return 'occluded'
  let prop = 'value',
    wanted = value
  if (s.kind === 'select' && e.matches('select:not([multiple])')) {
    const options = [...e.options].filter(
      (o) => !o.matches(':disabled') && !o.hidden && exact(o.label, value),
    )
    if (options.length !== 1) return options.length ? 'ambiguous' : 'no_match'
    prop = 'selectedIndex'
    wanted = options[0].index
  } else if (s.kind === 'set' && e.matches('input[type=range]')) {
    if (!value.trim() || !Number.isFinite(+value)) return 'invalid_number'
    wanted = String(+value)
  } else if (s.kind !== 'date' || e.type !== 'date' || e.readOnly)
    return 'unsupported_control'
  const test = e.cloneNode(true)
  test[prop] = wanted
  if (test[prop] !== wanted || !test.validity.valid) return 'value_out_of_range'
  e[prop] = wanted
  e.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  if (!visible(e) || changedElsewhere(e)) return 'new_ui'
  e.dispatchEvent(new Event('change', { bubbles: true }))
  return e[prop] === wanted ? null : 'value_unconfirmed'
}
