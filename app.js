// Helpers
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2,"0");
const fmtMMSS = (s) => `${pad2(Math.floor(s/60))}:${pad2(s%60)}`;
const bytesToMB = (b) => (b/(1024*1024)).toFixed(1);
const fmtDate = (iso) => { try { return new Date(iso).toLocaleString("es-PR",{hour12:true}); } catch { return iso; } };

function pickMimeType(){
  if (!window.MediaRecorder) return "";
  const prefs = ["video/mp4;codecs=avc1,mp4a","video/mp4","video/webm;codecs=vp9,opus","video/webm;codecs=vp8,opus","video/webm"];
  for (const t of prefs){ try{ if (MediaRecorder.isTypeSupported(t)) return t; }catch{} }
  return "";
}

// IndexedDB
const DB_NAME="rec_quick_db", DB_VER=1, STORE="videos";
function openDB(){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open(DB_NAME,DB_VER);
    req.onupgradeneeded=()=>{ const db=req.result; if(!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE,{keyPath:"id"}); };
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
}
async function dbPutVideo(blob,type,durationSec){
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,"readwrite");
    const item={id:Date.now(),createdAt:new Date().toISOString(),type,durationSec,size:blob.size,blob};
    tx.objectStore(STORE).put(item);
    tx.oncomplete=()=>resolve(item.id);
    tx.onerror=()=>reject(tx.error);
  });
}
async function dbGetAll(){
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,"readonly");
    const req=tx.objectStore(STORE).getAll();
    req.onsuccess=()=>{ const all=req.result||[]; all.sort((a,b)=>b.id-a.id); resolve(all); };
    req.onerror=()=>reject(req.error);
  });
}
async function dbGetById(id){
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,"readonly");
    const req=tx.objectStore(STORE).get(id);
    req.onsuccess=()=>resolve(req.result||null);
    req.onerror=()=>reject(req.error);
  });
}
async function dbDelete(id){
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,"readwrite");
    tx.objectStore(STORE).delete(id);
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
  });
}
async function dbClearAll(){
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(STORE,"readwrite");
    tx.objectStore(STORE).clear();
    tx.oncomplete=()=>resolve();
    tx.onerror=()=>reject(tx.error);
  });
}

// UI
const btnRec=$("btnRec"), statusText=$("statusText"), timerText=$("timerText"), durationLabel=$("durationLabel");
const liveVideo=$("liveVideo"), progressBar=$("progressBar");
const overlay=$("countdownOverlay"), countdownNum=$("countdownNum"), countdownSub=$("countdownSub");
const settingsModal=$("settingsModal"), btnSettings=$("btnSettings"), btnCloseSettings=$("btnCloseSettings");
const btnSaveSettings=$("btnSaveSettings"), durationInput=$("durationInput"), cameraSelect=$("cameraSelect"), btnClearLocal=$("btnClearLocal");
const videoList=$("videoList"), savedCount=$("savedCount");

// State
const KEY="rec_duration_sec";
const KEY_CAM="rec_camera_facing";
let durationSec=Number(localStorage.getItem(KEY)||10);
let cameraFacing = localStorage.getItem(KEY_CAM) || "environment"; // environment (trasera) / user (frontal)

let stream=null, recorder=null, chunks=[], stopTimeout=null, tickInterval=null, secondsLeft=0, recordedMime="", isBusy=false;

const setStatus=(m)=>statusText.textContent=m;

function syncDurationUI(){
  durationSec=Math.max(1,Math.min(300,Number(durationSec)||10));
  durationLabel.textContent=durationSec;
  durationInput.value=durationSec;
  if (cameraSelect) cameraSelect.value = cameraFacing;
}

function clearTimers(){
  if(stopTimeout){clearTimeout(stopTimeout);stopTimeout=null;}
  if(tickInterval){clearInterval(tickInterval);tickInterval=null;}
}

function stopStream(){
  if (!stream) return;
  try{ stream.getTracks().forEach(t => t.stop()); }catch{}
  stream = null;
  try{ liveVideo.srcObject = null; }catch{}
}

async function ensureCamera(){
  if(stream) return true;
  if(!navigator.mediaDevices?.getUserMedia) return false;

  try{
    stream=await navigator.mediaDevices.getUserMedia({
      video:{ facingMode:{ ideal: cameraFacing } },
      audio:true
    });
    liveVideo.srcObject=stream;
    liveVideo.muted=true;
    liveVideo.playsInline=true;
    await liveVideo.play().catch(()=>{});
    return true;
  }catch(e){
    console.error(e);
    return false;
  }
}

async function restartCamera(){
  stopStream();
  setStatus("Cambiando cámara…");
  const ok = await ensureCamera();
  if (!ok) setStatus("No se pudo cambiar la cámara.");
  else setStatus("Listo.");
}

function setProgress(){
  const pct=durationSec>0?(secondsLeft/durationSec)*100:0;
  progressBar.style.width=`${Math.max(0,Math.min(100,pct))}%`;
}

async function showCountdown(){
  overlay.classList.add("open");
  overlay.setAttribute("aria-hidden","false");
  countdownSub.textContent="Prepárate…";
  for(let n=3;n>=1;n--){ countdownNum.textContent=String(n); await sleep(900); }
  countdownNum.textContent="REC";
  countdownSub.textContent="Grabando…";
  await sleep(350);
  overlay.classList.remove("open");
  overlay.setAttribute("aria-hidden","true");
}

function resetToReady(){
  chunks=[]; recordedMime=""; isBusy=false;
  btnRec.disabled=false; btnRec.textContent="REC";
  timerText.textContent="00:00"; progressBar.style.width="0%";
  setStatus("Listo.");
}

async function startFlow(){
  if(isBusy) return;
  isBusy=true;
  btnRec.disabled=true;

  if(!window.MediaRecorder){
    setStatus("Este navegador no soporta grabación aquí.");
    return resetToReady();
  }

  setStatus("Activando cámara…");
  const ok=await ensureCamera();
  if(!ok){
    setStatus("Permiso denegado o no disponible.");
    return resetToReady();
  }

  await showCountdown();

  chunks=[];
  recordedMime=pickMimeType();
  try{
    recorder = recordedMime ? new MediaRecorder(stream,{mimeType:recordedMime}) : new MediaRecorder(stream);
  }catch(e){
    console.error(e);
    setStatus("No se pudo iniciar la grabación.");
    return resetToReady();
  }

  recorder.ondataavailable=(e)=>{ if(e.data && e.data.size>0) chunks.push(e.data); };
  recorder.onstop=async ()=>{ await finishRecording(); };

  setStatus("Grabando…");
  btnRec.textContent="GRABANDO…";
  btnRec.disabled=true;

  secondsLeft=durationSec;
  timerText.textContent=fmtMMSS(secondsLeft);
  progressBar.style.width="100%";
  setProgress();

  tickInterval=setInterval(()=>{
    secondsLeft=Math.max(0,secondsLeft-1);
    timerText.textContent=fmtMMSS(secondsLeft);
    setProgress();
  },1000);

  recorder.start(250);

  stopTimeout=setTimeout(()=>{
    if(recorder && recorder.state==="recording") recorder.stop();
  }, durationSec*1000);
}

async function finishRecording(){
  clearTimers();
  const type = recordedMime || (chunks[0]?.type || "video/webm");
  const blob = new Blob(chunks,{type});

  setStatus("Guardando…");
  try{
    await dbPutVideo(blob,type,durationSec);
    setStatus("Guardado ✅");
  }catch(e){
    console.error(e);
    setStatus("No se pudo guardar.");
  }

  setTimeout(()=>resetToReady(),450);
}

// Settings list
async function renderVideoList(){
  const all=await dbGetAll();
  savedCount.textContent=String(all.length);
  if(!all.length){
    videoList.innerHTML='<div class="empty">No hay videos guardados.</div>';
    return;
  }

  videoList.innerHTML = all.map(v=>{
    const title=`Video ${v.id}`;
    const sub=`${fmtDate(v.createdAt)} • ${v.durationSec}s • ${bytesToMB(v.size||0)} MB`;
    return `<div class="item">
      <div class="itemLeft">
        <div class="itemTitle">${title}</div>
        <div class="itemSub">${sub}</div>
      </div>
      <div class="itemBtns">
        <button class="listBtn" data-action="export" data-id="${v.id}">Exportar</button>
        <button class="listBtn del" data-action="delete" data-id="${v.id}">Borrar</button>
      </div>
    </div>`;
  }).join("");
}

async function exportOne(id){
  const item=await dbGetById(Number(id));
  if(!item) return;

  const isMp4=(item.type||"").includes("mp4");
  const ext=isMp4?"mp4":"webm";
  const file=new File([item.blob],`grabacion-${item.id}.${ext}`,{type:item.type||"video/webm"});

  if(navigator.canShare && navigator.canShare({files:[file]}) && navigator.share){
    try{ await navigator.share({title:"Grabación",files:[file]}); }catch{}
    return;
  }

  const url=URL.createObjectURL(item.blob);
  window.open(url,"_blank");
  setTimeout(()=>URL.revokeObjectURL(url),4000);
}

async function deleteOne(id){
  if(!confirm("¿Borrar este video?")) return;
  await dbDelete(Number(id));
  await renderVideoList();
}

async function clearAll(){
  if(!confirm("¿Borrar TODOS los videos guardados?")) return;
  await dbClearAll();
  await renderVideoList();
  setStatus("Listo.");
}

function openSettings(){
  settingsModal.classList.add("open");
  settingsModal.setAttribute("aria-hidden","false");
  durationInput.value=durationSec;
  if (cameraSelect) cameraSelect.value = cameraFacing;
  renderVideoList();
}
function closeSettings(){
  settingsModal.classList.remove("open");
  settingsModal.setAttribute("aria-hidden","true");
}

// Events
btnRec.addEventListener("click", startFlow);
btnSettings.addEventListener("click", openSettings);
btnCloseSettings.addEventListener("click", closeSettings);

btnSaveSettings.addEventListener("click", ()=>{
  const v=Number(durationInput.value);
  durationSec=Math.max(1,Math.min(300, Number.isFinite(v)?v:10));
  localStorage.setItem(KEY,String(durationSec));
  syncDurationUI();
  renderVideoList();
});

if (cameraSelect){
  cameraSelect.addEventListener("change", async () => {
    cameraFacing = cameraSelect.value || "environment";
    localStorage.setItem(KEY_CAM, cameraFacing);
    if (isBusy) return; // no cambiar en medio de grabación
    await restartCamera();
  });
}

btnClearLocal.addEventListener("click", clearAll);
settingsModal.addEventListener("click",(e)=>{ if(e.target===settingsModal) closeSettings(); });

videoList.addEventListener("click", async (e)=>{
  const btn=e.target.closest("button[data-action]");
  if(!btn) return;
  const action=btn.dataset.action, id=btn.dataset.id;
  if(action==="export") await exportOne(id);
  if(action==="delete") await deleteOne(id);
});

// Init
syncDurationUI();
resetToReady();
