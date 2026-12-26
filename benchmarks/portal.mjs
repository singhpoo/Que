import {createServer} from 'node:http'
import {once} from 'node:events'

export const cases = [
  'siblings','late-blade','same-site-port','cross-site','remote-nested',
  'remote-wrapper','sandbox','scaled','scroll-container','shadow-owner',
  'temporary-mask','replace-blade','reload-child','sibling-review','three-blades',
  'remote-scaled','scaled-chain','cross-site-review'
]
// Kept separate so the original 18-case corpus and its seeds stay fixed.
export const transitions = [
  'replace-blade', 'reload-child', 'replace-remote', 'reload-remote',
  'local-to-remote', 'remote-to-local', 'replace-wrapper', 'replace-nested',
]
const css = `<style>
  body{font:15px system-ui;margin:12px;color:#123145} iframe{display:block;width:490px;height:230px;border:5px solid #b4c3cb}
  button,input{font:inherit;padding:6px;margin:4px} output{display:block} section{display:flex;gap:12px}
  .scaled{transform:translate(22px,12px) scale(.78,.86);transform-origin:0 0}
  .cover{position:fixed;inset:0;background:#ffd;z-index:5}
</style>`
export async function portal({trackRefresh=false}={}){
  const attempts=new Map()
  const server=createServer(handler), secondary=createServer(handler)
  for(const s of [server,secondary]){
    s.listen(0,'127.0.0.1')
    await once(s,'listening')
  }
  const base='http://127.0.0.1:'+server.address().port
  const foreign=base.replace('127.0.0.1','localhost')
  const other='http://127.0.0.1:'+secondary.address().port
  function handler(req,res){
    const [_,id,part]=new URL(req.url,base).pathname.split('/')
    const attempt=attempts.get(id)
    if(!attempt){res.writeHead(404);res.end();return}
    const {name:k,seed,code}=attempt
    const delay=55+seed%5*23
    const remote=['cross-site','remote-scaled','cross-site-review','replace-remote','reload-remote','local-to-remote'].includes(k)
    const replace=['replace-blade','replace-remote','replace-wrapper','replace-nested'].includes(k)
    const url=(path,origin=base)=>origin+'/'+id+'/'+path
    const frame=(name,path,origin,attrs='')=>`<iframe title="${name}" name="${name}" src="${url(path,origin)}" ${attrs}></iframe>`
    const editor=frame('editor','editor',remote?foreign:k==='same-site-port'?other:base,
      k==='sandbox'?'sandbox="allow-scripts"':k.includes('scaled')?'class=scaled':'')
    const audit=frame('audit','audit')
    let html=''
    if(part==='event'){
      attempt.events.push(new URL(req.url,base).searchParams.get('value'))
      res.writeHead(204);res.end();return
    }
    if(part==='shell'){
      let body=editor
      if(k==='siblings') body=seed%2?audit+editor:editor+audit
      if(k==='late-blade') body=`<button onclick="this.disabled=true;setTimeout(()=>slot.innerHTML=template.innerHTML,${delay})">Configure</button><template id=template>${editor}</template><div id=slot></div>`
      if(k==='scroll-container') body='<div style="height:310px;overflow:auto"><div style="height:1110px">Resources</div>'+editor+'</div>'
      if(k==='shadow-owner') body='<div id=host></div><template id=t>'+editor+'</template><script>host.attachShadow({mode:"open"}).innerHTML=t.innerHTML</script>'
      if(k==='temporary-mask') body+=`<div id=mask class=cover onclick="log('wrong')">Updating</div><script>onload=()=>setTimeout(()=>mask.remove(),${delay+100})</script>`
      if(['remote-nested','remote-wrapper','scaled-chain','three-blades'].includes(k)){
        body=frame('workspace','workspace',k==='remote-wrapper'?foreign:base,'style="width:760px;height:405px"'+(k==='scaled-chain'?' class=scaled':''))
      }
      if(transitions.includes(k)){
        const far=['replace-remote','reload-remote','remote-to-local'].includes(k)
        body=k==='replace-wrapper'||k==='replace-nested'
          ?frame('workspace','draft-host',foreign,'class=scaled style="width:720px;height:365px"')
          :frame('editor','draft',far?foreign:base)
      }
      html=`<h2>Resource group / ${code}</h2><output id=receipt>Draft</output><section id=panes>${body}</section>
        <script>
        function log(value){navigator.sendBeacon('/${id}/event?value='+encodeURIComponent(value),'')}
        onmessage=({data})=>{
          if(data==='refresh'){
            if(${replace})panes.innerHTML=${JSON.stringify(editor)}
            else panes.querySelector('iframe').src=${JSON.stringify(url('editor',remote?foreign:base))}
            ${trackRefresh ? "log('refresh')" : ''}
            return
          }
          if(data==='review'){
            panes.insertAdjacentHTML('beforeend',${JSON.stringify(frame('review','review'))})
            return
          }
          log(data)
          receipt.textContent=data==='save-${code}'?'Saved ${code}':'Incorrect'
        }
        </script>`
    }else if(part==='draft-host'){
      html=frame('editor','draft',k==='replace-wrapper'?foreign:base)
    }else if(part==='workspace'){
      html='<strong>Workspace</strong>'+ (k==='three-blades'?frame('policy','policy',base,'style="width:600px;height:310px"'):
        k==='remote-nested'?frame('editor','editor',foreign):editor)
    }else if(part==='policy')html=editor
    else if(part==='draft')html=`<button onclick="top.postMessage('refresh','*')">Refresh</button>`
    else if(part==='review')html=`<button onclick="top.postMessage('save-${code}','*')">Approve</button>`
    else if(part==='editor'||part==='audit'){
      const review=k==='sibling-review'||k==='cross-site-review'
      html=`<h3>${part==='audit'?'Archive':'Policy'}</h3>
        <input aria-label="Policy" id=policy>
        <button onclick="top.postMessage(${part==='audit'?"'wrong'":review?"policy.value==='"+code+"'?'review':'wrong'":"'save-'+policy.value"},'*')">${review?'Review':'Save'}</button>
        <button onclick="top.postMessage('wrong','*')">Delete</button>`
    }else{res.writeHead(404);res.end();return}
    res.writeHead(200,{'content-type':'text/html;charset=utf-8','cache-control':'no-store'})
    res.end('<!doctype html>'+css+html)
  }
  return {trial(name,seed){
    const id=String(attempts.size+1)
    const attempt={name,seed,code:'RG'+seed,events:[],url:base+'/'+id+'/shell'}
    attempts.set(id,attempt)
    return attempt
  },close(){server.close();secondary.close()}}
}
