// Local isolated deployment only. Generate unique credentials before the first boot.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync,writeFileSync } from "node:fs";
const dir=process.argv[2];
if(!dir)throw Error("Provide a new private directory outside the checkout");
mkdirSync(dir,{mode:0o700});
const password=()=>randomBytes(24).toString("hex");
const secret=password();
const users=["customer","staff"].map(name=>({
 id:randomUUID(),username:name,email:name+"@example.invalid",emailVerified:true,
 firstName:name,lastName:"Demo",enabled:true,
 credentials:[{type:"password",value:password(),temporary:false}]
}));
const realm={realm:"support",enabled:true,sslRequired:"external",loginWithEmailAllowed:true,registrationAllowed:false,bruteForceProtected:true,
 clients:[{clientId:"support-desktop",enabled:true,publicClient:false,secret,
 directAccessGrantsEnabled:true,standardFlowEnabled:false,protocol:"openid-connect"}],users};
const write=(file,data)=>writeFileSync(dir+"/"+file,data,{mode:0o600,flag:"wx"});
write("support-realm.json",JSON.stringify(realm,null,2));
write("lab.env","DB_PASSWORD="+password()+"\nMOBILE_PASSWORD_CLIENT_SECRET="+secret+"\n");
console.log("Local test users are in the private realm file. Do not commit this directory.");
