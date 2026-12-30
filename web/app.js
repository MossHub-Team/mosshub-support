const el=id=>document.getElementById(id)
let room, busy=false, signed=false, previous
function show(s){
  signed=!!s.role
  room=s.room
  const staff=s.role==='staff',active=s.state==='accepted',waiting=s.state==='invited'
  el('login').hidden=signed
  el('exit').hidden=!signed
  el('title').textContent=signed?(staff?'客服工作台':'我的支持'):'技术支持'
  el('status').textContent=!signed?'登录自托管工作台':s.account+' · '+(active?'会话中 · '+s.name:waiting?(staff?'等待 '+s.name+' 确认':s.name+' 邀请你开始文字会话'):(staff?'输入用户账号开始协助':'等待客服邀请'))
  el('invite').hidden=!staff||!!room
  el('end').hidden=!room
  el('end').textContent=waiting?(staff?'撤回':'拒绝'):'结束'
  el('accept').hidden=staff||!waiting
  el('send').hidden=el('feed').hidden=!active
  if(!active)el('send').reset()
  const body=JSON.stringify([room,s.messages])
  if(previous!==body){
    previous=body
    el('feed').replaceChildren(...(s.messages||[]).map(m=>{
      const row=document.createElement('article')
      row.textContent=m.text
      if(m.name===s.account)row.className='mine'
      return row
    }))
    el('feed').scrollTop=el('feed').scrollHeight
  }
}
async function run(action,fields={}){
  if(busy){if(action!=='poll')el('error').textContent='请求处理中，请稍后重试';return}
  busy=true
  try{
    const r=await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...fields}),signal:AbortSignal.timeout(8000)})
    if(!r.ok){
      if(r.status===401)show({})
      if(action!=='poll')el('error').textContent=({401:'请检查账号和密码',403:'没有操作权限',404:'未找到用户',409:'会话状态已变化',429:'请稍后再试'})[r.status]||'请求未完成'
      return
    }
    const s=await r.json()
    el('error').textContent=''
    if(action==='send'||action==='login')el(action).reset()
    show(s)
  }catch{el('error').textContent='连接中断，请核对会话状态后再操作'}
  finally{busy=false}
}
for(const f of document.forms)f.onsubmit=e=>{e.preventDefault();run(f.id,{room,...Object.fromEntries(new FormData(f))})}
for(const action of ['accept','end','exit'])el(action).onclick=()=>run(action==='exit'?'logout':action,{room})
run('poll')
setInterval(()=>{if(signed&&!document.hidden)run('poll')},1500)
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js')