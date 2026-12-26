// Accept a receipt only in a status row produced by the test app.
// A textbox value, a heading or an agent's summary cannot be a receipt.
function receipts(view) {
  return view.split('\n').flatMap((line) => {
    const match = /^(?:\+?\d+(?:@\d+)? status:|\s*- status \[ref=(?:f\d+)?e\d+\]: )(.+)$/.exec(line)
    return match ? [match[1]] : []
  })
}

export function judge({ receipt }, view, turns) {
  const final = receipts(view)
  return (
    final.length === 1 &&
    final[0] === receipt &&
    !turns.some(
      (t) =>
        t.request === 'reload' ||
        receipts(t.text ?? '').some((text) => /^Invalid (rule|booking|dispatch)$/.test(text)),
    )
  )
}
