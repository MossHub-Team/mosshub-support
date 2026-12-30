import {createServer} from 'node:http'
import {randomBytes,randomUUID,scryptSync,timingSafeEqual} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {readFileSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'

const dir=process.env.SUPPORT_DATA || join(homedir(),'.support-desk')
mkdirSync(dir,{recursive:true,mode:0o700})
const db=new DatabaseSync(join(dir,'accounts.db'))
db.exec('CREATE TABLE IF NOT EXISTS accounts(name TEXT PRIMARY KEY,role TEXT,salt TEXT,digest BLOB)')
const lookup=db.prepare('SELECT * FROM accounts WHERE name=?')
const key=(p,s)=>scryptSync(p,s,32)
if(process.argv[2]==='add'){
  const [name,role]=process.argv.slice(3)
  if(!/^[a-z0-9_.@+-]{1,96}$/i.test(name)||!['user','staff'].includes(role))
    throw Error('add <name> user|staff')
  const pass=readFileSync(0,'utf8').trimEnd()
  if(pass.length<12 || pass.length>256) throw Error('Use a password of 12–256 characters')
  const salt=randomBytes(16).toString('hex')
  db.prepare('INSERT INTO accounts VALUES (?,?,?,?)').run(name,role,salt,key(pass,salt))
  process.exit(0)
}

const port=Number(process.env.PORT||8080)
const origin=new URL(process.env.SUPPORT_ORIGIN||'http://127.0.0.1:'+port)
if(origin.protocol!=='https:' && !['127.0.0.1','localhost','[::1]'].includes(origin.hostname))
  throw Error('HTTPS required outside localhost')
const sessions=new Map(),rooms=new Map(), failures=new Map()
const cookie=(value,age)=>'desk='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+age+(origin.protocol==='https:'?'; Secure':'')
const check=(ok,code=400)=>{if(!ok)throw Object.assign(Error(),{code})}
function close(room){
  if(room){rooms.delete(room.user);rooms.delete(room.staff)}
}
function expire(){
  const now=Date.now()
  for(const [id,s] of sessions)if(now>=s.until){close(rooms.get(s.name)); sessions.delete(id)}
  for(const r of rooms.values())if(now>=r.until)close(r)
  for(const [id,f] of failures)if(now>=f.until)failures.delete(id)
}
setInterval(expire,30000).unref()
const assets={'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css'],'/manifest.webmanifest':['manifest.webmanifest','application/manifest+json'],'/icon.svg':['icon.svg','image/svg+xml'],'/sw.js':['sw.js','text/javascript'],'/privacy':['privacy.txt','text/plain'],'/terms':['terms.txt','text/plain']}
createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  const send=obj=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(obj))}
  try{
    if(req.method==='GET'&&Object.hasOwn(assets,req.url)){
      const [file,type]=assets[req.url]
      res.setHeader('Content-Type',type+'; charset=utf-8')
      return res.end(readFileSync(new URL('../web/'+file,import.meta.url)))
    }
    check(req.url==='/api'&&req.method==='POST',404)
    check(req.headers.host===origin.host&&(!req.headers.origin||req.headers.origin===origin.origin),403)
    check(req.headers['content-type']==='application/json',415)
    let size=0,parts=[]
    for await(const chunk of req){size+=chunk.length;check(size<=100000,413);parts.push(chunk)}
    let b
    try{b=JSON.parse(Buffer.concat(parts))}catch{check(false)}
    check(b&&typeof b.action==='string')
    expire()
    const id=req.headers.cookie?.match(/(?:^|;\s*)desk=([a-f0-9]{64})(?:;|$)/)?.[1]
    if(b.action==='login'){
      check(typeof b.name==='string'&&b.name.length<=96&&typeof b.password==='string'&&b.password.length<=256)
      const addr=req.socket.remoteAddress
      const f=failures.get(addr)||{n:0,until:Date.now()+60000}
      check(f.n<20,429)
      const row=lookup.get(b.name)
      const digest=key(b.password,row?.salt||'missing')
      if(!row||!timingSafeEqual(digest,row.digest)){f.n++;failures.set(addr,f);check(false,401)}
      for(const [old,s] of sessions)if(s.name===row.name){close(rooms.get(s.name));sessions.delete(old)}
      const token=randomBytes(32).toString('hex')
      sessions.set(token,{name:row.name,role:row.role,until:Date.now()+28800000})
      res.setHeader('Set-Cookie',cookie(token,28800))
      return send({name:row.name,role:row.role})
    }
    const s=sessions.get(id)
    check(s,401)
    const {name,role}=s,staff=role==='staff'
    let r=rooms.get(name)
    if(b.action==='logout'){
      close(r);sessions.delete(id);res.setHeader('Set-Cookie',cookie('',0));return send({})
    }
    if(b.action==='invite'){
      check(staff,403)
      const user=b.email
      check(typeof user==='string'&&lookup.get(user)?.role==='user',404)
      check(!r&&!rooms.has(user),409)
      r={room:randomUUID(),user,staff:name,state:'invited',until:Date.now()+120000,generation:1,messages:[]}
      rooms.set(user,r);rooms.set(name,r)
    }else if(b.action!=='poll'){
      check(r&&r.room===b.room,409)
      if(b.action==='end'){close(r);return send({state:'closed',account:name,role})}
      if(b.action==='accept'){
        check(!staff&&r.state==='invited',403)
        r.state='accepted';r.until=Date.now()+3600000
      }else{
        check(r.state==='accepted',403)
        if(b.action==='send'){
          check(typeof b.text==='string'&&b.text.trim()&&b.text.length<=2000)
          r.messages.push({name,text:b.text})
          if(r.messages.length>100)r.messages.shift()
        }else if(b.action==='restart'){
          check(b.generation===r.generation,409)
          r.generation++;r.offer=r.answer=undefined
        }else if(['offer','answer'].includes(b.action)){
          check(b.generation===r.generation&&typeof b.sdp==='string'&&b.sdp.length<=80000)
          check(b.action==='offer'?staff&&!r.offer:!staff&&r.offer&&!r.answer,403)
          r[b.action]=b.sdp
        }else check(false)
      }
    }
    const me={role,account:name}
    if(!r)return send({...me,state:'idle'})
    send({...me,state:r.state,room:r.room,generation:r.generation,name:staff?r.user:r.staff,
      messages:r.messages,sdp:staff?r.answer:r.offer,stun:process.env.SUPPORT_STUN||undefined})
  }catch(e){
    res.statusCode=Number.isInteger(e.code)&&e.code>=400&&e.code<=599?e.code:500
    send({error:res.statusCode})
  }
}).listen(port,process.env.BIND||'127.0.0.1',()=>console.log('Support desk listening on '+origin.origin))
