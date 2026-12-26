import {setTimeout as sleep} from 'node:timers/promises'
import {transitions} from './portal.mjs'

export async function solve(d,{url,code,name}){
  const v=d.mode==='que', p=d.page
  const read=async (op,locator)=>{const text=await locator.innerText();d.log.push({op,text});return text}
  const click=(where,label)=>v?d.action('click '+label):where.getByRole('button',{name:label,exact:true}).click()
  const frame=async (key,part)=>{
    const until=performance.now()+1600
    do{
      if(v){
        const line=await d.action('frames ending "/'+part+'"')
        const frames=JSON.parse(line.split('\n')[0].slice(7)).filter(f=>f.name===key)
        if(frames.length===1){
          await d.action('frame '+frames[0].frame)
          return
        }
      }else{
        const found=p.frames().filter(f=>f.name()===key&&f.url().endsWith('/'+part))
        if(found.length===1)return found[0]
      }
      await sleep(25)
    }while(performance.now()<until)
    throw Error('Frame not found: '+key+'/'+part)
  }
  let title
  if(v)title=await d.action('open '+url)
  else {await p.goto(url);title=await read('resource',p.getByRole('heading').first())}
  if(!title.includes('Resource group / '+code))throw Error('Wrong resource')
  if(name==='late-blade')await click(p,'Configure')
  if(transitions.includes(name)){
    const draft=await frame('editor','draft')
    if(v){
      // The old frame may disappear before the click returns. Never replay it.
      try {await d.action('click Refresh')}catch(e){
        if(!/navigation|outcome_unknown|detached/.test(e.message))throw e
        if(d.held)await d.send('cancel')
      }
      await d.action('frame main')
    }else await click(draft,'Refresh')
  }
  const child=await frame('editor','editor')
  if(v)await d.action('fill Policy '+code)
  else await child.getByRole('textbox',{name:'Policy'}).fill(code)
  if(name.endsWith('-review')){
    await click(child,'Review')
    const reviewer=await frame('review','review')
    await click(reviewer,'Approve')
  }else await click(child,'Save')
  if(v){
    await d.action('frame main')
    await d.action('expect status "Saved '+code+'"')
  }else{
    const status=p.getByText('Saved '+code,{exact:true})
    await status.waitFor()
    await read('receipt',status)
  }
}
