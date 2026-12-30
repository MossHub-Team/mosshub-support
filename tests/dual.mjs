import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'

test('staff and customer: reject, accept, exchange, revoke', {timeout:30000}, async t=>{
  const env={...process.env,PORT:'18973',BIND:'127.0.0.1',SUPPORT_ORIGIN:'http://127.0.0.1:18973',SUPPORT_DATA:mkdtempSync(join(tmpdir(),'support-test-'))}
  const pass=randomUUID()
  for(const [name,role] of [['alex','staff'],['sam','user'],['lee','user']]){
    assert.equal(spawnSync(process.execPath,['server/main.mjs','add',name,role],{env,input:pass}).status,0)
  }
  const server=spawn(process.execPath,['server/main.mjs'],{env,stdio:['ignore','pipe','inherit']})
  t.after(()=>server.kill())
  await once(server.stdout,'data')
  const url=env.SUPPORT_ORIGIN
  async function login(name){
    const auth=await fetch(url+'/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'login',name,password:pass})})
    assert.equal(auth.status,200)
    const cookie=auth.headers.get('set-cookie').split(';')[0]
    return async(action,fields={},expected=200)=>{
      const r=await fetch(url+'/api',{method:'POST',headers:{'Content-Type':'application/json',cookie},body:JSON.stringify({action,...fields})})
      assert.equal(r.status,expected,action)
      return r.json()
    }
  }
  const staff=await login('alex'), user=await login('sam'), outsider=await login('lee')
  await user('invite',{email:'lee',staff:true},403)
  const {room}=await staff('invite',{email:'sam'})
  await outsider('accept',{room},409)
  await staff('send',{room,text:'too early'},403)
  await user('accept',{room})
  await staff('offer',{room,generation:1,sdp:'example'})
  assert.equal((await user('poll')).sdp,'example')
  await user('answer',{room,generation:1,sdp:'reply'})
  assert.equal((await staff('poll')).sdp,'reply')
  await user('end',{room})
  await staff('send',{room,text:'expired'},409)
  if(process.env.CLI_TEST){
    const cli=spawn(process.env.CLI_TEST,['clients/support.py',url,'lee','--password-stdin'],{timeout:8000,stdio:['pipe','pipe','inherit']})
    let transcript=''
    cli.stdout.on('data',chunk=>{transcript+=chunk})
    const exit=once(cli,'close')
    cli.stdin.end(pass+'\n/quit\n')
    assert.equal((await exit)[0],0)
    assert.match(transcript,/user.*invite/)
  }
  if(!process.env.BROWSER_TEST)return
  const {chromium}=await import('playwright')
  const browser=await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const a=await browser.newPage(), b=await browser.newPage({viewport:{width:390,height:820},isMobile:true,hasTouch:true})
  for(const [page,name] of [[a,'alex'],[b,'sam']]){
    await page.goto(url)
    await page.fill('[name=name]',name)
    await page.fill('[name=password]',pass)
    await page.click('#login button')
    await page.waitForSelector('#exit')
  }
  async function invite(){
    await a.fill('[name=email]','sam')
    await a.click('#invite button')
    await b.waitForSelector('#accept')
  }
  await invite()
  await b.click('#end')
  await a.waitForSelector('#invite')
  await invite()
  await b.click('#accept')
  for(const [from,to,msg] of [[a,b,'desktop'],[b,a,'mobile']]){
    await from.fill('textarea',msg)
    await from.click('#send button')
    await to.getByText(msg,{exact:true}).waitFor()
  }
  await b.reload()
  await b.getByText('desktop',{exact:true}).waitFor()
  await a.click('#end')
  await b.waitForSelector('#feed',{state:'hidden'})
})
