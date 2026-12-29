import { chromeControl } from "./chrome-control.js";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { googleSignInHome, siteRoot } from "./browser-webviews/passkeys.js";

// The capture picker runs in Chrome. Neither Chrome's profile nor a debugger
// endpoint is available to the desktop. Control requires a separate toolbar gesture after login.
function picker(korean: boolean, nonce: string, google: boolean, launchSite: boolean) {
  const labels = korean
    ? [
        "브라우저 탭 연결",
        "로그인을 마친 뒤 탭을 선택하세요. 이 작업공간의 에이전트에 화면이 공유돼요. 보기 전용 공유는 다른 사이트로 이동해도 계속돼요. 탭 제어는 같은 출처에서만 유지돼요.",
        "사이트 열기",
        "보기 전용 탭 선택",
        "공유 중지",
        "탭 하나를 선택하세요.",
        "공유 중 · 이 페이지를 열어 두세요.",
        "공유가 종료됐어요.",
      ]
    : [
        "Connect a browser tab",
        "Sign in first. Workspace agents will see the tab. View-only sharing continues across sites. Control ends when the origin changes.",
        "Open site",
        "Choose view-only tab",
        "Stop sharing",
        "Select a single tab.",
        "Sharing · Keep this page open.",
        "Sharing ended.",
      ];
  return `<!doctype html><meta charset="utf-8"><title>Neko Agent · Browser</title>
<style nonce="${nonce}">:root{color-scheme:light dark;font:16px/1.6 system-ui}main{max-width:480px;margin:clamp(32px,12vh,160px) auto;padding:24px}h2{letter-spacing:-.04em;margin:8px 0}button:disabled{opacity:.55;cursor:default}button:hover:enabled,a:hover{opacity:.84}#status{font-size:14px;overflow-wrap:anywhere}p,small{opacity:.75}button,a{display:inline-block;font:inherit;text-decoration:none;border:0;border-radius:24px;padding:9px 18px;color:Canvas;background:CanvasText;cursor:pointer}a{background:transparent;color:CanvasText;border:1px solid GrayText;margin-right:8px}[hidden]{display:none}</style>
<main><small>Neko Agent</small><h2>${labels[0]}</h2><p>${labels[1]}</p><a id="site" hidden target="_blank" rel="noopener noreferrer">${labels[2]}</a><button disabled>${labels[3]}</button><p><button id="control" hidden>${korean ? "로그인한 탭 연결" : "Connect signed-in tab"}</button></p><small id="notice" hidden>${korean ? "사이트를 열면 연결 준비가 시작돼요. 로그인 후 사이트에서 Neko Agent 확장을 누르고 코드를 확인하면 에이전트가 화면을 보고 클릭하거나 입력할 수 있어요." : "Opening the site prepares the connection. After sign-in, click the Neko Agent extension there and verify the code to allow viewing, clicks and input."}</small><p id="status" role="status"></p></main>
<script nonce="${nonce}">
const token=location.hash.slice(1);
history.replaceState(null,"","/");
const btn=document.querySelector("button"),msg=document.querySelector("#status"),site=document.querySelector("#site");
const post=(path,body,origin,frameId)=>fetch(path,{method:"POST",headers:{"X-Neko-Share":token,...(frameId?{"X-Neko-Frame":frameId}:{}),...(origin?{"X-Neko-Site":origin}:{})},body,cache:"no-store",signal:AbortSignal.timeout(8000)}).then(r=>{if(!r.ok)throw Error();return r});
let track,ended=false;
const labels=${JSON.stringify(labels)};
const hint=${JSON.stringify(korean ? "로그인을 마친 사이트에서 Neko Agent 확장을 누르세요. 이 탭은 열어 두세요." : "After sign-in, click the Neko Agent extension on the site tab. Leave this tab open.")};
const install=${JSON.stringify(korean ? "네코 오른쪽 패널의 확장 프로그램 폴더를 열고 chrome://extensions에서 개발자 모드 → 압축해제된 확장 프로그램 로드로 추가하세요." : "Open the extension folder from Neko. In chrome://extensions enable Developer mode and choose Load unpacked.")};
const update=${JSON.stringify(korean ? "기존 확장이 실행 중이에요. 브라우저 확장 프로그램 관리에서 Neko Agent를 새로고침한 뒤 여기서 다시 연결하세요." : "Reload Neko Agent in your browser’s extensions manager, then reconnect here.")};
const busy=${JSON.stringify(korean ? "다른 탭의 연결 설정을 마친 뒤 다시 시도하세요." : "Finish pairing the other tab first, then retry.")};
let port,keepAlive,seq=0,expectedSite=null;
const calls=new Map(),reconnect=crypto.randomUUID();
let restoring=false;
function restorePort(){
 if(ended||restoring)return;
 restoring=true;
 for(const resolve of calls.values())resolve({error:true});
 post("/pause").catch(()=>{});
 setTimeout(()=>{
  if(ended||track?.readyState!=="live")return stop();
  try{
   const next=chrome.runtime.connect("bcaiilbiflfcaemfffajbbhcpjpifhec",{name:"neko-resume:"+reconnect});
   port=next;
   const timeout=setTimeout(stop,3000);
   next.onDisconnect.addListener(()=>{
    clearTimeout(timeout);
    if(ended||port!==next)return;
    if(restoring)stop();else restorePort();
   });
   next.onMessage.addListener(data=>{
    if(ended||port!==next)return;
    if(data.resumed){clearTimeout(timeout);restoring=false;return}
    if(!restoring)calls.get(data.seq)?.(data.result);
   });
  }catch{stop()}
 },250);
}
const verify=(task,epoch)=>new Promise((resolve,reject)=>{
 if(restoring)return resolve(task?{error:true}:{paused:true});
 const id=++seq;
 const timer=setTimeout(()=>{calls.delete(id);reject(Error())},3000);
 calls.set(id,result=>{clearTimeout(timer);calls.delete(id);resolve(result)});
 port.postMessage({seq:id,task,epoch});
});
const control=document.querySelector("#control");
// Opening the site is also an explicit request to prepare the toolbar.
// No tab content is available until the user approves the target in the extension.
 site.addEventListener("click",()=>{if(!port&&!ended&&!track)control.click()});
control.onclick=()=>{
 if(port)return stop();
 if(!window.chrome?.runtime?.connect)return missing();
 control.disabled=true;btn.disabled=true;
 try{port=chrome.runtime.connect("bcaiilbiflfcaemfffajbbhcpjpifhec",{name:"neko-tab-v1"});}catch{return missing()}
 const active=port;
 let ready=false;
 port.onDisconnect.addListener(()=>{
   const failure=chrome.runtime.lastError;
   if(port!==active)return;
   if(ready&&track?.readyState==="live")return restorePort();
   if(ready)stop();else missing(failure&&expectedSite?install:update+" "+install);
 });
 port.onMessage.addListener(async data=>{
 try{
 if(port!==active||ended)return;
 if(data.busy)return missing(busy);
 if(data.retry){msg.textContent=hint;return}
 if(data.ready){
 if(data.protocol!==2)return missing(update);
 if(ready)return;
 ready=true;
 keepAlive=setInterval(()=>{if(port===active)try{active.postMessage({keepAlive:true})}catch{stop()}},20000);
 btn.disabled=true;control.disabled=false;control.textContent=labels[4];
 msg.textContent=hint;
 }else if(data.stream){
 if(!ready)return stop();
 clearInterval(keepAlive);
 const stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{mandatory:{chromeMediaSource:"tab",chromeMediaSourceId:data.stream,maxFrameRate:5}}});
 if(ended){stream.getTracks().forEach(t=>t.stop());return}
 try{await post("/control",undefined,data.origin);await display(stream,true)}finally{stream.getTracks().forEach(t=>t.stop())}
 }else calls.get(data.seq)?.(data.result)
 }catch{stop()}
 });
 port.postMessage({code:token.slice(0,6),site:expectedSite,reconnect});
};
function missing(reason=install){
 if(ended)return;
 const previous=port;port=null;clearInterval(keepAlive);
 try{previous?.disconnect()}catch{}
 btn.disabled=false;control.disabled=false;msg.textContent=reason;
}

function stop(){
 if(ended)return;
 ended=true;clearInterval(keepAlive);track?.stop();try{port?.disconnect()}catch{}control.disabled=true;btn.disabled=true;msg.textContent="${labels[7]}";
 post("/stop").catch(()=>{});
}
async function watchLifetime(){
 let failures=0;
 while(!ended){
  try{
   const r=await fetch("/lifetime",{method:"POST",headers:{"X-Neko-Share":token},cache:"no-store"});
   if(!r.ok)return stop();
   failures=0;
   await r.text();
   return stop();
  }catch{
   if(++failures>5)return stop();
   await new Promise(resolve=>setTimeout(resolve,150*2**failures));
  }
 }
}
window.addEventListener("pagehide",stop);
post("/start").then(r=>r.text()).then(root=>{
 // A single response stays open until Neko stops the share, even before the first frame.
 void watchLifetime();
 if(root)expectedSite=new URL(root).origin;
 control.hidden=false;
 document.querySelector("#notice").hidden=false;
 if(root||${google}){
 site.href=root||"${googleSignInHome}";
 site.hidden=false;
 site.textContent=new URL(site.href).hostname+" ↗";
 if(!root)msg.textContent=${JSON.stringify(korean ? "Google 로그인 후 원하는 사이트에서 Neko Agent 확장을 누르세요." : "After Google sign-in, open the site you want and click the Neko Agent extension.")};
 }
 btn.disabled=false;
 if(root && ${launchSite}) control.click();
}).catch(stop);
btn.onclick=async()=>{
 if(track)return stop();
 btn.disabled=true;control.disabled=true;
 try{
 const stream=await navigator.mediaDevices.getDisplayMedia({video:{displaySurface:"browser",frameRate:{max:2}},audio:false,selfBrowserSurface:"exclude",monitorTypeSurfaces:"exclude",surfaceSwitching:"exclude"});
 await display(stream,false);
 }catch{if(track)stop();else if(!ended){btn.disabled=false;control.disabled=false;msg.textContent=labels[5]}}
};
async function display(stream,connected){
 if(ended){stream.getTracks().forEach(t=>t.stop());return}
 track=stream.getVideoTracks()[0];
 if(ended||!connected&&track.getSettings().displaySurface!=="browser"){track.stop();track=null;throw Error()}
 track.onended=stop;
 const video=document.createElement("video");video.muted=true;video.srcObject=stream;await video.play();
 const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
 control.hidden=true;btn.disabled=false;btn.textContent="${labels[4]}";msg.textContent="${labels[6]}";
 let pausedAt=0,activeUntil=0,previous="",lastFull=0,failures=0;
 async function pause(){
   previous="";
   if(!pausedAt){await post("/pause");pausedAt=Date.now()}
   if(Date.now()-pausedAt>60000)throw Error();
   await new Promise(resolve=>setTimeout(resolve,300));
 }
 while(!ended&&track.readyState==="live"){
 try{
 const before=connected?await verify(null).catch(()=>({paused:true})):null;
 if(before?.paused||track.muted||!video.videoWidth||!video.videoHeight){await pause();continue}
 if(connected&&!before?.ok)break;

 const scale=Math.min(1,1440/video.videoWidth,1080/video.videoHeight);
 const width=Math.max(1,Math.round(video.videoWidth*scale)),height=Math.max(1,Math.round(video.videoHeight*scale));
 if(canvas.width!==width)canvas.width=width;
 if(canvas.height!==height)canvas.height=height;
 ctx.drawImage(video,0,0,canvas.width,canvas.height);
 const frame=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
 if(ended||!frame)break;
 if(connected){
   const after=await verify(null).catch(()=>null);
   if(!after?.ok||before.epoch!==after.epoch){await pause();continue}
 }
 pausedAt=0;
 // Only reuse pixels that were acknowledged for this document. Refresh
 // the hit targets even when the image does not need to cross the bridge.
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await frame.arrayBuffer()))).join(".");
 const signature=String(before?.epoch)+":"+digest;
 const same=previous===signature && Date.now()-lastFull<4000;
 if(ended)break;
 const response=await post(same?"/same":"/frame",same?undefined:frame,undefined,before?.frameId);
 if(!same)lastFull=Date.now();
 previous=signature;
 failures=0;
 if(connected){
  const job=await response.json();
  if(job && !ended && job.deadline>Date.now()){
   activeUntil=Date.now()+3000;
   const result=await verify(job.task,before.epoch).catch(()=>({error:true}));
   if(!restoring && Date.now()<job.deadline)await post("/result",JSON.stringify({id:job.id,result}));
  }
 }
 await new Promise(resolve=>setTimeout(resolve,Date.now()<activeUntil?200:same?850:450));
 }catch{
   previous="";
   if(ended||++failures>4)break;
   await new Promise(resolve=>setTimeout(resolve,150*2**failures));
 }
 }
 stop();

};
</script>`;
}

function frameSize(png: Buffer) {
  if (
    png.length < 33 ||
    png.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    png.toString("ascii", 12, 16) !== "IHDR"
  )
    return;
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20);
  if (width > 0 && height > 0 && width <= 1440 && height <= 1080) return { width, height };
  return undefined;
}
async function receive(req: IncomingMessage) {
  const limit = 7 * 1024 * 1024;
  const length = Number(req.headers["content-length"]);
  if (!Number.isSafeInteger(length) || length < 33 || length > limit) return;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > length) return;
    chunks.push(chunk);
  }
  if (size !== length) return;
  const png = Buffer.concat(chunks);
  const dimensions = frameSize(png);
  if (dimensions) return { ...dimensions, dataBase64: png.toString("base64") };
  return undefined;
}

export interface Share {
  code: string;
  revision?: string;
  frameId?: string;
  browserName?: string;
  paused?: boolean;
  requestedSite?: string;
  connectedSite?: string;
  control?: ReturnType<typeof chromeControl>;
  stop: () => void;
  frame: () => Awaited<ReturnType<typeof receive>>;
}
// A launched tab owns an empty mirror. After disconnecting, never present
// the mirror's blank document as a successful read of the Chrome page.
const launched = new WeakSet<object>();
export function automationChromeShare(guest: { getURL: () => string }) {
  const share = chromeShare(guest);
  if (share || !launched.has(guest)) return share;
  if (guest.getURL() === "about:blank") return { disconnected: true, frame: () => undefined };
  launched.delete(guest);
  return undefined;
}
const shares = new WeakMap<object, Share>();
export const chromeShare = (guest: object) => shares.get(guest);
export async function startChromeShare(
  guest: object,
  url: string,
  korean: boolean,
  open: (url: string, destination?: string) => Promise<void>,
  launchSite = false,
) {
  if (shares.has(guest)) return;
  const root = siteRoot(url);
  if (launchSite && !root) throw Error("Chrome launch requires a public HTTPS site");
  const key = randomBytes(32).toString("hex");
  let host = "",
    claimed = false;
  let latest: Awaited<ReturnType<typeof receive>>;
  let received = 0;
  function canConnect(req: IncomingMessage) {
    if (received || share.control) return;
    const origin = req.headers["x-neko-site"];
    if (origin === undefined) return root;
    if (typeof origin !== "string") return;
    const selected = siteRoot(origin);
    if (!selected || selected !== origin + "/" || (root && root !== selected)) return;
    return selected;
  }
  function authorizedPost(req: IncomingMessage) {
    return (
      req.method === "POST" &&
      req.headers.origin === "http://" + host &&
      req.headers["x-neko-share"] === key
    );
  }
  function servePicker(req: IncomingMessage, res: ServerResponse) {
    if (req.url === "/" && req.method === "GET" && !claimed) {
      const nonce = randomBytes(20).toString("hex");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; connect-src 'self'; media-src blob:; script-src 'nonce-" +
          nonce +
          "'; style-src 'nonce-" +
          nonce +
          "'",
      );
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      res.end(picker(korean, nonce, url === googleSignInHome, launchSite));
      return true;
    }
    return false;
  }
  let lifetime: ServerResponse | undefined;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const reject = () => {
      res.writeHead(403);
      res.end();
    };
    if (req.headers.host !== host || shares.get(guest) !== share) return reject();
    if (servePicker(req, res)) return;
    if (!authorizedPost(req)) return reject();
    if (!claimed && req.url === "/start") {
      claimed = true;
      res.end(root ?? "");
      return;
    }
    if (req.url === "/stop") {
      res.end();
      share.stop();
      return;
    }
    if (!claimed) return reject();
    if (req.url === "/lifetime") {
      if (lifetime) return reject();
      lifetime = res;
      res.once("close", () => {
        if (lifetime === res) lifetime = undefined;
      });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.flushHeaders();
      return;
    }
    if (req.url === "/control") {
      const site = canConnect(req);
      if (!site) return reject();
      share.control = chromeControl(site);
      share.connectedSite = site;
      res.end();
      return;
    }
    if (req.url === "/pause") {
      latest = undefined;
      share.paused = true;
      share.control?.pause();
      clearTimeout(timer);
      timer = setTimeout(share.stop, 65000);
      res.end();
      return;
    }
    if (req.url === "/result" && share.control) {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        if (body.length + chunk.length > 150000) req.destroy();
        else body += chunk;
      });
      req.on("end", () => {
        try {
          const { id, result } = JSON.parse(body);
          if (shares.get(guest) === share && share.control?.reply(id, result)) {
            res.end();
            return;
          }
        } catch {
          /* malformed or expired */
        }
        reject();
      });
      return;
    }
    receiveFrame(req, res, reject);
  });
  function receiveFrame(req: IncomingMessage, res: ServerResponse, reject: () => void) {
    if (req.url === "/same") {
      if (!latest || Date.now() - received >= 5000) return reject();
      return publish(req, res);
    }
    if (req.url !== "/frame" || req.headers["content-type"] !== "image/png") return reject();
    void receive(req)
      .then((frame) => {
        if (!frame || shares.get(guest) !== share) return reject();
        latest = frame;
        share.revision = randomBytes(12).toString("hex");
        return publish(req, res);
      })
      .catch(reject);
  }
  function publish(req: IncomingMessage, res: ServerResponse) {
    const marker = req.headers["x-neko-frame"];
    share.frameId =
      share.control && typeof marker === "string" && /^[a-f0-9-]{36}$/.test(marker)
        ? marker
        : undefined;
    share.paused = false;
    received = Date.now();
    clearTimeout(timer);
    timer = setTimeout(share.stop, 15000);
    return res.end(share.control ? JSON.stringify(share.control.take() ?? null) : undefined);
  }
  const share: Share = {
    code: key.slice(0, 6),
    requestedSite: root,
    frame: () => (Date.now() - received < 5000 ? latest : undefined),
    stop: () => {
      if (shares.get(guest) !== share) return;
      share.control?.stop();
      shares.delete(guest);
      clearTimeout(timer);
      latest = undefined;
      lifetime?.end();
      server.close();
      server.closeAllConnections();
    },
  };
  shares.set(guest, share);
  let timer = setTimeout(share.stop, 5 * 60_000);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("Chrome connection unavailable");
    host = "127.0.0.1:" + addr.port;
    const pickerUrl = "http://" + host + "/#" + key;
    if (launchSite) {
      launched.add(guest);
      await open(pickerUrl, root);
    } else await open(pickerUrl);
  } catch (error) {
    share.stop();
    throw error;
  }
}
