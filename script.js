/* Online Exam frontend. The Worker is authoritative for duplicate checks and persistence. */
(() => {
"use strict";
const $ = id => document.getElementById(id);
const cfg = window.EXAM_CONFIG || {};
const API = (cfg.API_BASE_URL || "").replace(/\/$/, "");
const KEYS = {state:"exam_state_v1",lock:"exam_lock_v1",theme:"exam_theme_v1"};
let exam, questions=[], state=null, candidate=null, timerHandle=null, saveHandle=null, toastHandle=null;
let resultData=null, reviewFilter="all", submitting=false, tabSwitches=0, pendingStart=null;

const views=["loadingView","startView","examView","resultView","lockedView"];
function showView(id){views.forEach(v=>$(v).classList.toggle("hidden",v!==id));}
function toast(msg){const el=$("toast");el.textContent=msg;el.classList.add("show");clearTimeout(toastHandle);toastHandle=setTimeout(()=>el.classList.remove("show"),2800);}
function apiReady(){return API && !API.includes("YOUR-WORKER");}
async function api(path, options={}) {
  if(!apiReady()) throw new Error("Backend is not configured. Set API_BASE_URL in config.js.");
  const res=await fetch(API+path,{...options,headers:{"Content-Type":"application/json",...(options.headers||{})}});
  const data=await res.json().catch(()=>({error:"Invalid server response"}));
  if(!res.ok) throw new Error(data.error||`Request failed (${res.status})`);
  return data;
}
const esc = s => String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function shuffle(a){const x=[...a];for(let i=x.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[x[i],x[j]]=[x[j],x[i]];}return x;}
function hashId(id){return String(id).trim().toUpperCase().replace(/[^A-Z0-9_-]/g,"");}
function deviceFingerprint(){let raw=[navigator.userAgent,navigator.language,screen.width+"x"+screen.height,Intl.DateTimeFormat().resolvedOptions().timeZone].join("|");return btoa(unescape(encodeURIComponent(raw))).slice(0,100);}
function persist(){if(state) localStorage.setItem(KEYS.state,JSON.stringify(state));}
function getSaved(){try{return JSON.parse(localStorage.getItem(KEYS.state)||"null");}catch{return null;}}
function setTheme(dark){document.body.classList.toggle("dark",dark);localStorage.setItem(KEYS.theme,dark?"dark":"light");$("themeToggle").textContent=dark?"☀":"☾";}
function fmt(sec){sec=Math.max(0,Math.floor(sec));return `${String(Math.floor(sec/60)).padStart(2,"0")}:${String(sec%60).padStart(2,"0")}`;}
function counts(){let answered=state.order.filter(id=>state.answers[id]).length;return {answered,unanswered:questions.length-answered,marked:state.order.filter(id=>state.marked.includes(id)).length};}
function currentQuestion(){return questions.find(q=>String(q.id)===String(state.order[state.index]));}
function shuffledQuestions(){return shuffle(questions).map(q=>{const keys=shuffle(["A","B","C","D"]);return {...q,displayOptions:keys.map(k=>({key:k,text:q.options[k],originalKey:k}))};});}
function render(){
 const q=currentQuestion(), c=counts(); $("questionNumber").textContent=`QUESTION ${String(state.index+1).padStart(2,"0")} / ${questions.length}`;
 $("questionSubject").textContent=q.subject||"General"; $("questionText").textContent=q.question;
 $("optionsList").innerHTML=q.displayOptions.map((o,i)=>`<button class="option ${state.answers[q.id]===o.originalKey?"selected":""}" data-key="${o.originalKey}" aria-pressed="${state.answers[q.id]===o.originalKey}"><span class="option-key">${String.fromCharCode(65+i)}</span><span>${esc(o.text)}</span></button>`).join("");
 $("optionsList").querySelectorAll(".option").forEach(b=>b.addEventListener("click",()=>selectAnswer(b.dataset.key)));
 $("previousBtn").disabled=state.index===0;$("previousBtn").style.opacity=state.index===0?".45":"1";
 $("nextBtn").textContent=state.index===questions.length-1?"Last question":"Next →";
 $("reviewBtn").classList.toggle("active",state.marked.includes(q.id));$("reviewBtn").textContent=state.marked.includes(q.id)?"★ Marked for review":"☆ Mark for review";
 $("progressText").textContent=`${c.answered}/${questions.length} answered`; $("progressBar").style.width=`${c.answered/questions.length*100}%`;
 $("paletteCount").textContent=`${questions.length} total`;
 $("questionPalette").innerHTML=state.order.map((id,i)=>{let cls=state.marked.includes(id)?"marked":state.answers[id]?"answered":state.visited.includes(id)?"visited":"";return `<button class="palette-btn ${cls} ${i===state.index?"current":""}" data-index="${i}" aria-label="Question ${i+1}">${i+1}</button>`;}).join("");
 $("questionPalette").querySelectorAll("button").forEach(b=>b.addEventListener("click",()=>goTo(Number(b.dataset.index))));
 persist();
}
function selectAnswer(key){const q=currentQuestion();state.answers[q.id]=key;render();}
function goTo(i){if(i<0||i>=questions.length)return;state.index=i;const id=state.order[i];if(!state.visited.includes(id))state.visited.push(id);render();$("questionText").focus({preventScroll:true});}
function updateTimer(){
 const elapsed=(Date.now()-state.startedAt)/1000, remaining=Math.max(0,state.durationSeconds-elapsed);
 $("timer").textContent=fmt(remaining);$("timer").classList.toggle("warning",remaining<=600&&remaining>300);$("timer").classList.toggle("critical",remaining<=300);
 if(remaining<=0){clearInterval(timerHandle);toast("Time is up. Submitting your exam…");submitExam(true);}
}
function startClocks(){clearInterval(timerHandle);timerHandle=setInterval(updateTimer,250);updateTimer();clearInterval(saveHandle);saveHandle=setInterval(persist,3000);}
function openModal(id){$(id).classList.remove("hidden");}
function closeModal(id){$(id).classList.add("hidden");}
function snapshot(){
 return questions.map(q=>{const selected=state.answers[q.id]||null;return {id:q.id,question:q.question,options:{...q.options},answer:q.answer,studentAnswer:selected,isCorrect:selected===q.answer,explanation:q.explanation||"",subject:q.subject||""};});
}
function scoreSnapshot(items){const correct=items.filter(x=>x.isCorrect).length,wrong=items.filter(x=>x.studentAnswer&&!x.isCorrect).length,skipped=items.filter(x=>!x.studentAnswer).length;const score=correct*(exam.marksPerQuestion||1)-wrong*(exam.negativeMarking||0);return {correct,wrong,skipped,score:Number(score.toFixed(2))};}
function buildResult(){
 const submittedAt=new Date().toISOString(), items=snapshot(), totals=scoreSnapshot(items), elapsed=Math.min(state.durationSeconds,Math.max(0,Math.floor((Date.now()-state.startedAt)/1000)));
 return {schemaVersion:1,examId:exam.id,examTitle:exam.title,student:{name:candidate.name,studentId:candidate.studentId},startTime:new Date(state.startedAt).toISOString(),submitTime:submittedAt,timeTakenSeconds:elapsed,timeTaken:fmt(elapsed),durationSeconds:state.durationSeconds,tabSwitches,score:totals.score,maximumScore:questions.length*(exam.marksPerQuestion||1),...totals,questions:items};
}
async function checkAttempt(id){
 return await api(`/api/check?examId=${encodeURIComponent(exam.id)}&studentId=${encodeURIComponent(id)}`);
}
async function beginExam(){
 const id=hashId(candidate.studentId);if(!id){$("startMessage").textContent="Please enter a valid student ID.";return;}
 $("confirmStartBtn").disabled=true;
 try{
  const check=await checkAttempt(id);
  if(check.attempted){localStorage.setItem(KEYS.lock,JSON.stringify({examId:exam.id,studentId:id,resultUrl:check.resultUrl||null}));showView("lockedView");return;}
  const saved=getSaved();
  if(saved&&saved.examId===exam.id&&saved.studentId===id&&saved.fingerprint===deviceFingerprint()&&!saved.submitted){
    candidate={name:saved.studentName,studentId:id};state=saved;state.startedAt=Number(saved.startedAt);state.durationSeconds=Number(saved.durationSeconds);state.order=state.order.filter(qid=>questions.some(q=>String(q.id)===String(qid)));
    if(state.order.length===questions.length){showView("examView");if(!state.visited.includes(state.order[state.index]))state.visited.push(state.order[state.index]);render();startClocks();return;}
  }
  const display=shuffledQuestions();const order=display.map(q=>q.id);
  questions=display;
  state={examId:exam.id,studentId:id,studentName:candidate.name,fingerprint:deviceFingerprint(),startedAt:Date.now(),durationSeconds:exam.durationMinutes*60,order,index:0,answers:{},visited:[order[0]],marked:[],submitted:false,displayOptions:Object.fromEntries(display.map(q=>[q.id,q.displayOptions]))};
  showView("examView");render();startClocks();
 }catch(e){$("startMessage").textContent=e.message+" Check your internet connection and try again.";}
 finally{$("confirmStartBtn").disabled=false;closeModal("startModal");}
}
async function submitExam(auto=false){
 if(submitting||!state||state.submitted)return;submitting=true;clearInterval(timerHandle);clearInterval(saveHandle);
 state.submitted=true;persist();resultData=buildResult();
 renderResult(resultData);showView("resultView");$("saveStatus").textContent="Saving your result securely…";
 try{
  let lastError;
  for(let i=0;i<(cfg.SAVE_RETRY_COUNT||3);i++){
   try{const saved=await api("/api/submit",{method:"POST",body:JSON.stringify(resultData)});resultData.attemptId=saved.attemptId;resultData.saved=true;localStorage.setItem(KEYS.lock,JSON.stringify({examId:exam.id,studentId:candidate.studentId,attemptId:saved.attemptId}));$("saveStatus").className="save-status success";$("saveStatus").textContent="✓ Result saved successfully. This exam attempt is now locked.";lastError=null;break;}
   catch(e){lastError=e;if(i<(cfg.SAVE_RETRY_COUNT||3)-1)await new Promise(r=>setTimeout(r,800*(i+1)));}
  }
  if(lastError)throw lastError;
 }catch(e){resultData.saved=false;$("saveStatus").className="save-status error";$("saveStatus").textContent="Could not reach the result server: "+e.message+". Your result is shown below. Download the JSON and contact the administrator; the server lock may not yet be registered.";}
 finally{localStorage.removeItem(KEYS.state);submitting=false;}
 if(auto)toast("Time expired. Your exam has been submitted.");
}
function renderResult(r){
 $("resultSubtitle").textContent=`${r.student.name} · Student ID ${r.student.studentId}`;
 $("scoreValue").textContent=r.score;$("scoreOutOf").textContent=`/ ${r.maximumScore}`;$("scorePercent").textContent=`${Math.round(Math.max(0,r.score)/r.maximumScore*100)}%`;
 $("scoreRing").style.setProperty("--p",Math.max(0,Math.min(100,r.score/r.maximumScore*100)));
 $("scoreLabel").textContent=r.score>=r.maximumScore*.8?"Excellent work.":r.score>=r.maximumScore*.5?"Good effort. Keep practising.":"Review the explanations and keep improving.";
 $("correctCount").textContent=r.correct;$("wrongCount").textContent=r.wrong;$("skippedCount").textContent=r.skipped;$("timeTaken").textContent=r.timeTaken;
 renderReview("all");
}
function renderReview(filter){
 reviewFilter=filter;document.querySelectorAll("#reviewFilters button").forEach(b=>b.classList.toggle("active",b.dataset.filter===filter));
 const items=resultData.questions.filter(q=>filter==="all"||(filter==="correct"&&q.isCorrect)||(filter==="wrong"&&q.studentAnswer&&!q.isCorrect)||(filter==="skipped"&&!q.studentAnswer));
 $("reviewList").innerHTML=items.map((q)=>{const type=q.isCorrect?"correct":q.studentAnswer?"wrong":"skipped";const opt=k=>k?`${k}. ${q.options[k]}`:"Not answered";return `<article class="review-card ${type}"><div class="question-meta"><span class="question-number">QUESTION ${esc(q.id)}</span><span class="subject-chip">${esc(type.toUpperCase())} · ${esc(q.subject)}</span></div><h3>${esc(q.question)}</h3><div class="review-answer"><span class="answer-pill ${q.isCorrect?"good":q.studentAnswer?"bad":""}">Your answer: ${esc(opt(q.studentAnswer))}</span><span class="answer-pill good">Correct: ${esc(opt(q.answer))}</span></div><p><b>Explanation:</b> ${esc(q.explanation)}</p></article>`;}).join("")||'<div class="panel" style="padding:24px">No questions in this filter.</div>';
}
function downloadJSON(obj){const blob=new Blob([JSON.stringify(obj,null,2)],{type:"application/json"}),url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=`${exam.id}_${candidate.studentId}_result.json`;a.click();URL.revokeObjectURL(url);}
async function loadOwnResult(){
 try{const l=JSON.parse(localStorage.getItem(KEYS.lock)||"null");if(l?.attemptId){const r=await api(`/api/my-result?examId=${encodeURIComponent(exam.id)}&studentId=${encodeURIComponent(l.studentId)}&attemptId=${encodeURIComponent(l.attemptId)}`);resultData=r;renderResult(r);showView("resultView");return;}}
 catch(e){toast("Could not load saved result: "+e.message);}
 const saved=getSaved();if(saved?.submitted&&saved.localResult){resultData=saved.localResult;renderResult(resultData);showView("resultView");return;}
 toast("No locally available result. Contact the administrator.");
}
function wire(){
 $("themeToggle").addEventListener("click",()=>setTheme(!document.body.classList.contains("dark")));
 $("candidateForm").addEventListener("submit",e=>{e.preventDefault();candidate={name:$("studentName").value.trim(),studentId:hashId($("studentId").value)};if(!candidate.name||!candidate.studentId)return;$("startModalText").textContent=`You are starting ${exam.title}. The ${exam.durationMinutes}-minute timer begins immediately, and this is your only attempt.`;openModal("startModal");});
 $("confirmStartBtn").addEventListener("click",beginExam);
 document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>closeModal(b.dataset.close)));
 $("previousBtn").addEventListener("click",()=>goTo(state.index-1));$("nextBtn").addEventListener("click",()=>goTo(state.index+1));
 $("clearBtn").addEventListener("click",()=>{delete state.answers[currentQuestion().id];render();});
 $("reviewBtn").addEventListener("click",()=>{const id=currentQuestion().id;state.marked=state.marked.includes(id)?state.marked.filter(x=>x!==id):[...state.marked,id];render();});
 $("submitBtn").addEventListener("click",()=>{const c=counts();$("modalAnswered").textContent=c.answered;$("modalUnanswered").textContent=c.unanswered;$("modalMarked").textContent=c.marked;openModal("submitModal");});
 $("confirmSubmitBtn").addEventListener("click",()=>{closeModal("submitModal");submitExam(false);});
 $("mobilePaletteBtn").addEventListener("click",()=>{$("palettePanel").classList.toggle("mobile-open");$("mobilePaletteBtn").querySelector("span").textContent=$("palettePanel").classList.contains("mobile-open")?"▾":"▴";});
 $("reviewFilters").addEventListener("click",e=>{const b=e.target.closest("button[data-filter]");if(b)renderReview(b.dataset.filter);});
 $("downloadResultBtn").addEventListener("click",()=>resultData&&downloadJSON(resultData));$("returnLockedBtn").addEventListener("click",()=>showView("lockedView"));$("viewOwnResultBtn").addEventListener("click",loadOwnResult);
 window.addEventListener("beforeunload",e=>{if(state&&!state.submitted&&$("examView")&&!$("examView").classList.contains("hidden")){persist();e.preventDefault();e.returnValue="Your exam is in progress."; }});
 document.addEventListener("visibilitychange",()=>{if(document.hidden&&state&&!state.submitted){tabSwitches++;persist();toast("Warning: leaving the exam tab has been recorded.");}});
 document.addEventListener("keydown",e=>{if(!state||$("examView").classList.contains("hidden")||["INPUT","TEXTAREA"].includes(document.activeElement.tagName))return;if(e.key==="ArrowRight")goTo(state.index+1);if(e.key==="ArrowLeft")goTo(state.index-1);const k={"1":0,"2":1,"3":2,"4":3,"a":0,"b":1,"c":2,"d":3}[e.key.toLowerCase()];if(k!==undefined){const q=currentQuestion();const opt=q.displayOptions?.[k];if(opt)selectAnswer(opt.originalKey);}});
}
async function init(){
 setTheme(localStorage.getItem(KEYS.theme)==="dark");
 try{
  const res=await fetch(cfg.QUESTIONS_URL||"./questions.json",{cache:"no-store"});if(!res.ok)throw new Error("Could not load questions.json");
  const data=await res.json();exam=data.exam;questions=data.questions;
  if(!exam||!Array.isArray(questions)||!questions.length)throw new Error("Question bank is empty or invalid.");
  if(questions.some(q=>!q.options||!["A","B","C","D"].every(k=>q.options[k])||!["A","B","C","D"].includes(q.answer)))throw new Error("Each question must have four options and a valid answer.");
  if(exam.totalQuestions!==questions.length)console.warn(`Configured totalQuestions (${exam.totalQuestions}) differs from loaded questions (${questions.length}); loaded count will be used.`);
  $("brandTitle").textContent=exam.title;$("examTitle").textContent=exam.title;$("topExamTitle").textContent=exam.title;
  $("ruleQuestions").textContent=`${questions.length} Questions`;$("ruleDuration").textContent=`${exam.durationMinutes} Minutes`;$("ruleNegative").textContent=exam.negativeMarking?`${exam.negativeMarking} negative mark per wrong answer`:"No negative marking";
  $("loadingView").classList.add("hidden");wire();
  const saved=getSaved(),lock=JSON.parse(localStorage.getItem(KEYS.lock)||"null");
  if(lock?.examId===exam.id){showView("lockedView");return;}
  if(saved?.examId===exam.id&&!saved.submitted&&saved.fingerprint===deviceFingerprint()){
    try{const chk=await api(`/api/check?examId=${encodeURIComponent(exam.id)}&studentId=${encodeURIComponent(saved.studentId)}`);if(chk.attempted){showView("lockedView");return;}}
    catch(e){$("startMessage").textContent="Could not verify an existing session. Connect to the internet before continuing.";}
    if(saved.order?.length===questions.length){candidate={name:saved.studentName,studentId:saved.studentId};state=saved;const byId=new Map(questions.map(q=>[String(q.id),q]));questions=saved.order.map(id=>byId.get(String(id))).filter(Boolean).map(q=>({...q,displayOptions:saved.displayOptions[q.id]}));if(questions.length===saved.order.length){showView("examView");render();startClocks();return;}}
  }
  showView("startView");
 }catch(e){$("loadingView").innerHTML=`<h2>Unable to load exam</h2><p class="muted">${esc(e.message)}</p>`;}
}
init();
})();