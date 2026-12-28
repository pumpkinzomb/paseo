import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { siteRoot } from "./browser-webviews/passkeys.js";

// The capture picker runs in Chrome. Neither Chrome's profile nor a debugger
// endpoint is available to the desktop. Only the selected video track is sent.
function picker(korean: boolean, nonce: string) {
  const labels = korean
    ? [
        "Chrome 탭 공유",
        "먼저 Chrome에서 로그인을 마치세요. 선택한 탭의 화면은 이 작업공간의 에이전트도 볼 수 있어요. 다른 사이트로 이동해도 공유가 계속돼요.",
        "사이트 열기",
        "탭 선택",
        "공유 중지",
        "Chrome 탭 하나를 선택하세요.",
        "공유 중 · 이 페이지를 열어 두세요.",
        "공유가 종료됐어요.",
      ]
    : [
        "Share a Chrome tab",
        "Sign in first. Agents in this workspace can see the selected tab, including pages you navigate to while sharing.",
        "Open site",
        "Choose tab",
        "Stop sharing",
        "Select a single Chrome tab.",
        "Sharing · Keep this page open.",
        "Sharing ended.",
      ];
  return `<!doctype html><meta charset="utf-8"><title>Neko Agent · Chrome</title>
<style nonce="${nonce}">:root{color-scheme:light dark;font:16px/1.6 system-ui}main{max-width:450px;margin:15vh auto;padding:24px}p,small{opacity:.75}button,a{display:inline-block;font:inherit;text-decoration:none;border:0;border-radius:24px;padding:9px 18px;color:Canvas;background:CanvasText;cursor:pointer}a{background:transparent;color:CanvasText;border:1px solid GrayText;margin-right:8px}[hidden]{display:none}</style>
<main><small>Neko Agent</small><h2>${labels[0]}</h2><p>${labels[1]}</p><a id="site" hidden target="_blank" rel="noopener noreferrer">${labels[2]}</a><button disabled>${labels[3]}</button><p id="status" role="status"></p></main>
<script nonce="${nonce}">
const token=location.hash.slice(1);
history.replaceState(null,"","/");
const btn=document.querySelector("button"),msg=document.querySelector("#status"),site=document.querySelector("#site");
const post=(path,body)=>fetch(path,{method:"POST",headers:{"X-Neko-Share":token},body,cache:"no-store",signal:AbortSignal.timeout(8000)}).then(r=>{if(!r.ok)throw Error();return r});
let track,ended=false;
function stop(){
 if(ended)return;
 ended=true;track?.stop();btn.disabled=true;msg.textContent="${labels[7]}";
 post("/stop").catch(()=>{});
}
window.addEventListener("pagehide",stop);
post("/start").then(r=>r.text()).then(root=>{
 if(root){site.href=root;site.hidden=false;site.textContent=new URL(root).hostname+" ↗"}
 btn.disabled=false;
}).catch(stop);
btn.onclick=async()=>{
 if(track)return stop();
 btn.disabled=true;
 try{
 const stream=await navigator.mediaDevices.getDisplayMedia({video:{displaySurface:"browser",frameRate:{max:2}},audio:false,selfBrowserSurface:"exclude",monitorTypeSurfaces:"exclude",surfaceSwitching:"exclude"});
 track=stream.getVideoTracks()[0];
 if(ended||track.getSettings().displaySurface!=="browser"){track.stop();track=null;throw Error()}
 track.onended=stop;
 const video=document.createElement("video");video.muted=true;video.srcObject=stream;await video.play();
 const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
 btn.disabled=false;btn.textContent="${labels[4]}";msg.textContent="${labels[6]}";
 while(!ended&&track.readyState==="live"){
 if(track.muted||!video.videoWidth||!video.videoHeight)break;
 const scale=Math.min(1,1440/video.videoWidth,1080/video.videoHeight);
 canvas.width=Math.max(1,Math.round(video.videoWidth*scale));canvas.height=Math.max(1,Math.round(video.videoHeight*scale));
 ctx.drawImage(video,0,0,canvas.width,canvas.height);
 const frame=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));
 if(ended||!frame)break;
 await post("/frame",frame);
 await new Promise(resolve=>setTimeout(resolve,900));
 }
 stop();
 }catch{if(track)stop();else if(!ended){btn.disabled=false;msg.textContent="${labels[5]}"}}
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

interface Share {
  stop: () => void;
  frame: () => Awaited<ReturnType<typeof receive>>;
}
const shares = new WeakMap<object, Share>();
export const chromeShare = (guest: object) => shares.get(guest);
export async function startChromeShare(
  guest: object,
  url: string,
  korean: boolean,
  open: (url: string) => Promise<void>,
) {
  if (shares.has(guest)) return;
  const root = siteRoot(url);
  const key = randomBytes(32).toString("hex");
  let host = "",
    claimed = false;
  let latest: Awaited<ReturnType<typeof receive>>;
  let received = 0;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const reject = () => {
      res.writeHead(403);
      res.end();
    };
    if (req.headers.host !== host || shares.get(guest) !== share) return reject();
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
      res.end(picker(korean, nonce));
      return;
    }
    if (
      req.method !== "POST" ||
      req.headers.origin !== "http://" + host ||
      req.headers["x-neko-share"] !== key
    )
      return reject();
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
    if (!claimed || req.url !== "/frame" || req.headers["content-type"] !== "image/png")
      return reject();
    void receive(req)
      .then((frame) => {
        if (!frame || shares.get(guest) !== share) return reject();
        latest = frame;
        received = Date.now();
        clearTimeout(timer);
        timer = setTimeout(share.stop, 15000);
        return res.end();
      })
      .catch(reject);
  });
  const share: Share = {
    frame: () => (Date.now() - received < 5000 ? latest : undefined),
    stop: () => {
      if (shares.get(guest) !== share) return;
      shares.delete(guest);
      clearTimeout(timer);
      latest = undefined;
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
    await open("http://" + host + "/#" + key);
  } catch (error) {
    share.stop();
    throw error;
  }
}
