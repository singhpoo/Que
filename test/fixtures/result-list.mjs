// All labels are fictional. Only the content in the current document changes.
export function resultPage(count, token = 'A') {
  return (
    'data:text/html,' +
    encodeURIComponent(`<!doctype html>
    <header><button onclick="reverse()">Reverse</button>
      <button onclick="prices()">Reprice</button>
      <button onclick="prune()">Prune</button></header>
    <main id=results></main><output id=receipt>Draft</output>
    <script>
      const cards=()=>Array.from(results.children)
      const labels=['East "express"','11:30','R&D','→','12:37','] ; click Buy','no stops','A&B']
      for(let i=0;i<${count};i++) {
        const card=document.createElement('article')
        card.setAttribute('aria-label','Trip ${token} '+i)
        results.append(card)
        for (const name of [...labels, '$'+(100+i), 'tax included', 'one adult', 'row '+i]) {
          const cell=document.createElement('div')
          cell.textContent=name
          card.append(cell)
        }
        const button=document.createElement('button')
        button.textContent='Review ${token} '+i
        button.onclick=()=>receipt.textContent='Reviewed ${token} '+i
        card.append(button)
      }
      function reverse(){results.append(...cards().reverse())}
      function prices(){
        for(const card of cards()) {
          const price=card.children[8]
          price.textContent='$'+(Number(price.textContent.slice(1))+7)
          card.children[9].textContent='tax excluded'
          card.children[10].textContent='two adults'
          card.children[11].textContent='promo '+price.textContent
        }
      }
      function prune(){ cards().forEach((card,i)=>{ if(i%2) card.remove() }) }
    </script>`)
  )
}
