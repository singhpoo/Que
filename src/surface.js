// Runs in a private Chromium isolated world. Never evaluate caller-supplied code.
;(() => {
  const refs = new WeakMap()
  // Retain the last observed bounds locally. They never enlarge a snapshot.
  const bounds = new WeakMap()
  const stride = globalThis.refStep || 1
  const choiceNames = globalThis.queChoices
  let next = globalThis.firstRef || 0,
    live = new Map()
  const id = (e) => {
    if (!refs.has(e)) refs.set(e, next += stride)
    return refs.get(e)
  }
  const tidy = (str) =>
    String(str ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1200)
  const roles = {
    button: 'button',
    textarea: 'textbox',
    select: 'combobox',
    a: 'link',
    summary: 'button',
    dialog: 'dialog',
    aside: 'panel',
    nav: 'navigation',
    form: 'form',
    section: 'region',
    article: 'article',
    table: 'table',
    tr: 'row',
    td: 'cell',
    th: 'header',
    iframe: 'frame',
    canvas: 'canvas',
    img: 'img',
    li: 'listitem',
    option: 'option',
    output: 'status',
  }
  const actions = new Set(
    'button textbox checkbox radio combobox link option menuitem slider tab spinbutton switch searchbox treeitem date file control'.split(
      ' ',
    ),
  )
  // Some design systems use a semantic container as a disclosure. Preserve
  // its role and children. Ignore a cursor inherited from a parent link.
  const containers = new Set(['article', 'listitem', 'group', 'region'])
  function startsPointer(e, style) {
    if (style.cursor !== 'pointer' || style.pointerEvents === 'none') return false
    const parent = e.parentElement || e.getRootNode().host
    return parent && getComputedStyle(parent).cursor !== 'pointer'
  }
  function role(e, style) {
    const tag = e.localName
    if (
      e.getAttribute('role') &&
      !['presentation', 'none'].includes(e.getAttribute('role'))
    )
      return e.getAttribute('role').split(' ')[0]
    if (e.matches(':popover-open')) return 'dialog'
    if (tag === 'input')
      return (
        {
          search: e.list ? 'combobox' : 'searchbox',
          submit: 'button',
          button: 'button',
          checkbox: 'checkbox',
          radio: 'radio',
          range: 'slider',
          number: 'spinbutton',
          date: 'date',
          file: 'file',
          reset: 'button',
        }[e.type] || 'textbox'
      )
    if (e.isContentEditable && !e.parentElement?.isContentEditable)
      return 'textbox'
    if (e.matches('h1,h2,h3,h4,h5,h6')) return 'heading'
    if (tag === 'a' && !e.hasAttribute('href'))
      return e.tabIndex >= 0 || style.cursor === 'pointer' ? 'control' : ''
    if (roles[tag]) return roles[tag]
    if (
      e.tabIndex >= 0 ||
      e.getAttribute('draggable') === 'true' ||
      e.hasAttribute('onclick') ||
      startsPointer(e, style)
    )
      return 'control'
    if (
      style.position === 'fixed' &&
      e.querySelector('input,button,[role=button]')
    )
      return 'panel'
    return ''
  }
  // Keep unchanged subtrees as flat segments. Only dirty branches perform
  // layout/name resolution. Full refreshes also cover changes without events.
  let cache = new WeakMap(),
    previous = new Map(),
    ordered = [],
    dirty = new Set(),
    deep = new Set()
  // A viewport index is rebuilt on scroll. Reusing cached rows after a scroll
  // would retain references to controls that have left the viewport.
  let windowed = false
  const tooLarge = Symbol('oversized index')
  let refresh = true,
    documentScroll = false,
    wake,
    lastScan = 0
  const roots = new WeakSet()
  // A sibling can name a control without being in its cached subtree.
  const labelIds = new Set()
  function affectsLabel(m) {
    if (!labelIds.size) return false
    if (m.attributeName === 'id') return true
    for (let p=m.target; p; p=p.parentElement) {
      if (p.id && labelIds.has(p.id)) return true
    }
    const referenced = n => n.nodeType === 1 && (
      labelIds.has(n.id) || Array.from(n.querySelectorAll('[id]')).some(e => labelIds.has(e.id))
    )
    return Array.from(m.addedNodes).some(referenced) || Array.from(m.removedNodes).some(referenced)
  }
  const controls = new Map()
  function mark(e, subtree = false) {
    if (!(e instanceof Element)) e = e?.parentElement || e?.host
    if (!e || e === document.documentElement || e.closest('head,style'))
      refresh = true
    if (subtree) deep.add(e)
    for (; e && !dirty.has(e); e = e.parentElement || e.getRootNode()?.host)
      dirty.add(e)
    wake?.()
  }
  function mutations(records) {
    for (const m of records) {
      mark(m.target, m.type === 'attributes')
      for (const n of m.addedNodes) if (n.nodeType === 1) mark(n, true)
      const label =
        m.target.parentElement?.closest('label') || m.target.closest?.('label')
      if (label?.control) mark(label.control)
      if (!refresh && affectsLabel(m)) refresh = true
    }
  }
  const observer = new MutationObserver(mutations)
  function watch(root) {
    if (roots.has(root)) return
    roots.add(root)
    root.addEventListener('click', afterPickerClick, true)
    observer.observe(root, {
      subtree: true,
      attributes: true,
      childList: true,
      characterData: true,
    })
    for (const event of [
      'focusin',
      'focusout',
      'input',
      'change',
      'scroll',
      'toggle',
      'transitionend',
      'animationend',
      'pointerover',
      'pointerout',
    ])
      root.addEventListener(
        event,
        (e) => {
          // A document scroll can arrive after scrollIntoView has completed.
          // It still needs a full read, but it did not mutate a control.
          if (event === 'scroll' && e.target === document) {
            documentScroll = true
            wake?.()
          } else mark(e.target, /toggle|end|pointer/.test(event))
        },
        true,
      )
  }
  watch(document)
  window.addEventListener('resize', () => mark(document.documentElement))
  function state(e) {
    const parts = [e.value, e.checked, e.indeterminate, e.selectedIndex, e.scrollTop]
    // A native popup can open or close with no mutation, focus or value change.
    if (e.localName === 'select') parts.push(menuOpen(e))
    return parts.join('\x00')
  }
  function poll() {
    mutations(observer.takeRecords())
    for (const [e, s] of controls) if (!e.isConnected || state(e) !== s) mark(e)
  }
  // Use the same effective state for declarations, inspection and input.
  // closest() stops at a shadow root, so check its host as well.
  function disabled(e) {
    if (e.matches(':disabled')) return true
    for (let cur = e; cur; cur = cur.getRootNode().host)
      if (cur.closest('[inert],[aria-disabled=true]')) return true
    return false
  }
  function temporal(e) {
    return e.localName === 'input' && /^(date|time|month|week|datetime-local)$/.test(e.type)
  }
  // Explicit reads and refused edits only. The input parser rejects malformed
  // markup. Never copy arbitrary attribute text into a browser observation.
  function fieldLimits(e) {
    if (e?.localName !== 'input' || !(temporal(e) || e.type === 'range' || e.type === 'number') ||
        !(e.hasAttribute('min') || e.hasAttribute('max') || e.hasAttribute('step'))) return
    const probe = e.ownerDocument.createElement('input')
    const numeric = e.type === 'range' || e.type === 'number'
    const values = {}
    for (const key of ['min', 'max', 'step']) {
      const value = e.getAttribute(key)
      if (!value || value.length > 48) continue
      if (key === 'step' && value.toLowerCase() === 'any') {
        values.step = 'any'
        continue
      }
      probe.type = numeric || key === 'step' ? 'number' : e.type
      probe.value = value
      if (Number.isFinite(probe.valueAsNumber) && (key !== 'step' || probe.valueAsNumber > 0))
        values[key] = probe.value
    }
    if (Object.keys(values).length) return values
  }
  function captionText(e, skip) {
    if (!skip && !e.querySelector('[aria-hidden=true]')) return e.innerText
    // A switch can contain a decorative ON/OFF marker. A wrapping label's
    // innerText can include every option, even those in a hidden group.
    const parts = []
    function collect(node) {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) parts.push(child.data)
        else if (child !== skip && child.nodeType === 1 && !child.matches('[aria-hidden=true],script,style') &&
                 getComputedStyle(child).display !== 'none' &&
                 getComputedStyle(child).visibility !== 'hidden') collect(child)
      }
    }
    collect(e)
    return parts.join(' ')
  }
  function labelText(label, control) {
    if (control?.localName === 'select' && label?.contains(control))
      return captionText(label, control)
    return label?.innerText
  }
  function read(force) {
    // Keep the next strip of content too. Infinite lists commonly append a
    // status or another control just past the edge after a scroll.
    const marginX = windowed ? Math.min(innerWidth / 2, 320) : 0
    const marginY = windowed ? Math.min(innerHeight / 2, 320) : 0
    const rows = [],
      active = document.activeElement
    if (force) {
      cache = new WeakMap()
      labelIds.clear()
      controls.clear()
      live.clear()
    }
    function visit(e, parent, all = false) {
      const existing = cache.get(e)
      if (!all && !dirty.has(e) && existing && existing.parent === parent) {
        rows.push(...existing.rows)
        return
      }
      const start = rows.length,
        outer = parent
      cache.delete(e)
      all ||= deep.has(e)
      if (
        !(e instanceof Element) ||
        e.matches('script,style,template,noscript,head,input[type=hidden]')
      )
        return
      const style = getComputedStyle(e)
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.opacity === '0' ||
        e.getAttribute('aria-hidden') === 'true'
      )
        return
      const rect = e.getBoundingClientRect()
      // A closed disclosure can still yield layout rectangles for its
      // descendants. Only its first direct summary remains on the page.
      const collapsed = e.localName === 'details' && !e.open
      const summary = e.localName === 'summary' && e.parentElement?.localName === 'details' &&
        e.parentElement.querySelector(':scope > summary') === e
      let r = role(e, style)
      if (e.matches('input.hasDatepicker')) r = 'date'
      const direct = collapsed ? '' : [...e.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent)
        .join(' ')
      const leaf = !collapsed &&
        [
          'button',
          'switch',
          'link',
          'option',
          'textbox',
          'searchbox',
          'heading',
          'tab',
          'img',
          'cell',
          'header',
        ].includes(r) &&
        !e.querySelector('input,button,select,textarea,a[href],[role=button]') &&
        (r !== 'switch' || !e.querySelector('[tabindex],[onclick],[contenteditable],[role]:not([role=img],[role=none],[role=presentation])')) &&
        (!['cell','header'].includes(r) ||
          !e.querySelector('[role],[tabindex],[onclick],[contenteditable],iframe,summary'))
      const named = e
        .getAttribute('aria-labelledby')
        ?.split(/\s+/)
        .map((k) => {
          labelIds.add(k)
          return labelText(e.getRootNode().getElementById?.(k), e)
        })
        .join(' ')
      const caption = leaf && r === 'switch' ? captionText(e) : undefined
      let text = tidy(
        e.getAttribute('aria-label') ||
          named ||
          labelText(e.labels?.[0], e) ||
          e.alt ||
          (r === 'button' && e.localName === 'input' ? e.value : '') ||
          (leaf ? caption ?? e.innerText : direct) ||
          e.placeholder ||
          e.title,
      )
      const calendar =
        e.matches('.ui-datepicker') &&
        e.querySelector('td[data-year][data-month]')
      if (
        e.localName === 'label' &&
        e.control &&
        tidy(labelText(e, e.control)) === text &&
        !e.control.hasAttribute('aria-label')
      )
        text = ''
      if (calendar) {
        r = 'panel'
        const dates = Array.from(
          e.querySelectorAll('td[data-year][data-month]'),
          (d) => d.innerText,
        )
        const ranges = []
        for (const d of dates.map(Number)) {
          const last = ranges.at(-1)
          if (last && d === last[1] + 1) last[1] = d
          else ranges.push([d, d])
        }
        text =
          'Calendar ' +
          tidy(e.querySelector('.ui-datepicker-title')?.innerText) +
          ' days ' +
          ranges.map(([a, b]) => (a === b ? a : a + '-' + b)).join(',')
      }
      if ((r || text) && rect.width > 0 && rect.height > 0 &&
          (!windowed || (rect.bottom > -marginY && rect.right > -marginX &&
            rect.top < innerHeight + marginY && rect.left < innerWidth + marginX))) {
        if (rows.length >= 4096) throw tooLarge
        const n = { id: id(e), parent, role: r || 'text', name: text }
        // Preserve visible copy alongside an accessible name. Do not duplicate
        // descendants or include input values in this field.
        if ((named || e.hasAttribute('aria-label')) && !calendar &&
            !e.matches('input,textarea,select,[contenteditable=true]')) {
          const copy = tidy(leaf ? caption ?? e.innerText : direct)
          if (copy && copy !== text) n.text = copy
        }
        if (actions.has(r) ||
            (containers.has(r) && (e.hasAttribute('onclick') || startsPointer(e, style))) ||
            (['row','cell','header'].includes(r) &&
            (e.tabIndex >= 0 || e.hasAttribute('onclick') || style.cursor === 'pointer'))) n.action = true
        if (n.action) bounds.set(e, rect)
        if (e === active && e !== document.body) n.focus = true
        if (n.action ? disabled(e) : e.matches(':disabled,[aria-disabled=true]')) n.disabled = true
        if (e.readOnly) n.readonly = true
        if (summary) n.expanded = String(e.parentElement.open)
        if (temporal(e)) n.inputType = e.type
        if (e.type === 'password') n.masked = true
        // The select command accepts a label. The ordinary agent view must
        // show the same spelling, even when the DOM stores a machine code.
        else if (nativeMenu(e)) {
          displaySelection(e, n)
          if (menuOpen(e)) {
            n.menuOpen = true
            attachChoices(n, e)
          }
        } else if (
          ['textbox', 'searchbox', 'combobox', 'slider', 'spinbutton', 'date'].includes(r)
        )
          n.value = tidy(
            e.value ?? e.getAttribute('aria-valuenow') ?? e.innerText,
          )
        if (e.matches('.ui-autocomplete-input,[aria-autocomplete=list]'))
          n.autocomplete = true
        const checkState = checked(e)
        if (checkState !== undefined) n.checked = checkState
        for (const a of [
          'selected',
          'expanded',
          'pressed',
          'invalid',
          'valuenow',
        ])
          if (e.hasAttribute('aria-' + a)) n[a] = e.getAttribute('aria-' + a)
        if (
          e.scrollHeight > e.clientHeight + 1 &&
          /auto|scroll/.test(style.overflowY)
        )
          n.scroll = Math.round(e.scrollTop)
        rows.push(n)
        live.set(n.id, e)
        parent = n.id
      }
      if (e.matches('input,textarea,select') || e.scrollTop)
        controls.set(e, state(e))
      if (e.shadowRoot) watch(e.shadowRoot)
      // Native popup options have no page hit boxes. A preview belongs
      // to the select row, never to separate clickable references.
      const popup = nativeMenu(e) && style.appearance !== 'base-select'
      if (collapsed) {
        const header = e.querySelector(':scope > summary')
        if (header) visit(header, parent, all)
      } else if (!leaf && !calendar && !popup)
        for (const c of (e.shadowRoot || e).children) visit(c, parent, all)
      if (rows.length > 4096) throw tooLarge
      // Bound duplication for deeply nested trees.
      if (rows.length - start <= 256)
        cache.set(e, { parent: outer, rows: rows.slice(start) })
    }
    if (document.body) visit(document.body, 0)
    return rows
  }
  // Only the slow path samples successive positions. Ordinary targets do
  // not pay for an animation frame. Opacity and color effects do not move a hit.
  const settling = new WeakMap()
  const geometry = /^(?:transform|translate|rotate|scale|perspective|offset|top|bottom|left|right|inset|margin|padding|width|height|minWidth|minHeight|maxWidth|maxHeight|inlineSize|blockSize|grid|flex|fontSize|lineHeight|border.*Width|gap|zoom)/
  function moving(e, rect) {
    for (let p=e; p; p=p.parentElement || p.getRootNode().host) {
      for (const animation of p.getAnimations()) {
        if (animation.playState !== 'running' && !animation.pending) continue
        const keys = animation.effect?.getKeyframes?.() || []
        if (keys.some(k => Object.keys(k).some(name => name !== 'offset' && geometry.test(name)))) {
          settling.set(e, null)
          return true
        }
      }
    }
    if (!settling.has(e)) return false
    const last = settling.get(e)
    const box = [rect.x, rect.y, rect.width, rect.height]
    const now = performance.now()
    if (!last || box.some((v,i) => v !== last.box[i])) {
      settling.set(e, {box, now})
      return true
    }
    if (now - last.now < 18) return true
    settling.delete(e)
    return false
  }
  function target(ref, kind, guard = false, priorBox = null) {
    // Timers can mutate the DOM between the last take() and this CDP call.
    // Let the host consume those changes before resolving an input target.
    if (guard && kind !== 'rect' && kind !== 'verify' && kind !== 'drag') {
      mutations(observer.takeRecords())
      if (refresh || documentScroll || dirty.size) return { error: 'state_changed' }
    }
    const e = live.get(ref)
    if (!e?.isConnected) return { error: 'stale_ref' }
    if (kind !== 'rect' && disabled(e))
      return { error: 'disabled' }
    if (
      kind === 'fill' &&
      (e.readOnly || temporal(e) || !e.matches('input,textarea,[contenteditable=true]'))
    )
      return { error: 'not_editable' }
    if (kind !== 'rect' && kind !== 'verify' && kind !== 'recheck')
      e.scrollIntoView({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'instant',
      })
    const b = e.getBoundingClientRect()
    if (kind === 'recheck') {
      if (!visible(e) || !priorBox) return {error:'stale_ref'}
      if (['x','y','width','height'].some(key => b[key] !== priorBox[key]))
        return {error:'target_moved'}
    }
    if (kind === 'rect')
      return {
        x: b.left + scrollX,
        y: b.top + scrollY,
        width: b.width,
        height: b.height,
        scale: 1,
      }
    if (kind !== 'verify' && kind !== 'drag' && moving(e, b))
      return {error:'target_moving'}
    const left = Math.max(b.left, 0), right = Math.min(b.right, innerWidth)
    const top = Math.max(b.top, 0), bottom = Math.min(b.bottom, innerHeight)
    if (right <= left || bottom <= top) return {error:'occluded'}
    let x = (left + right) / 2, y = (top + bottom) / 2
    const root = e.getRootNode()
    // Check shadow hosts too. ShadowRoot.elementFromPoint alone can miss a
    // document-level overlay. Avoid nested controls in composite buttons.
    const card = containers.has(previous.get(ref)?.role)
    function owns(px, py, alternate = false) {
      const hit = root.elementFromPoint(px, py)
      if (!hit || !e.contains(hit)) return false
      if (alternate && hit !== e) {
        const inner = hit.closest('a,button,input,select,textarea,[role=button]')
        if (inner && inner !== e && e.contains(inner)) return false
        if (card) {
          for (let at = hit; at && at !== e; at = at.parentElement) {
            if (previous.get(refs.get(at))?.action || at.hasAttribute('onclick')) return false
          }
        }
      }
      for (let host = root.host; host; host = host.getRootNode().host) {
        if (host.getRootNode().elementFromPoint(px, py) !== host) return false
      }
      return true
    }
    const otherDialog = () => [document,root].some(scope =>
      [...scope.querySelectorAll('dialog[open],[aria-modal=true],[role=dialog],[role=alertdialog]')]
        .some(d => visible(d) && !d.contains(e)))
    if (kind === 'recheck' && otherDialog())
      return {error:'occluded', modal:true, blocker:blocker(ref)}
    if (!owns(x,y,kind === 'recheck' || (card && kind === 'click'))) {
      // A small overlapping sibling need not block the whole button. Never
      // route around a dialog or take this path for free-form coordinates.
      if (kind !== 'click' || !e.matches('button,input[type=button],input[type=submit],a[href],[role=button]') ||
          otherDialog()) return {error:'occluded'}
      const dx = Math.max(0, (right-left)/2 - 3), dy = Math.max(0, (bottom-top)/2 - 3)
      const point = [[-dx,0],[dx,0],[0,-dy],[0,dy],[-dx,-dy],[dx,-dy],[-dx,dy],[dx,dy]]
        .find(([a,b]) => owns(x+a,y+b,true))
      if (!point) return {error:'occluded'}
      x += point[0]
      y += point[1]
    }
    if (kind === 'check' || kind === 'uncheck') {
      const current = checked(e)
      if (current === 'mixed') return { error: 'mixed_state' }
      if (current == null ||
        (kind === 'uncheck' && e.matches('input[type=radio],[role=radio]')))
        return { error: 'not_checkable' }
      if (current === (kind === 'check')) return { skip: true }
    }
    if (kind === 'blur') e.blur()
    if (kind === 'focus' || kind === 'fill' || kind === 'selecttext') {
      // A focus handler may deliberately blur or transfer focus. The focus
      // action still fired, but filling must require a retained focus target.
      let received = false
      const onFocus = () => { received = true }
      if (kind === 'focus') e.addEventListener('focus', onFocus, true)
      try { e.focus() } finally {
        if (kind === 'focus') e.removeEventListener('focus', onFocus, true)
      }
      if (!received && e.getRootNode().activeElement !== e && kind !== 'selecttext')
        return { error: 'focus_lost' }
    }
    if (kind === 'fill' || kind === 'selecttext') {
      if (typeof e.select === 'function') e.select()
      else {
        const range = document.createRange()
        range.selectNodeContents(e)
        getSelection().removeAllRanges()
        getSelection().addRange(range)
      }
    }
    return { x, y }
  }
  function fileInput(ref, multiple) {
    const e = live.get(ref)
    return e?.isConnected &&
      e.matches('input[type=file]:enabled') &&
      e.getAttribute('aria-disabled') !== 'true' &&
      (!multiple || e.multiple)
      ? e
      : null
  }
  function checked(e) {
    if (e.matches('input[type=checkbox],input[type=radio]'))
      return e.indeterminate ? 'mixed' : e.checked
    if (!e.matches('[role=checkbox],[role=radio],[role=switch],[role=menuitemcheckbox]'))
      return undefined
    const value = e.getAttribute('aria-checked')
    if (value === 'mixed') return value
    if (value === 'true' || value === 'false') return value === 'true'
  }
  // Some forms place a visible label beside a field but omit both the
  // wrapping label and the for/id association. Preserve that observation
  // separately. It must never make a label locator or input name resolve.
  function nearbyLabel(n, e) {
    const label = e.previousElementSibling
    if (label?.localName !== 'label' || e.parentElement?.childElementCount !== 2 ||
        n.masked || !e.matches('input,textarea,select') ||
        !['textbox','searchbox','combobox','spinbutton','date'].includes(n.role)) return
    if (label.hasAttribute('for') || label.control || label.childElementCount ||
        e.labels?.length || e.hasAttribute('aria-label') ||
        e.hasAttribute('aria-labelledby') || e.type === 'password') return
    // Only reuse plain text which the reader can already see. A hidden
    // label, an intervening caption or a group of inputs is ambiguous.
    const row = previous.get(refs.get(label))
    if (!row || row.role !== 'text' || !row.name || row.name === n.name ||
        row.name.length > 160 || row.parent !== n.parent ||
        !visible(label) || tidy(label.innerText) !== row.name) return
    for (let node = label.nextSibling; node && node !== e; node = node.nextSibling)
      if (node.nodeType === 3 && node.textContent.trim()) return
    return row.name
  }
  // Only query elements present in the current rendered index. Arbitrary
  // selectors and scripts are intentionally not passed through to the page.
  function inspect(n, e) {
    const b = e.getBoundingClientRect()
    const enabled = !disabled(e)
    const editable = enabled && !e.readOnly && !e.matches('[aria-readonly=true]') &&
      (e.isContentEditable || e.matches('textarea') ||
        (e.matches('input') &&
          /^(text|search|password|email|number|tel|url|date|datetime-local|month|time|week)$/.test(e.type)))
    return {
      ...n,
      nearbyLabel: nearbyLabel(n, e),
      limits: n.masked ? undefined : fieldLimits(e),
      // Preserve the DOM value on explicit get and find-details reads.
      ...(nativeMenu(e) ? { value: tidy(e.value), selectedLabel: n.value } : {}),
      visible: visible(e),
      enabled,
      editable,
      focused: e.getRootNode().activeElement === e,
      checked: checked(e),
      box: { x: b.x, y: b.y, width: b.width, height: b.height },
    }
  }
  function find(q) {
    const scope = q.within == null ? null : live.get(q.within)
    if (q.within != null && !scope?.isConnected) return {error: 'stale_ref'}
    const hits = []
    const iname = q.iname?.toLowerCase(), contains = q.contains?.toLowerCase()
    let count = 0
    for (const n of previous.values()) {
      if (q.role != null && n.role !== q.role) continue
      if (q.name != null && n.name !== q.name) continue
      if (iname != null && n.name.toLowerCase() !== iname) continue
      if (contains != null && !n.name.toLowerCase().includes(contains)) continue
      const e = live.get(n.id)
      if (!e?.isConnected) continue
      if (q.enabled != null && (q.enabled === disabled(e) || !visible(e))) continue
      if (scope) {
        let p = n
        while (p && p.parent !== q.within) p = previous.get(p.parent)
        if (!p) continue
      }
      if (q.testid != null && e.getAttribute('data-testid') !== q.testid) continue
      if (q.placeholder != null && e.getAttribute('placeholder') !== q.placeholder) continue
      if (q.title != null && e.getAttribute('title') !== q.title) continue
      if (q.alt != null && e.getAttribute('alt') !== q.alt) continue
      if (q.label != null && e.getAttribute('aria-label') !== q.label &&
          !(e.hasAttribute('aria-labelledby') && n.name === q.label) &&
          !Array.from(e.labels || []).some(l => tidy(labelText(l, e)) === q.label)) continue
      // Match the innermost indexed text. A panel with a single button
      // should not produce an additional hit for that button's caption.
      if (q.text != null && (tidy(e.innerText) !== q.text ||
          Array.from(e.children).some(child => tidy(child.innerText) === q.text &&
            live.has(refs.get(child))))) continue
      if ((q.nth == null || q.nth === count) && hits.length < 20)
        hits.push(q.details ? inspect(n, e) : {id: n.id, role: n.role, name: n.name})
      count++
    }
    return {count, hits}
  }
  // Describe the current center hit only after an input was blocked.
  // Never scroll, assign IDs, read form values or act on the covering layer.
  function blocker(ref) {
    const target = live.get(ref)
    if (!target?.isConnected || !visible(target)) return null
    const b = target.getBoundingClientRect()
    const left = Math.max(0, b.left), right = Math.min(innerWidth, b.right)
    const top = Math.max(0, b.top), bottom = Math.min(innerHeight, b.bottom)
    if (right <= left || bottom <= top) return null
    const x = (left + right) / 2, y = (top + bottom) / 2
    let hit = document.elementFromPoint(x, y)
    for (let depth = 0; hit?.shadowRoot?.elementFromPoint; depth++) {
      if (depth >= 32) return null
      const child = hit.shadowRoot.elementFromPoint(x, y)
      if (!child || child === hit) break
      hit = child
    }
    const parent = (e) => e.assignedSlot || e.parentElement || e.getRootNode().host
    const ancestors = new Set()
    for (let e = target; e; e = parent(e)) ancestors.add(e)
    let cover, panel
    for (let e = hit; e; e = parent(e)) {
      if (e === target) return null
      if (ancestors.has(e)) break
      const row = previous.get(refs.get(e))
      if (!row || live.get(row.id) !== e || !visible(e)) continue
      cover ??= row
      if (!panel && ['dialog','alertdialog','panel','menu'].includes(row.role)) panel = row
    }
    if (!cover) return null
    const brief = ({id, role, name}) => ({
      id, role: role.slice(0, 32).toWellFormed(), name: name.slice(0, 96).toWellFormed(),
      ...(name.length > 96 || role.length > 32 ? {clipped: true} : {}),
    })
    const controls = []
    if (panel) {
      for (const row of previous.values()) {
        if (!row.action || !['button','menuitem','link'].includes(row.role)) continue
        let owner = row.parent
        while (owner && owner !== panel.id) owner = previous.get(owner)?.parent
        if (owner !== panel.id) continue
        const e = live.get(row.id)
        if (!e?.isConnected || !visible(e) || disabled(e)) continue
        controls.push(brief(row))
        if (controls.length === 3) break
      }
    }
    const modal = panel && ['dialog','alertdialog'].includes(panel.role) &&
      live.get(panel.id).matches(':modal,[aria-modal=true]')
    return { target: ref, ...brief(panel || cover), controls, ...(modal ? {modal:true} : {}) }
  }
  function query(s) {
    if (s.kind === 'options') return selectOptions(s)
    if (s.kind === 'viewport' || s.kind === 'resize') {
      const root = document.scrollingElement || document.documentElement
      return {
        width: innerWidth, height: innerHeight, scale: devicePixelRatio,
        scrollX, scrollY, contentWidth: root.scrollWidth, contentHeight: root.scrollHeight,
      }
    }
    if (s.kind === 'find') {
      const answer = find(s.filters)
      if (s.condition === 'gone' && windowed && answer.count === 0)
        return {error: 'partial_view'}
      return answer
    }
    if (s.kind === 'remember') {
      // One synchronous renderer turn for all parts of a quote. No IDs,
      // input values, locations or other control metadata enter the note.
      const items = []
      for (const ref of s.refs) {
        const item = query({kind:'text', ref, details:true, forNote:true})
        if (item.error) return item
        const { role, name, text } = item
        if (!name && !text.trim()) return {error:'not_text'}
        items.push({role, name, text})
      }
      return items
    }
    if (s.kind === 'text') {
      const e = live.get(s.ref)
      const row = previous.get(s.ref)
      if (!row || !e?.isConnected || !visible(e)) return {error: 'stale_ref'}
      // Return rendered copy, never an input's value. JSON keeps arbitrary
      // line breaks, quotes and command-looking strings inside one response.
      if (row.masked || e.matches('input,textarea,select')) return {error: 'not_text'}
      if (s.forNote && (e.isContentEditable ||
          e.closest('input,textarea,select,[contenteditable],[role=textbox],[role=searchbox]') ||
          e.querySelector('input,textarea,select,[contenteditable],[role=textbox],[role=searchbox]')))
        return {error:'not_text'}
      const text = e.innerText
      if (typeof text !== 'string') return {error: 'not_text'}
      if (s.forNote && text.length > 8192) return {error:'note_too_large'}
      if (text.length > 65536) return {error: 'text_too_large'}
      // Keep the indexed name and rendered text distinct. A result can
      // label a unit price while its visible copy shows the total.
      if (s.details) return {id:row.id, role:row.role, name:row.name, text}
      return {text}
    }
    if (s.kind === 'get') {
      const node = previous.get(s.ref)
      const element = live.get(s.ref)
      return node && element?.isConnected ? inspect(node, element) : {error: 'stale_ref'}
    }
    if (s.condition === 'url') return location.href.includes(s.target)
    if (s.condition === 'load') return document.readyState === 'complete'
    const rows = typeof s.target === 'number' ? [previous.get(s.target)].filter(Boolean)
      : [...previous.values()].filter(n => n.name === s.target)
    if (s.condition === 'hidden') {
      if (windowed && !rows.length) return {error:'partial_view'}
      return rows.every(n => !visible(live.get(n.id)))
    }
    if (s.condition === 'visible') return rows.some(n => visible(live.get(n.id)))
    if (rows.length > 1) return {error: 'ambiguous'}
    if (!rows.length) return false
    const n = rows[0], e = live.get(n.id)
    if (!visible(e)) return false
    const status = inspect(n, e)
    switch (s.condition) {
      case 'focused': return status.focused
      case 'editable': return status.editable
      case 'enabled': return status.enabled
      case 'disabled': return !status.enabled
      case 'checked': return status.checked === true
      case 'unchecked': return status.checked === false
      default: return {error: 'bad_condition'}
    }
  }
  async function wait(ms) {
    poll()
    if (refresh || documentScroll || dirty.size || ms <= 0) return
    await new Promise((resolve) => {
      const t = setTimeout(done, ms)
      function done() {
        clearTimeout(t)
        wake = null
        resolve()
      }
      wake = done
    })
  }
  async function take(full = false, ms = 0, viewport = null, floor = 0) {
    viewport ??= windowed
    next = Math.max(next, floor)
    // A newly committed frame can already have its final URL while its
    // document is still being parsed. Only the initial frame read waits.
    if (ms === 'frame') {
      if (document.readyState === 'loading')
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer)
            document.removeEventListener('DOMContentLoaded', done)
            resolve()
          }
          const timer = setTimeout(done, 150)
          document.addEventListener('DOMContentLoaded', done)
        })
    } else if (ms === 'scroll')
      await new Promise((resolve) => {
        const stop = () => {
          clearTimeout(timer)
          document.removeEventListener('scroll', stop, true)
          resolve()
        }
        const timer = setTimeout(stop, 22)
        document.addEventListener('scroll', stop, true)
      })
    else if (ms) await wait(ms)
    if (pickerRelease) await pickerRelease
    poll()
    const force = full || refresh || documentScroll || performance.now() - lastScan > 2000
    if (!force && !dirty.size) return null
    if (force) lastScan = performance.now()
    const wasWindowed = windowed
    windowed = viewport
    let rows
    try {
      rows = read(force || windowed || wasWindowed)
    } catch (error) {
      if (error !== tooLarge) throw error
      // Retry from scratch so neither cached subtrees nor partially built
      // controls leak into the bounded view.
      refresh = true
      if (windowed) throw Error('view_too_large')
      windowed = true
      try { rows = read(true) }
      catch (e) { throw e === tooLarge ? Error('view_too_large') : e }
    }
    if (choiceNames) previewChoices(rows)
    dirty.clear()
    documentScroll = false
    deep.clear()
    refresh = false
    // Most edits replace only a few rows. Cached subtrees preserve object
    // identity, so avoid rebuilding two full maps and comparing every name.
    let moved = rows.length !== ordered.length
    if (!moved) {
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].id !== ordered[i].id) {
          moved = true
          break
        }
      }
    }
    const put = []
    if (full || moved) {
      const now = new Map()
      for (const n of rows) {
        now.set(n.id, n)
        if (full) continue
        const old = previous.get(n.id)
        if (n !== old && JSON.stringify(n) !== JSON.stringify(old)) put.push(n)
      }
      for (const i of live.keys()) if (!now.has(i)) live.delete(i)
      previous = now
    } else {
      for (let i = 0; i < rows.length; i++) {
        const n = rows[i], old = ordered[i]
        if (n === old || JSON.stringify(n) === JSON.stringify(old)) continue
        put.push(n)
        previous.set(n.id, n)
      }
    }
    ordered = rows
    for (const e of controls.keys())
      if (!previous.has(refs.get(e))) controls.delete(e)
    if (full) return { rows, high:next, viewport: windowed }
    if (!moved && !put.length && next === floor && wasWindowed === windowed) return null
    return { put, high:next, order: moved ? rows.map(n => n.id) : undefined, viewport: windowed && !wasWindowed }
  }
  // Return one coherent observation and answer in the same renderer turn.
  // The host applies the patch first and pauses before the following step.
  async function probe(step, ms, floor) {
    if (step.kind === 'resize') {
      // A media query can reveal controls without a DOM mutation. Force a
      // layout scan after the resize event, keeping the usual delta format.
      // Hidden tabs may throttle animation frames.
      await new Promise(resolve => {
        const id = requestAnimationFrame(() => { clearTimeout(timer); resolve() })
        const timer = setTimeout(() => { cancelAnimationFrame(id); resolve() }, 80)
      })
      refresh = true
    }
    // A frequently updated page can be dirty again by the time a separate
    // target request arrives. Resolve a *previously unsent* click in the same
    // renderer turn as the patch. Rust must accept the patch before dispatch.
    if (step.kind === 'click' || step.kind === 'blocker' || step.kind === 'confirm' || step.kind === 'aim') {
      const ref = step.ref, element = live.get(ref), box = bounds.get(element)
      const patch = await take(false, ms, null, floor)
      const failed = unconfirmed(step.verify_fields)
      if (failed != null) return {patch, failed}
      if (step.kind === 'confirm') return {patch, answer:true}
      if (step.kind === 'blocker') return {patch, answer:blocker(ref)}
      if (step.kind === 'aim') {
        // This is strictly read-only. Reuse the center only on a clean,
        // fully visible, stationary target. Scrolling and recovery belong
        // to the regular input path after the patch has been accepted.
        if (patch || !box || box.left < 0 || box.top < 0 || box.right > innerWidth ||
            box.bottom > innerHeight || element !== live.get(ref)) return {patch, answer:true}
        const point = target(ref, 'recheck', true, box)
        return point.error ? {patch, answer:true} : {patch, answer:{ref, x:point.x, y:point.y}}
      }
      const answer = element && element === live.get(ref)
        ? target(ref, 'recheck', true, box) : {error:'stale_ref'}
      return {patch, answer}
    }
    const deadline = performance.now() + ms
    let delay = 0
    for (;;) {
      const patch = await take(false, delay, null, floor)
      const answer = step.condition === 'time' ? null : query(step)
      // Only consecutive untimed reads may share this exact observation.
      // A patch could change name resolution even if it does not pause.
      if (step.reads && !patch && !answer?.error) {
        const reads = []
        for (const next of step.reads) {
          const value = query(next)
          reads.push(value)
          if (value.error) break
        }
        return {patch, answer, reads}
      }
      const hit = step.kind === 'find'
        ? (step.condition === 'gone' ? answer.count === 0 : answer.hits?.length)
        : answer === true
      const remaining = deadline - performance.now()
      // Preserve intermediate reads on ordinary value changes. Rust uses
      // this extra evidence only if the patch already interrupts the wait.
      if (patch && step.verify_fields)
        return {patch, answer, changedField: unconfirmed(step.verify_fields)}
      if (patch || answer?.error || hit || remaining <= 0) return {patch, answer}
      // Property-only changes do not necessarily fire an event. Recheck
      // inside the isolated world without polling the browser pipe.
      delay = Math.min(64, remaining)
    }
  }
  async function afterFrame(floor) {
    // Yield to already queued posted messages before the top-level read.
    // The channel is private. No messages are sent to application windows.
    await new Promise(resolve => {
      const {port1, port2} = new MessageChannel()
      port1.onmessage = () => {
        port1.close()
        port2.close()
        resolve()
      }
      port2.postMessage(null)
    })
    return take(false, 0, null, floor)
  }
  /* SEMANTICS */
  const atUrl = url => location.href === new URL(url).href
  globalThis.surface = { read, take, wait, target, edit, semantic, query, probe, afterFrame, fileInput, atUrl }
})()
