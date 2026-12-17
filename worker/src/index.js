const enc = new TextEncoder();
const json = (data, status=200, headers={}) => new Response(JSON.stringify(data), {status,headers:{"Content-Type":"application/json; charset=utf-8",...headers}});
const clean = s => String(s||"").trim().toUpperCase().replace(/[^A-Z0-9_-]/g,"").slice(0,60);
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_");
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
async function hmac(secret, value){const key=await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);return b64(await crypto.subtle.sign("HMAC",key,enc.encode(value)));}
async function makeToken(secret){const exp=Math.floor(Date.now()/1000)+8*60*60;const payload=b64(enc.encode(JSON.stringify({role:"admin",exp,nonce:crypto.randomUUID()})));return payload+"."+await hmac(secret,payload);}
async function validToken(req,env){const t=(req.headers.get("Authorization")||"").replace(/^Bearer\s+/i,"");const [p,s]=t.split(".");if(!p||!s)return false;try{if(await hmac(env.ADMIN_SESSION_SECRET,p)!==s)return false;const v=JSON.parse(new TextDecoder().decode(unb64(p)));return v.role==="admin"&&v.exp>Math.floor(Date.now()/1000);}catch{return false;}}
function cors(env){return {"Access-Control-Allow-Origin":env.ALLOWED_ORIGIN,"Access-Control-Allow-Methods":"GET,POST,OPTIONS","Access-Control-Allow-Headers":"Content-Type,Authorization","Access-Control-Max-Age":"86400","Vary":"Origin"};}
async function gh(env,path,opts={}){const url=`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}`;const r=await fetch(url,{...opts,headers:{"Authorization":`Bearer ${env.GITHUB_TOKEN}`,"Accept":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","User-Agent":"online-exam-worker",...(opts.headers||{})}});const d=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(d.message||`GitHub API ${r.status}`);e.status=r.status;throw e;}return d;}
const decodeContent = s => atob((s||"").replace(/\n/g,""));
async function getJson(env,path,fallback){try{const d=await gh(env,path);return JSON.parse(decodeContent(d.content));}catch(e){if(e.status===404)return fallback;throw e;}}
async function putJson(env,path,obj,message,sha){const body={message,content:btoa(unescape(encodeURIComponent(JSON.stringify(obj,null,2)))),branch:env.GITHUB_BRANCH};if(sha)body.sha=sha;return gh(env,path,{method:"PUT",body:JSON.stringify(body)});}
async function getFile(env,path){const d=await gh(env,path);return JSON.parse(decodeContent(d.content));}
async function getFileSha(env,path){try{return (await gh(env,path)).sha;}catch(e){if(e.status===404)return null;throw e;}}
function validatePayload(p,bank){
 if(!p||!p.student||!Array.isArray(p.questions))throw Error("Invalid result payload.");
 if(p.examId!==bank.exam.id)throw Error("Exam ID mismatch.");
 if(p.questions.length!==bank.questions.length)throw Error("Question snapshot count mismatch.");
 const bankMap=new Map(bank.questions.map(q=>[String(q.id),q]));
 const seen=new Set();
 for(const q of p.questions){const original=bankMap.get(String(q.id));if(!original||seen.has(String(q.id)))throw Error("Unknown or duplicate question ID.");seen.add(String(q.id));if(q.answer!==original.answer||JSON.stringify(q.options)!==JSON.stringify(original.options)||q.question!==original.question)throw Error("Question snapshot does not match the published question bank.");if(q.studentAnswer!==null&&!["A","B","C","D"].includes(q.studentAnswer))throw Error("Invalid selected answer.");q.isCorrect=!!q.studentAnswer&&q.studentAnswer===original.answer;q.explanation=original.explanation||"";q.subject=original.subject||"";}
 const correct=p.questions.filter(q=>q.isCorrect).length,wrong=p.questions.filter(q=>q.studentAnswer&&!q.isCorrect).length,skipped=p.questions.filter(q=>!q.studentAnswer).length;
 const score=Number((correct*(bank.exam.marksPerQuestion||1)-wrong*(bank.exam.negativeMarking||0)).toFixed(2));
 p.correct=correct;p.wrong=wrong;p.skipped=skipped;p.score=score;p.maximumScore=p.questions.length*(bank.exam.marksPerQuestion||1);
 if(!p.student.name||p.student.name.length>100)throw Error("Invalid student name.");
 return p;
}
async function check(env,examId,studentId){
 const idx=await getJson(env,env.HISTORY_INDEX_PATH,{attempts:[]});
 const found=(idx.attempts||[]).find(a=>a.examId===examId&&a.studentId===studentId);
 if(found)return {attempted:true,resultUrl:found.file,attemptId:found.attemptId};
 try{const lock=await getFile(env,`history/locks/${examId}_${studentId}.json`);return {attempted:true,resultUrl:lock.file||null,attemptId:lock.attemptId||null,partial:true};}
 catch(e){if(e.status===404)return {attempted:false};throw e;}
}
async function submit(env,p){
 const bank=await getFile(env,env.QUESTIONS_PATH);p=validatePayload(p,bank);
 const examId=clean(p.examId),studentId=clean(p.student.studentId);if(!examId||!studentId)throw Error("Invalid exam or student ID.");
 const existing=await check(env,examId,studentId);if(existing.attempted)throw Object.assign(new Error("You have already attempted this exam."),{status:409});
 const stamp=new Date().toISOString().replace(/[-:.TZ]/g,"").slice(0,14),attemptId=crypto.randomUUID();
 const file=`history/${examId}_${studentId}_${stamp}.json`;
 const lockPath=`history/locks/${examId}_${studentId}.json`;
 await putJson(env,lockPath,{examId,studentId,attemptId,file,createdAt:new Date().toISOString()},"Lock one-time exam attempt");
 try{
   await putJson(env,file,{...p,attemptId,serverReceivedAt:new Date().toISOString()},"Save exam result");
   const idx=await getJson(env,env.HISTORY_INDEX_PATH,{version:1,attempts:[]});
   idx.attempts=idx.attempts||[];
   idx.attempts.push({attemptId,examId,examTitle:p.examTitle,studentName:p.student.name,studentId,score:p.score,maximumScore:p.maximumScore,correct:p.correct,wrong:p.wrong,skipped:p.skipped,startTime:p.startTime,submitTime:p.submitTime,file});
   const sha=await getFileSha(env,env.HISTORY_INDEX_PATH);
   await putJson(env,env.HISTORY_INDEX_PATH,idx,"Update exam history index",sha);
   return {attemptId,file};
 }catch(e){throw new Error("Attempt lock was created, but saving the result/index failed. Contact the administrator with your student ID. "+e.message);}
}
export default {
 async fetch(req,env){
  const headers=cors(env),url=new URL(req.url);
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers});
  if(url.pathname==="/api/check"&&req.method==="GET"){
   try{const examId=clean(url.searchParams.get("examId")),studentId=clean(url.searchParams.get("studentId"));if(!examId||!studentId)return json({error:"Exam ID and student ID required."},400,headers);return json(await check(env,examId,studentId),200,headers);}catch(e){return json({error:e.message},500,headers);}
  }
  if(url.pathname==="/api/submit"&&req.method==="POST"){
   try{const p=await req.json();const r=await submit(env,p);return json({...r,saved:true},200,headers);}catch(e){return json({error:e.message},e.status||500,headers);}
  }
  if(url.pathname==="/api/my-result"&&req.method==="GET"){
   try{const studentId=clean(url.searchParams.get("studentId")),attemptId=url.searchParams.get("attemptId"),idx=await getJson(env,env.HISTORY_INDEX_PATH,{attempts:[]});const item=(idx.attempts||[]).find(a=>a.studentId===studentId&&a.examId===clean(url.searchParams.get("examId"))&&a.attemptId===attemptId);if(!item)return json({error:"Result not found."},404,headers);return json(await getFile(env,item.file),200,headers);}catch(e){return json({error:e.message},500,headers);}
  }
  if(url.pathname==="/api/admin/login"&&req.method==="POST"){
   try{const p=await req.json();if(!env.ADMIN_PASSWORD||p.password!==env.ADMIN_PASSWORD)return json({error:"Invalid password."},401,headers);return json({token:await makeToken(env.ADMIN_SESSION_SECRET)},200,headers);}catch(e){return json({error:e.message},500,headers);}
  }
  if(url.pathname.startsWith("/api/admin/")){
   if(!await validToken(req,env))return json({error:"Unauthorized. Please sign in again."},401,headers);
   try{
    if(url.pathname==="/api/admin/attempts"){const idx=await getJson(env,env.HISTORY_INDEX_PATH,{attempts:[]});return json({attempts:idx.attempts||[]},200,headers);}
    if(url.pathname==="/api/admin/result"){const file=url.searchParams.get("file")||"";if(!/^history\/[A-Za-z0-9_-]+\.json$/.test(file)||file.includes(".."))return json({error:"Invalid history file path."},400,headers);return json({result:await getFile(env,file)},200,headers);}
   }catch(e){return json({error:e.message},500,headers);}
  }
  return json({error:"Not found."},404,headers);
 }
};