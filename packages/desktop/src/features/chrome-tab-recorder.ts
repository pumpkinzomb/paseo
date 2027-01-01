// Embedded in the local Chrome picker under its one-time CSP nonce.
// The destination stays in Chrome. Never send movie bytes or filesystem handles over IPC.
export const tabRecorderScript = String.raw`
const recordRow=document.querySelector("#recordRow");
const recordButton=document.querySelector("#recordButton");
const recordInfo=document.querySelector("#recordInfo");
let movie=null, choosingFile=false, canRecord=false;
function guardMovie(event){
 if(movie||choosingFile){event.preventDefault();event.returnValue=true}
}
function recordingReady(ready){
 canRecord=ready;
 if(!ready)finishRecording();
 recordButton.disabled=!!movie?.finishing||choosingFile||!ready||ended;
}
function finishRecording(){
 const current=movie;
 if(!current||current.finishing)return;
 current.finishing=true;
 recordButton.disabled=true;
 recordInfo.textContent=copy.saving;
 if(current.encoder.state!=="inactive")current.encoder.stop();
}
function offerRecording(){
 recordRow.hidden=false;
 if(!window.showSaveFilePicker||!window.MediaRecorder){
   recordInfo.textContent=copy.unsupported;return;
 }
 recordingReady(true);
}
recordButton.onclick=async()=>{
 if(movie)return finishRecording();
 if(choosingFile||!canRecord||ended||track?.readyState!=="live"||track.muted)return;
 const source=track;
 const mime=["video/mp4;codecs=avc1.42E01F","video/webm;codecs=vp8","video/webm"].find(type=>MediaRecorder.isTypeSupported(type));
 if(!mime){recordInfo.textContent=copy.unsupported;return}
 const type=mime.split(";")[0],ext="."+type.split("/")[1];
 let writer,recordTrack;
 choosingFile=true;
 recordButton.disabled=true;
 window.addEventListener("beforeunload",guardMovie);
 try{
  const file=await window.showSaveFilePicker({
   suggestedName:"Neko-tab-"+Date.now()+ext,
   types:[{description:copy.movie,accept:{[type]:[ext]}}],excludeAcceptAllOption:true
  });
  if(!file.name.toLowerCase().endsWith(ext))throw Error();
  writer=await file.createWritable();
  // Keep the encoder geometry stable from the first sample. Changing constraints
  // on a live recorder can leave an MP4 with incompatible H.264 parameter sets.
  recordTrack=source.clone();
  const {width,height}=source.getSettings();
  const size=width&&height?{width:{exact:width},height:{exact:height}}:{};
  await recordTrack.applyConstraints({...size,frameRate:{ideal:24,max:30}});
  const encoder=new MediaRecorder(new MediaStream([recordTrack]),{mimeType:mime,videoBitsPerSecond:4000000});
  const current={encoder,finishing:false,failed:false};
  let writes=Promise.resolve(),bytes=0,pendingBytes=0;
  encoder.ondataavailable=({data})=>{
    if(!data.size||current.failed)return;
    pendingBytes+=data.size;
    if(pendingBytes>32*1024*1024){current.failed=true;finishRecording();return}
    writes=writes.then(async()=>{
      if(!current.failed){await writer.write(data);bytes+=data.size}
      pendingBytes-=data.size;
    }).catch(()=>{current.failed=true;finishRecording()});
  };
  encoder.onerror=()=>{current.failed=true;finishRecording()};
  encoder.onstop=async()=>{
    finishRecording();
    recordTrack.stop();
    await writes;
    try{
      if(current.failed||!bytes)throw Error();
      await writer.close();
      recordInfo.textContent=copy.saved+" · "+file.name;
    }catch{
      await writer.abort().catch(()=>{});
      recordInfo.textContent=copy.saveFailed;
    }finally{
      movie=null;
      window.removeEventListener("beforeunload",guardMovie);
      recordButton.textContent=copy.record;
      recordButton.disabled=ended||!canRecord;
    }
  };
  if(ended||!canRecord||source!==track||source.readyState!=="live"||source.muted)throw Error();
  encoder.start(1000);
  movie=current;

  recordButton.textContent=copy.finish;
  recordInfo.textContent=copy.recording;
 }catch(error){
   recordTrack?.stop();
   if(writer)await writer.abort().catch(()=>{});
   if(error?.name!=="AbortError")recordInfo.textContent=copy.saveFailed;
   window.removeEventListener("beforeunload",guardMovie);
 }finally{
   choosingFile=false;
   recordButton.disabled=ended||!canRecord||!!movie?.finishing;
 }
};
`;
