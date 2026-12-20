/* Cheek Beat scoring engine: replays a song run from its input log.
   Shared by the browser (to know what it will send) and the server (to verify a run).
   Input log: [[t, code], ...] with t in song seconds (game clock) and code
   0/1 = slap left/right, 2/3 = let go left/right, 4 = Frenzy started. */
(function(root){
'use strict';
function rng(seed){
  let a=0; for(const c of String(seed)) a=(a*31+c.charCodeAt(0))|0;
  return ()=>{ a=(a+0x6D2B79F5)|0; let t=Math.imul(a^(a>>>15),1|a); t=(t+Math.imul(t^(t>>>7),61|t))^t; return ((t^(t>>>14))>>>0)/4294967296; };
}
function decorate(chart,beatsMs,dk,seed){
  const R=rng(seed), P={easy:[0.12,0.025],medium:[0.18,0.03],hard:[0.2,0.035]}[dk];
  const gaps=beatsMs.slice(1).map((b,i)=>b-beatsMs[i]).sort((a,b)=>a-b);
  const bi=(gaps[gaps.length>>1]||500)/1000;
  const list=[];
  for(const [ms,lane] of chart){ const t=ms/1000; if(lane===2){ list.push({lane:0,t,pair:true}); list.push({lane:1,t,pair:true}); } else list.push({lane,t}); }
  list.sort((a,b)=>a.t-b.t);
  const nextIn=(i,l)=>{ for(let j=i+1;j<list.length;j++) if(list[j].lane===l) return list[j].t; return Infinity; };
  for(let i=0;i<list.length;i++){
    const n=list[i]; if(n.pair) continue;
    const gap=nextIn(i,n.lane)-n.t;
    const r1=R(), r2=R();
    if(gap!==Infinity&&gap>=2*bi&&r1<P[0]) n.dur=Math.min(2*bi,Math.floor((gap-0.5*bi)/(0.5*bi))*0.5*bi);
    else if(r2<P[1]) n.gold=true;
  }
  // turn some single hands into cactus notes, where there's room to react
  const pc={easy:0.05,medium:0.07,hard:0.08}[dk];
  const prevSame=(i,l)=>{ for(let j=i-1;j>=0;j--) if(list[j].lane===l) return list[j].t+(list[j].dur||0); return -Infinity; };
  // a cactus always gets clear space around it in its lane; on busy charts the hand or two crowding it are dropped
  for(let i=0;i<list.length;i++){
    const n=list[i]; if(n.pair||n.dur||n.gold||n.bad||n.drop||n.t<4) continue;
    const r=R(); if(r>=pc) continue;
    const near=[]; let ok=true;
    for(let j=i-1;j>=0&&list[j].t>n.t-0.6;j--){ const m=list[j]; if(m.lane!==n.lane||m.drop) continue; if(m.t+(m.dur||0)>n.t-0.34){ if(m.pair||m.dur||m.bad||m.gold) ok=false; else near.push(m); } }
    for(let j=i+1;j<list.length&&list[j].t<n.t+0.34;j++){ const m=list[j]; if(m.lane!==n.lane||m.drop) continue; if(m.pair||m.dur||m.bad||m.gold) ok=false; else near.push(m); }
    if(!ok||near.length>2) continue;
    n.bad=true; near.forEach(m=>m.drop=true);
  }
  for(let i=list.length-1;i>=0;i--) if(list[i].drop) list.splice(i,1);
  // and add a few more on beats where that cheek is clear
  const pb={easy:0.05,medium:0.08,hard:0.11}[dk];
  const spans=[[],[]]; for(const n of list) spans[n.lane].push([n.t,n.t+(n.dur||0)]);
  const clear=(l,t)=>spans[l].every(([a,b])=>t<a-0.35||t>b+0.35);
  const bads=[];
  for(let i=8;i<beatsMs.length;i++){
    const t=beatsMs[i]/1000, r=R(), l=R()<0.5?0:1;
    if(r<pb&&clear(l,t)){ bads.push({lane:l,t,bad:true}); spans[l].push([t,t]); }
  }
  list.push(...bads); list.sort((a,b)=>a.t-b.t);
  return list;
}
const MODES={
  easy:  {name:'Easy',  travel:1.9, bpm0:80,  bpmStep:2,   bpmMax:132, win:0.18, perf:0.08,  miss:5, meter0:70, lvlOff:0, dens:0.85, offFrom:6, dblFrom:8, sxtFrom:22, holdFrom:3},
  medium:{name:'Medium',travel:1.5, bpm0:96,  bpmStep:2.5, bpmMax:160, win:0.15, perf:0.065, miss:7, meter0:60, lvlOff:0, dens:1.0,  offFrom:2, dblFrom:4, sxtFrom:12, holdFrom:2},
  hard:  {name:'Hard',  travel:1.15,bpm0:112, bpmStep:3,   bpmMax:182, win:0.13, perf:0.05,  miss:9, meter0:55, lvlOff:4, dens:1.05, offFrom:0, dblFrom:2, sxtFrom:6,  holdFrom:1}
};
const LEAD=2.0, SMACK_NEED=30, FRENZY_SECS=10, STEP=1/120;
function buildNotes(S,dk,key){
  const list=decorate(S.charts[dk],S.beats,dk,key+'|'+dk);
  return list.map(n=>({lane:n.lane,t:LEAD+n.t,dur:n.dur||0,bad:!!n.bad,gold:!!n.gold}));
}
function grade(p,failed){
  const n=p.bull+p.close+p.miss, r=n?(p.bull+0.5*p.close)/n:0;
  if(failed) return {g:'F',r};
  return {g:r>=0.95?'S':r>=0.85?'A':r>=0.7?'B':r>=0.55?'C':'D',r};
}
function replay(S,key,dk,log){
  const M=MODES[dk]; if(!M||!S||!S.charts[dk]) throw new Error('bad song');
  const notes=buildNotes(S,dk,key).sort((a,b)=>a.t-b.t);
  let lastT=0; for(const n of notes) lastT=Math.max(lastT,n.t+n.dur);
  const endT=lastT+3;
  const p={score:0,combo:0,maxCombo:0,mult:1,bull:0,close:0,miss:0,gold:0,squeeze:0,dodged:0,ouch:0,frenzies:0};
  let meter=M.meter0, smack=0, frenzy=false, frenzyEnd=0, ready=false, failed=false, failedAt=0;
  const down=[0,0];
  const addSmack=v=>{ if(frenzy||ready) return; smack+=v; if(smack>=SMACK_NEED){ ready=true; smack=SMACK_NEED; } };
  let lo=0;   // first note that might still matter
  function press(lane,now){
    let target=null,bd=1e9,bad=null,bb=1e9,first=null,perfN=null,pd=1e9;
    for(let i=lo;i<notes.length;i++){
      const n=notes[i]; if(n.t>now+1) break;
      if(n.lane!==lane||n.hit||n.missed||n.safe) continue;
      const d=Math.abs(n.t-now);
      if(n.bad){ if(d<bb){bb=d;bad=n;} continue; }
      if(d<bd){bd=d;target=n;}
      if(d<=M.win&&(!first||n.t<first.t)) first=n;
      if(d<=M.perf&&d<pd){pd=d;perfN=n;}
    }
    if(perfN){ target=perfN; bd=pd; } else if(first){ target=first; bd=Math.abs(first.t-now); }
    if(bad&&bb<=M.perf*1.6&&!(target&&bd<=M.win&&bd<=bb)){
      bad.hit=true; p.ouch++; p.combo=0; p.mult=1; meter=Math.max(0,meter-M.miss*1.3);
      if(!frenzy&&!ready) smack=Math.max(0,smack-3); return;
    }
    const fz=frenzy?2:1;
    if(target&&bd<=M.win){
      target.hit=true; const gm=target.gold?5:1;
      if(bd<=M.perf){
        p.combo++; p.bull++; if(p.combo>p.maxCombo) p.maxCombo=p.combo;
        p.mult=1+Math.min(3,Math.floor(p.combo/10));
        p.score+=100*gm*p.mult*fz; meter=Math.min(100,meter+3); addSmack(target.gold?5:1);
      } else {
        p.combo=0; p.mult=1; p.close++; p.score+=40*gm*fz; meter=Math.min(100,meter+1); addSmack(target.gold?2:0.5);
      }
      if(target.gold) p.gold++;
      if(target.dur){ target.holding=true; target.lastTick=now; }
    } else meter=Math.max(0,meter-1.5);
  }
  function tick(now){
    for(let i=lo;i<notes.length;i++){
      const n=notes[i]; if(n.t>now+1) break;
      if(n.holding){
        const end=n.t+n.dur, fz=frenzy?2:1;
        if(down[n.lane]<=0&&now<end-0.12){ n.holding=false; n.done=true; continue; }
        while(n.lastTick+0.1<=Math.min(now,end)){ n.lastTick+=0.1; p.score+=10*p.mult*fz; }
        if(now>=end){ n.holding=false; n.done=true; p.score+=100*p.mult*fz; p.squeeze++; addSmack(1); }
        continue;
      }
      if(n.bad){ if(!n.hit&&!n.safe&&now>n.t+M.win){ n.safe=true; p.dodged++; p.score+=20; } continue; }
      if(!n.hit&&!n.missed&&now>n.t+M.win){
        n.missed=true; p.miss++; p.combo=0; p.mult=1; meter=Math.max(0,meter-M.miss);
        if(!frenzy&&!ready) smack=Math.max(0,smack-2);
      }
    }
    while(lo<notes.length){ const n=notes[lo]; if(n.holding||n.t+n.dur>now-1.5) break; lo++; }
    if(frenzy&&now>=frenzyEnd){ frenzy=false; smack=0; }
    if(meter<=0&&!failed){ failed=true; failedAt=now; }
  }
  const ev=log.slice().sort((a,b)=>a[0]-b[0]);
  let ei=0;
  for(let t=0;t<=endT&&!failed;t+=STEP){
    while(ei<ev.length&&ev[ei][0]<=t){
      const [et,c]=ev[ei++];
      if(c===0||c===1){ down[c]++; press(c,et); }
      else if(c===2||c===3){ down[c-2]=Math.max(0,down[c-2]-1); }
      else if(c===4){ if(ready&&!frenzy){ ready=false; frenzy=true; frenzyEnd=et+FRENZY_SECS; smack=SMACK_NEED; p.frenzies++; } }
      if(failed) break;
    }
    tick(t);
  }
  const G=grade(p,failed);
  return {score:Math.round(p.score),grade:G.g,accuracy:G.r,won:!failed,failedAt,notes:notes.filter(n=>!n.bad).length,
    bull:p.bull,close:p.close,miss:p.miss,maxCombo:p.maxCombo,gold:p.gold,squeeze:p.squeeze,dodged:p.dodged,ouch:p.ouch,frenzies:p.frenzies,endT};
}
const api={replay,buildNotes,decorate,rng,MODES,LEAD};
if(typeof module!=='undefined'&&module.exports) module.exports=api; else root.CBEngine=api;
})(typeof self!=='undefined'?self:this);
