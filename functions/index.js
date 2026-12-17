const {onDocumentUpdated}=require("firebase-functions/v2/firestore");
const {initializeApp}=require("firebase-admin/app");
const {getFirestore,FieldValue}=require("firebase-admin/firestore");
initializeApp();const db=getFirestore();
exports.gradeSubmittedAttempt=onDocumentUpdated("attempts/{attemptId}",async event=>{
 const before=event.data.before.data(),a=event.data.after.data();
 if(!before||!a||before.status==="submitted"||a.status!=="submitted"||a.gradedAt)return;
 const ex=await db.doc("exams/"+a.examId).get();if(!ex.exists)return;
 const meta=ex.data(),qs=await db.collection("exams").doc(a.examId).collection("questions").orderBy("order").get(),ks=await db.collection("examKeys").doc(a.examId).collection("answers").get();
 const keys=new Map(ks.docs.map(d=>[d.id,d.data()])),qmap=new Map(qs.docs.map(d=>[d.id,d.data()]));let correct=0,wrong=0,skipped=0;
 const snapshots=(a.order||qs.docs.map(d=>d.id)).map(id=>{let q=qmap.get(id);if(!q)return null;let sel=a.answers?.[id]||"",map=a.optionMap?.[id]||["A","B","C","D"],ans=keys.get(id)?.answer,si=sel?Number(sel)-1:-1,ok=si>=0&&map[si]===ans;if(!sel)skipped++;else if(ok)correct++;else wrong++;return{id,question:q.question||"",selectedText:si>=0?q.options?.[map[si]]||"":"Skipped",correctText:ans?q.options?.[ans]||"":"",isCorrect:ok,explanation:keys.get(id)?.explanation||""};}).filter(Boolean);
 const raw=correct*Number(meta.marksPerQuestion||1)-wrong*Number(meta.negativeMarking||0),max=Math.max(.000001,Number(meta.totalMarks||qs.size)),scoreOutOf100=Math.max(0,Math.min(100,raw/max*100)),scoreMilli=Math.round(scoreOutOf100*1000),ref=event.data.after.ref;
 await db.runTransaction(async tx=>{let fresh=await tx.get(ref);if(!fresh.exists||fresh.data().gradedAt)return;tx.update(ref,{correct,wrong,skipped,rawScore:raw,scoreOutOf100,scoreMilli,totalMarks:100,questionsSnapshot:snapshots,gradedAt:FieldValue.serverTimestamp(),gradingVersion:1});tx.set(db.doc("leaderboard/"+a.examId+"/entries/"+a.uid),{uid:a.uid,name:a.name||"Student",scoreOutOf100,scoreMilli,timeSpent:Number(a.timeSpent||0),correct,wrong,skipped,submittedAt:a.submittedAt||FieldValue.serverTimestamp(),gradedAt:FieldValue.serverTimestamp()});});
});