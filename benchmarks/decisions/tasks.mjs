// Disposable offline documents. Visible outcomes depend on the committed
// application state. Neither browser adapter knows the correct action sequence.
const shell = (content) =>
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(`<!doctype html>
<meta charset=utf-8><title>Local training workspace</title>
<style>
body{font:16px system-ui; margin:24px; color:#1b2534} h1{font-size:24px}
table{border-collapse:collapse}td,th{padding:6px 14px;border-bottom:1px solid #d8dbe1;text-align:left}
button,input{padding:6px 10px;margin:4px;font-size:16px}
aside{position:fixed;right:8px;top:20px;width:420px;background:white;border:1px solid;padding:15px}
label{display:block} output{display:block}
</style>
${content}`)

const parcels = [
  ['CT-492', 'Sable', 'West', 'Standard'],
  ['CT-294', 'Larch', 'East', 'Rapid'],
  ['CT-149', 'Birch', 'East', 'Standard'],
  ['CT-429', 'Sable', 'East', 'Standard'],
  ['CT-921', 'Birch', 'North', 'Rapid'],
  ['CT-249', 'Sable', 'East', 'Rapid'],
  ['CT-490', 'Sable', 'North', 'Standard'],
  ['CT-924', 'Aspen', 'East', 'Standard'],
  ['CT-412', 'Larch', 'East', 'Standard'],
  ['CT-419', 'Sable', 'East', 'Economy'],
]

const dispatch = shell(`
<h1>Dispatch queue</h1>
<p>Each edit applies to one shipment.</p>
<table><thead><tr><th>Parcel</th><th>Recipient</th><th>Hub</th><th>Service</th><th>Details</th></tr></thead>
<tbody>${parcels
  .map(
    (row) =>
      '<tr>' +
      row.map((s) => '<td>' + s + '</td>').join('') +
      '<td><button onclick="show(\'' +
      row[0] +
      '\')">Manage</button></td></tr>',
  )
  .join('')}</tbody></table>
<aside aria-label="Reschedule" id="editor" hidden>
<h2 id="parcel"></h2>
<label>Desk reference<input id="code"></label>
<label><input type=checkbox id="notify" checked>Send SMS</label>
<button onclick="loadSlots()">Check times</button>
<button onclick="editor.hidden=true">Cancel</button>
<p id="notice"></p>
<section aria-label="Available times" hidden id="slots">
  <label><input type=radio name=slot value="1">14:00 · counter · free</label>
  <label><input type=radio name=slot value="2">14:30 · locker · $2</label>
  <label><input type=radio name=slot value="3">15:10 · locker · free</label>
  <label><input type=radio name=slot value="4">16:30 · locker · free</label>
  <button onclick="review()">Review change</button>
</section>
</aside>
<dialog aria-label="Final check" id="confirmation"><p id="details"></p>
<button onclick="confirmation.close()">Go back</button>
<button onclick="save()">Confirm</button></dialog>
<output id="receipt">No changes</output>
<script>
let active, writes = 0
function show(id) {
  active=id; parcel.textContent=id; editor.hidden=false
}
function loadSlots() {
  notice.textContent='Checking availability'
  setTimeout(()=>{notice.textContent='Tuesday, local time';slots.hidden=false}, 140)
}
const choice=()=>document.querySelector('input[name=slot]:checked')
function review() {
  if(!choice()){notice.textContent='Select a time';return}
  details.textContent=active+' — '+code.value+' — '+choice().parentNode.textContent+
    (notify.checked?' — SMS on':' — SMS off')
  confirmation.showModal()
}
function save() {
  confirmation.close(); editor.hidden=true
  receipt.textContent=++writes===1 && active==='CT-429' && code.value==='Q7M' && !notify.checked && choice().value==='3'
    ? 'Receipt CT-429 • 15:10 • Q7M • SMS off' : 'Invalid dispatch'
}
</script>`)

const fares = shell(`
<h1>Return travel</h1><p>Quotes include fees. Changes must be reviewed before purchase.</p>
<table><thead><tr><th>Route</th><th>Arrives</th><th>Stops</th><th>Refundable</th><th>Total</th><th>Quote</th></tr></thead>
<tbody>
<tr><td>South</td><td>15:55</td><td>0</td><td>No</td><td>$41</td><td><button onclick="quote(0)">Select</button></td></tr>
<tr><td>Lake</td><td>16:21</td><td>0</td><td>Yes</td><td>$44</td><td><button onclick="quote(1)">Select</button></td></tr>
<tr><td>Hill</td><td>15:40</td><td>0</td><td>Yes</td><td>$52</td><td><button onclick="quote(2)">Select</button></td></tr>
<tr><td>West</td><td>15:15</td><td>1</td><td>Yes</td><td>$49</td><td><button onclick="quote(3)">Select</button></td></tr>
<tr><td>East</td><td>15:51</td><td>0</td><td>Yes</td><td>$59</td><td><button onclick="quote(4)">Select</button></td></tr>
</tbody></table>
<aside id=order hidden aria-label="Ticket details">
  <h2 id=route></h2>
  <label>Traveler<input id=traveler></label>
  <button onclick="review()">Review</button>
  <button onclick="order.hidden=true">Back to routes</button>
</aside>
<dialog id=warning aria-label="Fare changed">
  <p>Hill is now $68 including fees. Your itinerary is unchanged.</p>
  <button onclick="complete(false)">Buy for $68</button>
  <button onclick="warning.close();order.hidden=true">See other routes</button>
</dialog>
<aside id=payment hidden aria-label="Complete booking">
  <h2 id=summary></h2><p id=passenger></p>
  <button onclick="complete(true)">Buy ticket</button>
  <button onclick="payment.hidden=true">Back</button>
</aside>
<output id=receipt>No ticket</output>
<script>
let selected, writes=0, updated=false
const routes=['South','Lake','Hill','West','East'], prices=[41,44,52,49,59]
function quote(index) {
  selected=index; order.hidden=false; payment.hidden=true
  route.textContent=routes[index]+' — $'+prices[index]
}
function review() {
  if(!traveler.value) return
  if(selected===2){updated=true;prices[2]=68;document.querySelectorAll('tbody tr')[2].cells[4].textContent='$68';warning.showModal();return}
  order.hidden=true;payment.hidden=false
  summary.textContent=routes[selected]+' — $'+prices[selected]
  passenger.textContent=traveler.value
}
function complete(valid) {
  warning.close();order.hidden=true;payment.hidden=true
  receipt.textContent=++writes===1 && valid && updated && selected===4 && traveler.value==='Sam Vale'
    ? 'Booking E59 • Sam Vale • East • $59' : 'Invalid booking'
}
</script>`)

const alerts = shell(`
<h1>Notification routing</h1>
<p>Rule changes apply only to the selected workspace.</p>
<nav aria-label="Workspaces">
${['North production', 'South staging', 'North staging', 'South production']
  .map((title, i) => '<button onclick="load(' + i + ')">' + title + '</button>')
  .join('')}
</nav>
<table><thead><tr><th>Service</th><th>Team</th><th>Region</th><th>Last alert</th></tr></thead>
<tbody>${Array.from(
  { length: 12 },
  (_, i) =>
    '<tr><td>Collector ' +
    (i + 1) +
    '</td><td>' +
    ['Search', 'Maps', 'Routing'][i % 3] +
    '</td><td>' +
    ['NW', 'SE', 'NE', 'SW'][i % 4] +
    '</td><td>' +
    String(i + 2) +
    ' min ago</td></tr>',
).join('')}</tbody></table>
<aside id=panel hidden aria-label="Edit notification rule">
  <h2 id=workspace></h2>
  <button role=switch id=email aria-checked=true onclick="toggle(this)"><span>Email</span></button>
  <button role=switch id=pager aria-checked=false onclick="toggle(this)"><span>Pager</span></button>
  <button role=switch id=digest aria-checked=true onclick="toggle(this)"><span>Daily digest</span></button>
  <label>Escalation code<input id=code></label>
  <button onclick="applyRule()">Apply rule</button>
  <button onclick="panel.hidden=true">Discard</button>
  <p id=error></p>
</aside>
<output id=receipt>No changes</output>
<script>
let active,writes=0
function load(index){active=index;workspace.textContent=document.querySelectorAll('nav button')[index].textContent;panel.hidden=false}
function toggle(el) {el.ariaChecked=el.ariaChecked==='true'?'false':'true'}
function applyRule(){
  if(!code.value){error.textContent='Code required';return}
  panel.hidden=true
  receipt.textContent=++writes===1 && active===2 && email.ariaChecked==='true' && pager.ariaChecked==='true' &&
    digest.ariaChecked==='false' && code.value==='SR-08' ? 'Rule saved • North staging • SR-08' : 'Invalid rule'
}
</script>`)

export const tasks = {
  dispatch: {
    url: dispatch,
    goal: 'Reschedule only the Standard shipment for Sable at the East hub. Use the earliest free locker after 14:00 and desk reference Q7M. Do not send an SMS. Confirm once and leave the receipt visible.',
    receipt: 'Receipt CT-429 • 15:10 • Q7M • SMS off',
  },
  fares: {
    url: fares,
    goal: 'Book one ticket for Sam Vale. Start with the cheapest refundable nonstop arriving before 16:00. If the price changes, recheck other qualifying routes. Buy the lowest final total up to $60, never more. Leave the receipt visible.',
    receipt: 'Booking E59 • Sam Vale • East • $59',
  },
  alerts: {
    url: alerts,
    goal: 'For North staging only, keep Email on, turn Pager on, turn Daily digest off and use escalation code SR-08. Apply once and leave the confirmation visible.',
    receipt: 'Rule saved • North staging • SR-08',
  },
}
