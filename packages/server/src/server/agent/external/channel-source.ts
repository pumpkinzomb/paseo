// Self-contained stdio entrypoint for external Node hosts. No imports from an
// Electron bundle, access tokens or project working directory are needed.
export const channelSource = String.raw`import { DatabaseSync } from "node:sqlite";
import {createInterface} from "node:readline";
import {watch} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const root=fileURLToPath(new URL(".",import.meta.url));
const target=process.argv[2];
if(!/^[a-f0-9-]{36}$/.test(target))process.exit(2);
const db=new DatabaseSync(join(root,"mailbox.sqlite"),{open:true});
db.exec("PRAGMA busy_timeout=1500");
const valid=()=>db.prepare("SELECT 1 FROM targets WHERE id=? AND provider='claude-code'").get(target);
if(!valid())process.exit(2);
const write=(o)=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...o})+"\n");
let ready=false;
function drain(){
 if(!ready)return;
 if(!valid())process.exit(0);
 const row=db.prepare("UPDATE messages SET state='accepted' WHERE target=? AND state='queued' AND created>? RETURNING id,text").get(target,Date.now()-3600000);
 if(row)write({method:"notifications/claude/channel",params:{content:row.text,meta:{request_id:row.id}}});
}
const watcher=watch(join(root,target),()=>drain());
const lines=createInterface({input:process.stdin});
lines.on("close",()=>{watcher.close();db.close()});
lines.on("line",line=>{
 let msg;
 try{msg=JSON.parse(line)}catch{return}
 const {id,method,params}=msg;
 if(method==="notifications/initialized"){ready=true;drain();return}
 if(id==null)return;
 const respond=result=>write({id,result});
 if(method==="initialize")return respond({protocolVersion:params.protocolVersion,serverInfo:{name:"neko",version:"1.0.0"},capabilities:{tools:{},experimental:{"claude/channel":{}}},instructions:"Messages from Neko arrive as channel events. Report results with neko_reply using the request_id. Do not forward them to another agent."});
 if(method==="ping")return respond({});
 if(method==="tools/list")return respond({tools:[{name:"neko_reply",description:"Reply once to the requesting Neko coordinator",inputSchema:{type:"object",required:["request_id","text"],properties:{request_id:{type:"string"},text:{type:"string",maxLength:8000}}}}]});
 if(method==="tools/call" && params?.name==="neko_reply" && ready){
 const {request_id,text}=params.arguments??{};
 const ok=typeof request_id==="string" && typeof text==="string" && text.trim() && text.length<=8000 && valid() && db.prepare("UPDATE messages SET reply=?,state='answered' WHERE target=? AND id=? AND state='accepted'").run(text.trim(),target,request_id).changes;
 return respond({isError:!ok,content:[{type:"text",text:ok?"Reply stored":"No matching pending request"}]});
 }
 write({id,error:{code:-32601,message:"Unsupported method"}});
});
`;
