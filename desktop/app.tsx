import React,{Suspense,useState,useId} from 'react'
import {createRoot} from 'react-dom/client'
import {invoke} from '@tauri-apps/api/core'
import {SupportPage,useSupport,supportEdition,useSupportTools} from '../ui/feature'
import {clientNames} from '../ui/assistProtocol'
import {Login} from './Login'
import './base.css'
import type {ThemeChoice} from '../ui/appearance'
const clients=Object.keys(clientNames).map(id=>({id}))
type Snapshot={state:'ready'|'missing'|'unavailable'}
const detectClient=({id}:{id:string})=>invoke<Snapshot>('detect_client',{id})
async function refetch(){
 const data=Object.fromEntries(await Promise.all(clients.map(async c=>[c.id,await detectClient(c)])))
 return {data,isFetching:false,isError:false}
}
function Room({user,email}:{user:string,email:string}){
 const client=useSupport(user)
 const [theme,setTheme]=useState<ThemeChoice>('system')
 const [inventory,update]=useState({data:{},isFetching:true,isError:false})
 React.useEffect(()=>{if(!supportEdition)refetch().then(update).catch(()=>update({data:{},isFetching:false,isError:true}))},[])
 useSupportTools(client,{...inventory,refetch},'0.1.0',!supportEdition,{},p=>p==='support',{
 clients,detectClient,isClientUpdateBusy:()=>false,theme,setTheme:t=>{document.documentElement.className=t;setTheme(t)},
 soundEnabled:()=>localStorage.sound!=='off',setTaskSound:b=>{localStorage.sound=b?'on':'off'}
 })
 return <Suspense fallback={null}><SupportPage client={client} email={email} profile={email} open={url=>void invoke('open_url',{url})}/></Suspense>
}
function App(){
 const [profile,set]=useState<{user:string,email:string}>()
 return <main className="mh-app">{profile?<Room {...profile}/>:<Login done={(user,email)=>set({user,email})}/>}</main>
}
createRoot(document.getElementById('root')!).render(<App/>)
