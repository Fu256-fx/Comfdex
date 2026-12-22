// Rectangular return seams. Caller supplies the same RGB renderer and spline
// used by the main fit; this module never writes pixels, alpha or Photoshop.
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
const smooth=t=>{t=clamp(t,0,1);return t*t*(3-2*t);};
const effective=samples=>samples.reduce((sum,s)=>sum+s.weight,0);
function lowPixels(snapshot) {
  const {width:w,height:h,components:c,data}=snapshot;
  const temp=new Float32Array(w*h*4),sums=new Float32Array(temp.length),rgb=new Float32Array(w*h*3);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)for(let k=-2;k<=2;k++) {
    const from=(y*w+clamp(x+k,0,w-1))*c,to=(y*w+x)*4,a=c===4?data[from+3]/255:1;
    for(let ch=0;ch<3;ch++)temp[to+ch]+=data[from+ch]*a;
    temp[to+3]+=a;
  }
  for(let y=0;y<h;y++)for(let x=0;x<w;x++) {
    const to=(y*w+x)*4;
    for(let k=-2;k<=2;k++){const from=(clamp(y+k,0,h-1)*w+x)*4;for(let ch=0;ch<4;ch++)sums[to+ch]+=temp[from+ch];}
    for(let ch=0;ch<3;ch++)rgb[(y*w+x)*3+ch]=sums[to+ch]/Math.max(1e-6,sums[to+3]);
  }
  return rgb;
}
function createSeamContext(ref,target,edgeSides,engine) {
  const sides=['left','top','right','bottom'].filter(k=>edgeSides?.[k]===true);
  if(!sides.length)return null;
  const w=target.width,h=target.height,band=Math.max(3,Math.min(48,Math.round(Math.min(w,h)*.12)));
  const tile=Math.max(12,Math.min(32,Math.floor(Math.min(w,h)/8)));
  const refLow=lowPixels(ref),targetLow=lowPixels(target);
  const distances=index=>({left:index%w,right:w-1-index%w,top:Math.floor(index/w),bottom:h-1-Math.floor(index/w)});
  const distance=index=>{const d=distances(index);return Math.min(...sides.map(k=>d[k]));};
  const train=[],validation=[],audit=[];
  const area=Math.min(w*h,band*sides.reduce((sum,k)=>sum+(['top','bottom'].includes(k)?w:h),0));
  const stride=Math.max(1,Math.ceil(Math.sqrt(area/14000)));
  const positions=size=>{const out=[];for(let i=0;i<size;i+=stride)out.push(i);if(out[out.length-1]!==size-1)out.push(size-1);return out;};
  const validAxis=(v,size)=>!(v>=tile&&v%tile<3)&&!(Math.floor(v/tile)<Math.floor((size-1)/tile)&&v%tile>=tile-3);
  for(const y of positions(h))for(const x of positions(w)) {
    const index=y*w+x;
    if(distance(index)>=band||!validAxis(x,w)||!validAxis(y,h))continue;
    const alpha=s=>s.components===4?s.data[index*4+3]/255:1;
    const a=Math.min(alpha(ref),alpha(target));
    if(a<.125)continue;
    const luma=(p,i)=>p[i*3]*.2126+p[i*3+1]*.7152+p[i*3+2]*.0722;
    const gradient=p=>[luma(p,y*w+clamp(x+2,0,w-1))-luma(p,y*w+clamp(x-2,0,w-1)),
      luma(p,clamp(y+2,0,h-1)*w+x)-luma(p,clamp(y-2,0,h-1)*w+x)];
    const rg=gradient(refLow),tg=gradient(targetLow),rn=Math.hypot(...rg),tn=Math.hypot(...tg);
    if(rn>4&&tn>4&&rg[0]*tg[0]+rg[1]*tg[1]<0)continue;
    const sample={index,weight:a*a,ref:Array.from(refLow.subarray(index*3,index*3+3)),target:Array.from(targetLow.subarray(index*3,index*3+3))};
    const split=(Math.floor(x/tile)+2*Math.floor(y/tile))%5;
    (split===0?audit:split===1?validation:train).push(sample);
  }
  const ready=effective(train)>=60&&effective(validation)>=20&&effective(audit)>=20;
  const context={active:ready,sides,band,train,validation,audit,distance,
    reason:ready?'':'接缝有效样本不足，保留原校色方案'};
  if(!ready)return context;
  context.candidate=(base,width,extraValidation=[])=>{
    const profiles=sides.map(side=>{
      const length=['top','bottom'].includes(side)?w:h,knots=Math.max(4,Math.min(12,Math.floor(length/64)+1)),n=knots*8;
      const basis=(index,rgb)=>{
        const d=distances(index)[side],t=(['top','bottom'].includes(side)?index%w:Math.floor(index/w))/Math.max(1,length-1);
        const q=Math.min(knots-1.000001,t*(knots-1)),j=Math.floor(q),f=q-j;
        const color=[1,(rgb[0]-rgb[1])/64,(rgb[2]-rgb[1])/64,(rgb[0]+rgb[1]+rgb[2])/384-1],row=[];
        for(const [k,v]of [[j,1-f],[j+1,f]])for(let normal=0;normal<2;normal++)for(let ch=0;ch<4;ch++)row.push([k*8+normal*4+ch,v*color[ch]*(normal?d/width:1)]);
        return row;
      };
      const a=Array.from({length:3},()=>Array.from({length:n},()=>Array(n).fill(0))),b=Array.from({length:3},()=>Array(n).fill(0));
      let support=0;
      for(const s of train) {
        const d=distances(s.index)[side],envelope=1-smooth(distance(s.index)/width),sideWeight=1-smooth(d/width);
        if(sideWeight<=0||envelope<=0)continue;
        const p=engine.predict(s.target,base,s.index),row=basis(s.index,s.target).map(([i,v])=>[i,v*envelope]);
        support+=s.weight*sideWeight;
        for(let ch=0;ch<3;ch++) {
          const delta=s.ref[ch]-p[ch],weight=s.weight*sideWeight*Math.min(1,16/Math.max(1,Math.abs(delta))),value=clamp(delta,-48,48);
          for(const[i,xi]of row){b[ch][i]+=xi*value*weight;for(const[j,xj]of row)a[ch][i][j]+=xi*xj*weight;}
        }
      }
      const coefficients=a.map((m,ch)=>{for(let i=0;i<n;i++)m[i][i]+=4;return support>=12?engine.solve(m,b[ch])||Array(n).fill(0):Array(n).fill(0);});
      return {side,basis,coefficients};
    });
    const local=[];
    for(let ch=0;ch<3;ch++)for(const direction of [1,-1]) {
      const name=`边缘接缝 ${['R','G','B'][ch]}${direction>0?'+':'−'}`;
      const curves=[0,1,2].map(c=>[{horizontal:0,vertical:c===ch&&direction>0?255:0},
        {horizontal:255,vertical:c===ch&&direction<0?0:255}]);
      local.push({kind:'curves',name,curves,luts:curves.map(engine.curveLut),mask:{name,width:w,height:h,data:new Uint8Array(w*h)}});
    }
    const fillAt=index=>{
      const minDistance=distance(index),envelope=1-smooth(minDistance/width);
      if(envelope<=0||(target.components===4&&target.data[index*4+3]===0))return;
      const rgb=Array.from(targetLow.subarray(index*3,index*3+3)),p=engine.predict(rgb,base,index),d=distances(index);
      const values=[0,0,0];let weight=0;
      for(const profile of profiles) {
        const k=1-smooth(d[profile.side]/width);if(k<=0)continue;
        const row=profile.basis(index,rgb);weight+=k;
        for(let ch=0;ch<3;ch++)values[ch]+=k*row.reduce((sum,[i,v])=>sum+v*profile.coefficients[ch][i],0);
      }
      for(let ch=0;ch<3;ch++) {
        const delta=clamp(envelope*values[ch]/Math.max(1e-6,weight),-48,48),positive=delta>0;
        const capacity=positive?255-p[ch]:p[ch];
        local[ch*2].mask.data[index]=0;local[ch*2+1].mask.data[index]=0;
        local[ch*2+(positive?0:1)].mask.data[index]=Math.round(255*clamp(Math.abs(delta)/Math.max(1,capacity),0,1));
      }
    };
    for(const s of validation)fillAt(s.index);
    for(const s of extraValidation)fillAt(s.index);
    return {local,band:width,materialize(){for(let i=0;i<w*h;i++)fillAt(i);}};
  };
  return context;
}
module.exports={createSeamContext};
