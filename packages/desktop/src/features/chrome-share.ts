import { tabRecorderScript } from "./chrome-tab-recorder.js";
import { pickerThemeCss } from "./chrome-picker-theme.js";
import { chromeControl } from "./chrome-control.js";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { googleSignInHome, siteRoot } from "./browser-webviews/passkeys.js";

// The capture picker runs in Chrome. Neither Chrome's profile nor a debugger
// endpoint is available to the desktop. Control requires a separate toolbar gesture after login.
function picker(
  korean: boolean,
  nonce: string,
  google: boolean,
  launchSite: boolean,
  theme: unknown,
) {
  const t = (ko: string, en: string) => (korean ? ko : en);
  const copy = {
    record: t("녹화 시작", "Start recording"),
    movie: t("탭 동영상", "Tab video"),
    finish: t("녹화 중지", "Stop recording"),
    recording: t(
      "녹화 중 · 저장이 끝날 때까지 이 페이지를 열어 두세요.",
      "Recording · Keep this page open until saving finishes.",
    ),
    saving: t("동영상을 저장하고 있어요.", "Saving video…"),
    saved: t("저장 완료", "Saved"),
    unsupported: t(
      "이 브라우저에서는 탭을 저장할 수 없어요. 네코에서 창 녹화를 사용하세요.",
      "Tab recording is unavailable here. Use window recording in Neko.",
    ),
    saveFailed: t(
      "저장하지 못했어요. 저장 위치와 여유 공간을 확인하세요.",
      "Could not save. Check the destination and available space.",
    ),
    ready: t("연결 전", "Not connected"),
    pending: t("승인 대기", "Awaiting approval"),
    choosing: t("탭 선택 중", "Choosing a tab"),
    starting: t("연결 준비 중", "Preparing"),
    view: t("보기 전용", "View only"),
    control: t("클릭·입력 허용", "Allow clicks and typing"),
    connect: t("제어 준비", "Set up control"),
    cancel: t("연결 취소", "Cancel setup"),
    stop: t("공유 중지", "Stop sharing"),
    ended: t("연결 종료", "Session ended"),
    paused: t("공유 일시 중지", "Sharing paused"),
    sharing: t("공유 중", "Sharing"),
    endedHint: t(
      "다시 연결하려면 Neko Agent에서 새 연결을 시작하세요.",
      "Start a new connection in Neko Agent to try again.",
    ),
    hint: t(
      "이 페이지는 열어 두세요. 로그인한 사이트에서 Neko Agent 확장을 누르고 패널과 코드가 같을 때만 승인하세요. 보기 전용을 선택하려면 연결을 취소하고 새로 시작하세요.",
      "Keep this page open. Click the Neko Agent extension on the signed-in site. Approve only if the code matches the Neko panel. To switch to view only, cancel and start again.",
    ),
    choose: t(
      "Chrome에서 탭 하나를 선택하거나 취소하세요.",
      "Choose one tab in Chrome or cancel the picker.",
    ),
    retry: t(
      "공유되지 않았어요. Chrome 탭 하나를 다시 선택하세요.",
      "Nothing was shared. Try choosing one Chrome tab again.",
    ),
    missing: t(
      "제어하려면 Neko Agent 확장을 설치하거나 켜 주세요. 녹화만 할 때는 확장 없이 ‘탭 선택’을 누르세요.",
      "Install or enable the Neko Agent extension for control. To record without it, choose a tab in View only.",
    ),
    live: t(
      "이 페이지를 열어 두세요. 공유 중지를 누르거나 이 페이지를 닫으면 종료돼요.",
      "Keep this page open. Select Stop sharing or close this page to end sharing.",
    ),
  };
  // Standalone nonce-protected page: mirror app/styles/theme.ts and settings.ts
  // without loading the app bundle, fonts or remote assets in the user's browser.
  return `<!doctype html><html lang="${korean ? "ko" : "en"}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Neko Agent · ${t("브라우저 탭 연결", "Connect a browser tab")}</title>
<style nonce="${nonce}">
:root{${pickerThemeCss(theme)}}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
:lang(ko){word-break:keep-all}
main{max-width:536px;padding:clamp(24px,9vh,96px) 20px 32px;margin:auto}
header,a,.row{display:flex;align-items:center;gap:12px}
header,a{justify-content:space-between;flex-wrap:wrap}
header{font-size:13px;font-weight:600}
#state{display:flex;align-items:center;gap:6px;color:var(--muted);font-weight:500}
#state:before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
#state.live,a:hover,summary:hover{color:var(--link)}
h1{font-size:22px;line-height:1.3;letter-spacing:-.03em;margin:20px 0 6px}
p{margin:0;color:var(--muted)}
a{margin-top:20px;color:inherit;text-decoration:none;border-bottom:1px solid var(--line);padding-bottom:12px}
a span{font-size:13px;color:var(--link);font-weight:600}
#status{margin:12px 0;font-size:13px;color:var(--fg)}
section{background:var(--surface);border:1px solid var(--line);border-radius:8px;margin:20px 0 12px}
.row{padding:16px;color:var(--row)}
.row p{color:var(--description)}
.row:not([hidden])+.row{border-top:1px solid var(--line)}
.row div{flex:1}
svg{width:18px;height:18px;align-self:flex-start;margin-top:2px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linejoin:round}
strong{font-weight:600}
.row p,footer,details{font-size:13px;margin-top:4px}
button{background:var(--bg);color:var(--fg);font:600 13px/1.4 system-ui;border:1px solid var(--line);border-radius:6px;padding:9px 12px;width:132px;cursor:pointer}
#view{background:var(--accent);color:var(--ink);border-color:var(--accent)}
button:enabled:hover{text-decoration:underline;text-underline-offset:3px}
button:disabled,#view:disabled{color:var(--description);background:var(--surface);border-color:var(--line);cursor:default}
button:focus-visible{outline-color:var(--focus)}
:focus-visible{outline:2px solid var(--link);outline-offset:3px}
footer,details{color:var(--muted)}
details{margin-top:20px;border-top:1px solid var(--line);padding-top:12px}
summary{cursor:pointer;font-weight:500;color:var(--fg)}
ol{padding-left:20px;margin-bottom:0}
li+li{margin-top:6px}
@media(max-width:480px){
 .row{display:grid;grid-template-columns:18px minmax(0,1fr);padding:14px}
 button{grid-column:1/-1;width:100%}
}
</style>
<main>
<header>Neko Agent<span id="state" role="status">${copy.starting}</span></header>
<h1>${t("브라우저 탭 연결", "Connect a browser tab")}</h1>
<p id="intro">${t("로그인 후 이 작업공간의 에이전트와 공유할 탭과 권한을 선택하세요.", "After signing in, choose what to share with agents in this workspace.")}</p>
<a id="site" hidden target="_blank" rel="noopener noreferrer"><strong dir="ltr"></strong><span>${t("사이트 열기", "Open site")} ↗</span></a>
<p id="status" role="status"></p>
<section id="options">
<div class="row" id="viewRow">
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M2 12Q12 -4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
<div><strong>${copy.view}</strong><p id="viewInfo">${t("확장 없이 탭을 공유하고 녹화할 수 있어요. 다른 사이트로 이동해도 공유가 계속돼요.", "Share and record a tab without the extension. Sharing continues across sites.")}</p></div>
<button id="view" aria-describedby="viewInfo status" disabled>${t("탭 선택", "Choose tab")}</button>
</div>
<div class="row" id="controlRow">
<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 3L21 10L14 13L11 21Z M14 13L21 20"/></svg>
<div><strong>${copy.control}</strong><p id="controlInfo">${t("화면을 보고 클릭하거나 입력할 수 있어요. 같은 사이트 안에서만 제어할 수 있어요. 주소 앞부분(https://, 도메인, 포트)이 바뀌면 제어가 끝나요.", "Agents can see, click and type. Control stays on this site only. Changing the address prefix (https://), domain or port ends control.")}</p></div>
<button id="control" aria-describedby="controlInfo status" hidden>${copy.connect}</button>
</div>
<div class="row" id="recordRow" hidden>
<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/></svg>
<div><strong>${copy.movie}</strong><p id="recordInfo" role="status">${t("공유한 탭만 소리 없이 녹화해요. 저장할 위치를 선택하세요.", "Record only this shared tab without audio. Choose where to save it.")}</p></div>
<button id="recordButton" aria-describedby="recordInfo" disabled>${copy.record}</button>
</div>
</section>
<footer>${t("사이트 열기는 제어 준비만 시작해요. 확장과 Neko 패널의 코드가 같을 때만 승인하세요. ‘공유 중지’를 누르거나 이 페이지를 닫으면 종료돼요.", "Opening the site only prepares the connection. For control, confirm the extension code matches the Neko panel before approving. Stop sharing or close this page to end.")}</footer>
<details><summary>${t("Chrome 확장 프로그램 설치 안내", "Chrome extension setup")}</summary>
<ol><li>${t("Neko 오른쪽 패널에서 확장 프로그램 폴더를 여세요.", "Open the extension folder from Neko’s right panel.")}</li>
<li>${t("chrome://extensions 에서 개발자 모드를 켜세요.", "Enable Developer mode at chrome://extensions.")}</li>
<li>${t("‘압축해제된 확장 프로그램을 로드합니다’를 눌러 해당 폴더를 선택한 뒤 다시 시도하세요.", "Choose Load unpacked, select the folder and retry.")}</li></ol></details>
</main>
<script nonce="${nonce}">
const token=location.hash.slice(1);
history.replaceState(null,"","/");
const btn=document.querySelector("#view"),msg=document.querySelector("#status"),site=document.querySelector("#site");
const post=(path,body,origin,frameId)=>fetch(path,{method:"POST",headers:{"X-Neko-Share":token,...(frameId?{"X-Neko-Frame":frameId}:{}),...(origin?{"X-Neko-Site":origin}:{})},body,cache:"no-store",signal:AbortSignal.timeout(8000)}).then(r=>{if(!r.ok)throw Error();return r});
let track,ended=false;
const copy=${JSON.stringify(copy)};
${tabRecorderScript}
const state=document.querySelector("#state");
function status(title,description=""){
 state.textContent=title;
 state.classList.toggle("live",title===copy.sharing);
 msg.textContent=description;
}
function showSession(connected,origin){
 document.querySelector("#options").hidden=false;
 site.hidden=true;
 const intro=document.querySelector("#intro");
 intro.hidden=!connected;
 if(connected)intro.textContent=new URL(origin).host;
 document.querySelector("details").hidden=true;
 document.querySelector("footer").hidden=true;
 document.querySelector(connected?"#viewRow":"#controlRow").hidden=true;
 if(connected){
   control.replaceWith(btn);
   btn.setAttribute("aria-describedby","controlInfo status");
 }
 status(copy.sharing,copy.live);
}
const update=${JSON.stringify(korean ? "기존 확장이 실행 중이에요. 브라우저 확장 프로그램 관리에서 Neko Agent를 새로고침한 뒤 여기서 다시 연결하세요." : "Reload Neko Agent in your browser’s extensions manager, then reconnect here.")};
const busy=${JSON.stringify(korean ? "다른 탭의 연결 설정을 마친 뒤 다시 시도하세요." : "Finish pairing the other tab first, then retry.")};
let port,keepAlive,seq=0,expectedSite=null;
const calls=new Map(),reconnect=crypto.randomUUID();
let restoring=false;
function restorePort(){
 if(ended||restoring)return;
 restoring=true;recordingReady(false);
 status(copy.paused,copy.live);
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
    if(data.resumed){clearTimeout(timeout);restoring=false;status(copy.sharing,copy.live);return}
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
 control.disabled=true;btn.disabled=true;status(copy.starting,copy.hint);
 try{port=chrome.runtime.connect("bcaiilbiflfcaemfffajbbhcpjpifhec",{name:"neko-tab-v1"});}catch{return missing()}
 const active=port;
 let ready=false;
 port.onDisconnect.addListener(()=>{
   const failure=chrome.runtime.lastError;
   if(port!==active)return;
   if(ready&&track?.readyState==="live")return restorePort();
   if(ready)stop();else missing(failure?copy.missing:update);
 });
 port.onMessage.addListener(async data=>{
 try{
 if(port!==active||ended)return;
 if(data.busy)return missing(busy);
 if(data.retry){status(copy.pending,copy.hint);return}
 if(data.ready){
 if(data.protocol!==2)return missing(update);
 if(ready)return;
 ready=true;
 keepAlive=setInterval(()=>{if(port===active)try{active.postMessage({keepAlive:true})}catch{stop()}},20000);
 btn.disabled=true;control.disabled=false;control.textContent=copy.cancel;
 document.querySelector("footer").hidden=true;
 status(copy.pending,copy.hint);
 }else if(data.stream){
 if(!ready)return stop();
 clearInterval(keepAlive);
 const stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{mandatory:{chromeMediaSource:"tab",chromeMediaSourceId:data.stream,maxFrameRate:5}}});
 if(ended){stream.getTracks().forEach(t=>t.stop());return}
 try{await post("/control",undefined,data.origin);await display(stream,true,data.origin)}finally{stream.getTracks().forEach(t=>t.stop())}
 }else calls.get(data.seq)?.(data.result)
 }catch{stop()}
 });
 port.postMessage({code:token.slice(0,6),site:expectedSite,reconnect});
};
function missing(reason=copy.missing){
 if(ended)return;
 if(reason!==busy)document.querySelector("details").open=true;
 const previous=port;port=null;clearInterval(keepAlive);
 try{previous?.disconnect()}catch{}
 btn.disabled=false;control.disabled=false;control.textContent=copy.connect;document.querySelector("footer").hidden=false;status(copy.ready,reason);
}

function stop(){
 if(ended)return;
 ended=true;recordingReady(false);
 document.querySelector("#controlRow").hidden=true;
 document.querySelector("#viewRow").hidden=true;
 clearInterval(keepAlive);track?.stop();try{port?.disconnect()}catch{}control.disabled=true;btn.disabled=true;site.hidden=true;document.querySelector("#options").hidden=recordRow.hidden;
 for(const el of document.querySelectorAll("#intro,footer,details"))el.hidden=true;
 status(copy.ended,copy.endedHint);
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
 status(copy.ready);
 if(root||${google}){
 site.href=root||"${googleSignInHome}";
 site.hidden=false;
 site.querySelector("strong").textContent=new URL(site.href).host;
 if(!root)msg.textContent=${JSON.stringify(korean ? "Google 로그인 후 원하는 사이트에서 Neko Agent 확장을 누르세요." : "After Google sign-in, open the site you want and click the Neko Agent extension.")};
 }
 btn.disabled=false;
 if(!window.chrome?.runtime?.connect)missing();
 if(root && ${launchSite}) control.click();
}).catch(stop);
btn.onclick=async()=>{
 if(track)return stop();
 btn.disabled=true;control.disabled=true;status(copy.choosing,copy.choose);
 try{
 // Set the policy before the picker opens, without losing the user gesture.
 let controller;
 if(typeof window.CaptureController==="function"){
  const candidate=new window.CaptureController();
  if(typeof candidate.setFocusBehavior==="function"){
   try{candidate.setFocusBehavior("no-focus-change")}
   catch{candidate.setFocusBehavior("focus-capturing-application")}
   controller=candidate;
  }
 }
 const stream=await navigator.mediaDevices.getDisplayMedia({...(controller?{controller}:{}),video:{displaySurface:"browser",frameRate:{max:2}},audio:false,selfBrowserSurface:"exclude",monitorTypeSurfaces:"exclude",surfaceSwitching:"exclude"});
 await display(stream,false);
 }catch{if(track)stop();else if(!ended){btn.disabled=false;control.disabled=false;status(copy.ready,copy.retry)}}
};
async function display(stream,connected,origin){
 if(ended){stream.getTracks().forEach(t=>t.stop());return}
 track=stream.getVideoTracks()[0];
 if(ended||!connected&&track.getSettings().displaySurface!=="browser"){track.stop();track=null;throw Error()}
 track.onended=stop;
 track.onmute=()=>recordingReady(false);
 const video=document.createElement("video");video.muted=true;video.srcObject=stream;await video.play();
 if(ended)return;
 const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
 control.hidden=true;btn.disabled=false;btn.textContent=copy.stop;showSession(connected,origin);
 let pausedAt=0,activeUntil=0,previous="",lastFull=0,failures=0;
 async function pause(){
   recordingReady(false);
   previous="";
   if(!pausedAt){status(copy.paused,copy.live);await post("/pause");pausedAt=Date.now()}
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
 if(pausedAt)status(copy.sharing,copy.live);
 pausedAt=0;
 // Only reuse pixels that were acknowledged for this document. Refresh
 // the hit targets even when the image does not need to cross the bridge.
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await frame.arrayBuffer()))).join(".");
 const signature=String(before?.epoch)+":"+digest;
 const same=previous===signature && Date.now()-lastFull<4000;
 if(ended)break;
 const response=await post(same?"/same":"/frame",same?undefined:frame,undefined,before?.frameId);
 if(!ended&&!restoring&&!track.muted&&!canRecord&&recordRow){
   offerRecording();
 }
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
  theme?: unknown,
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
      res.end(picker(korean, nonce, url === googleSignInHome, launchSite, theme));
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
