const replay = document.querySelector('.replay')
if (replay) {
  const signal = document.getElementById('signal')
  const step = document.getElementById('step')
  const outcome = document.getElementById('outcome')
  const price = document.getElementById('price')
  const label = document.getElementById('price-label')
  const choose = document.getElementById('decide')
  const again = document.getElementById('again')
  const reset = document.getElementById('restart')
  const initial = [label.textContent, price.textContent, signal.textContent, step.textContent, outcome.textContent]
  const show = ([name, fare, state, reply, verdict]) => {
    label.textContent = name
    price.textContent = fare
    signal.textContent = state
    step.textContent = reply
    outcome.textContent = verdict
  }

  // These two recorded outcomes come from benchmarks/decisions/fare-demo.mjs.
  const results = {
    pass: ['East route', '$59', 'PASS', '+51 status:Booking E59 • Sam Vale • East • $59',
      'The agent chose a new route under the $60 limit.'],
    fail: ['Over budget', '$68', 'FAIL', '+51 status:Invalid booking',
      'The agent accepted a fare $8 over budget.'],
  }
  choose.hidden = false
  for (const button of choose.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const key = button.dataset.result
      replay.dataset.state = key
      show(results[key])
      choose.hidden = true
      again.hidden = false
      reset.focus({ preventScroll: true })
    })
  }
  reset.addEventListener('click', () => {
    delete replay.dataset.state
    show(initial)
    choose.hidden = false
    again.hidden = true
    choose.querySelector('button').focus({ preventScroll: true })
  })
}

for (const button of document.querySelectorAll('.copy')) {
  if (!navigator.clipboard?.writeText) continue
  button.hidden = false
  let timer
  button.addEventListener('click', async () => {
    const label = button.querySelector('span')
    const code = button.closest('.terminal').querySelector('code')
    clearTimeout(timer)
    try {
      await navigator.clipboard.writeText(code.textContent)
      label.textContent = 'Copied'
    } catch {
      const range = document.createRange()
      range.selectNodeContents(code)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      label.textContent = 'Text selected'
    }
    timer = setTimeout(() => { label.textContent = 'Copy' }, 2200)
  })
}
