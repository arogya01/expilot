// A/A calibration of the sequential-look ship threshold (see packages/stats/src/decision.ts). Run: npx tsx scripts/peek-calibration.ts
// A/A calibration of the sequential ship threshold (normal approx of Beta posteriors).
function lcg(seed:number){let s=seed>>>0;return()=>{s=(Math.imul(s,1664525)+1013904223)>>>0;return s/2**32}}
const rnd=lcg(42);
function normal(){let u=0,v=0;while(u===0)u=rnd();v=rnd();return Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*v)}
function erf(x:number){const s=Math.sign(x);x=Math.abs(x);const t=1/(1+0.3275911*x);const y=1-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*Math.exp(-x*x);return s*y}
const Phi=(z:number)=>0.5*(1+erf(z/Math.SQRT2));
function binomNorm(n:number,p:number){return Math.max(0,Math.min(n,Math.round(n*p+Math.sqrt(n*p*(1-p))*normal())))}
const p=0.1, nMin=3841, nMax=7682, steps=100, runs=4000;
function post(n:number,c:number){const a=c+1,b=n-c+1;return{m:a/(a+b),v:a*b/((a+b)**2*(a+b+1))}}
for (const thr of [0.95,0.99,0.995,0.997,0.999]){
  let ship=0;
  for(let r=0;r<runs;r++){
    // cumulative increments
    let cn=0,cc=0,tn=0,tc=0,shipped=false;
    const inc=Math.floor(nMin/steps);
    for(let n=inc; n<=nMax && !shipped; n+=inc){
      cc+=binomNorm(inc,p);tc+=binomNorm(inc,p);cn=tn=n;
      if(n<nMin) continue;
      const a=post(cn,cc),b=post(tn,tc);
      const pb=Phi((b.m-a.m)/Math.sqrt(a.v+b.v));
      const need = n>=nMax-inc ? 0.95 : thr;
      if(pb>=need) shipped=true;
    }
    if(shipped) ship++;
  }
  console.log(thr,(ship/runs*100).toFixed(1)+"%");
}
