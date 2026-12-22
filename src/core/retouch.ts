import { AppError } from "./errors";
import type { Bounds } from "../types";
import type { RgbaImage } from "./image-result";

export type XY = {x:number; y:number};
const labels = {
  paint:"画笔", dodge:"减淡", burn:"加深", clone:"仿制", heal:"纹理修复", spotHeal:"污点修复",
  smooth:"柔化", sharpen:"细节锐化", push:"局部推移", pinch:"收缩", bloat:"膨胀",
};
export type Brush = {
  points:XY[]; radius:number; hardness?:number; opacity?:number; separate?:boolean;
};
export type Retouch = Brush & {
  mode:keyof typeof labels; source?:XY; colorHex?:string; name?:string; strength?:number;
};
type Canvas = Pick<Bounds,"width"|"height">;
const clamp = (x:number, max:number) => Math.min(max, Math.max(0,x));
const bad = (message:string) => new AppError("PS_RETOUCH", message);
const inside = (p:XY, doc:Canvas) => p.x>=0 && p.y>=0 && p.x<doc.width && p.y<doc.height;

export function brushBounds(doc:Canvas, brush:Brush, padding = 0):Bounds {
  const xs = brush.points.map(p=>p.x), ys = brush.points.map(p=>p.y);
  if (!brush.points.every(p=>inside(p,doc))) throw bad("笔触坐标超出画布，请用原图像素坐标。");
  const r = Math.ceil(brush.radius + padding);
  const x = Math.max(0,Math.floor(Math.min(...xs))-r), y = Math.max(0,Math.floor(Math.min(...ys))-r);
  const width = Math.min(doc.width, Math.ceil(Math.max(...xs))+r+1)-x;
  const height = Math.min(doc.height, Math.ceil(Math.max(...ys))+r+1)-y;
  if (width*height>4194304) throw bad("本次局部取样超过 419 万像素，请分区域操作。");
  return {x,y,width,height};
}

export interface SampleCluster {
  area: Bounds;
  items: { index: number; point: XY }[];
}

const MAX_CLUSTER_PIXELS = 262144; // 512x512 cap per clustered read; keeps distant points independent.

export function sampleClusters(doc: Canvas, points: XY[], radius = 0): SampleCluster[] {
  if (!points.every(p => inside(p, doc))) throw bad("笔触坐标超出画布，请用原图像素坐标。");
  const r = Math.ceil(Math.max(0, radius));
  const clusters: SampleCluster[] = [];
  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    const x = Math.max(0, Math.floor(point.x) - r);
    const y = Math.max(0, Math.floor(point.y) - r);
    const area: Bounds = {
      x,
      y,
      width: Math.min(doc.width, Math.ceil(point.x) + r + 1) - x,
      height: Math.min(doc.height, Math.ceil(point.y) + r + 1) - y,
    };
    const px = area.width * area.height;
    let merged = false;
    for (const cluster of clusters) {
      const left = Math.min(cluster.area.x, area.x);
      const top = Math.min(cluster.area.y, area.y);
      const right = Math.max(cluster.area.x + cluster.area.width, area.x + area.width);
      const bottom = Math.max(cluster.area.y + cluster.area.height, area.y + area.height);
      const combined = (right - left) * (bottom - top);
      const separate = cluster.area.width * cluster.area.height + px;
      if (combined <= MAX_CLUSTER_PIXELS && combined <= separate * 2) {
        cluster.area = { x: left, y: top, width: right - left, height: bottom - top };
        cluster.items.push({ index, point });
        merged = true;
        break;
      }
    }
    if (!merged) clusters.push({ area, items: [{ index, point }] });
  }
  return clusters;
}

export function retouchBounds(doc:Canvas, brush:Retouch) {
  const {mode, source, radius:r} = brush;
  const pad = mode==="spotHeal" ? Math.ceil(2.8*r)+2 :
    ["heal","smooth","sharpen"].includes(mode) ? Math.ceil(r/2)+2 :
    ["push","pinch","bloat"].includes(mode) ? Math.ceil(r)+2 : 0;
  const points = [...brush.points];
  if (source) {
    const first = points[0];
    points.push(...brush.points.map(p=>({x:p.x+source.x-first.x,y:p.y+source.y-first.y})));
  }
  return brushBounds(doc, {...brush,points},pad);
}

// Distance to each segment, rather than successive paint dabs. Opacity is
// independent of the spacing between control points, including at corners.
export function strokeCoverage(b:Brush, area:Bounds, selection?:Uint8Array) {
  const {width:w,height:h} = area;
  if (selection && selection.length!==w*h) throw bad("选区与笔触范围不匹配。");
  const alpha = new Float32Array(w*h);
  const r=b.radius, hard=(b.hardness??35)*.01, opacity=(b.opacity??100)*.01;
  let work=0;
  for(let n=0;n<b.points.length;n++){
    const p=b.points[n], q=b.separate||!n?p:b.points[n-1];
    const x0=p.x-area.x, y0=p.y-area.y, dx=q.x-p.x, dy=q.y-p.y;
    const d2=dx*dx+dy*dy;
    const left=Math.max(0,Math.floor(x0+Math.min(0,dx)-r));
    const right=Math.min(w-1,Math.ceil(x0+Math.max(0,dx)+r));
    const top=Math.max(0,Math.floor(y0+Math.min(0,dy)-r));
    const bottom=Math.min(h-1,Math.ceil(y0+Math.max(0,dy)+r));
    work+=(right-left+1)*(bottom-top+1);
    if(work>32000000)throw bad("笔触过密，请分段绘制或减少控制点。");
    for(let y=top;y<=bottom;y++)for(let x=left;x<=right;x++){
      const t=d2?clamp(((x-x0)*dx+(y-y0)*dy)/d2,1):0;
      const a=x-x0-t*dx, c=y-y0-t*dy, dist=Math.sqrt(a*a+c*c)/r;
      if(dist>=1)continue;
      const v=dist<=hard?1:(1-dist)/(1-hard);
      const i=y*w+x;
      alpha[i]=Math.max(alpha[i],v*v*(3-2*v)*opacity*(selection?selection[i]/255:1));
    }
  }
  if(!alpha.some(v=>v>0)) throw bad("笔触未覆盖有效选区，未写入。");
  return alpha;
}

export function sampleColors(image:RgbaImage, area:Bounds, points:XY[], radius=0) {
  const data=image.pixels16??image.pixels, max=image.pixels16?65535:255;
  return points.map(({x,y})=>{
    let red=0,green=0,blue=0,weight=0,count=0;
    for(let j=-radius;j<=radius;j++)for(let i=-radius;i<=radius;i++){
      const u=x+i-area.x, v=y+j-area.y;
      if(u<0||v<0||u>=area.width||v>=area.height)continue;
      const k=(v*area.width+u)*4, a=data[k+3]/max;
      red+=data[k]*a;green+=data[k+1]*a;blue+=data[k+2]*a;weight+=a;count++;
    }
    const rgb=[red,green,blue].map(value=>weight?Math.round(value*255/(weight*max)):0);
    return {x,y,alpha:count?Number((weight/count).toFixed(4)):0,
      hex:weight?"#"+rgb.map(v=>v.toString(16).padStart(2,"0")).join("").toUpperCase():null,rgb};
  });
}

export function renderRetouch(image:RgbaImage, area:Bounds, b:Retouch, selection?:Uint8Array) {
  const {width:w,height:h}=area, {mode,radius:r}=b;
  const src=image.pixels16??image.pixels, max=image.pixels16?65535:255;
  if(image.width!==w||image.height!==h||src.length!==w*h*4) throw bad("取样像素不完整。");
  const origin=b.points[0], cx=origin.x-area.x, cy=origin.y-area.y;
  const delta=mode==="push"?{x:b.points[1].x-origin.x,y:b.points[1].y-origin.y}:{x:0,y:0};
  const warp=["push","pinch","bloat"].includes(mode);
  const coverage=strokeCoverage({...b,points:warp?[origin]:b.points,
    opacity:b.opacity??(["dodge","burn"].includes(mode)?20:100),
    hardness:b.hardness??(mode==="spotHeal"?65:35)},area,selection);
  const out=image.pixels16?new Uint16Array(src.length):new Uint8Array(src.length);
  const strength=(b.strength??50)/100;
  const index=(x:number,y:number)=>4*(clamp(y,h-1)*w+clamp(x,w-1));
  const bilinear=(x:number,y:number,c:number)=>{
    const l=Math.floor(x), t=Math.floor(y), u=x-l,v=y-t;
    return (1-v)*((1-u)*src[index(l,t)+c]+u*src[index(l+1,t)+c])+
      v*((1-u)*src[index(l,t+1)+c]+u*src[index(l+1,t+1)+c]);
  };
  let dx=(b.source?.x??origin.x)-origin.x,dy=(b.source?.y??origin.y)-origin.y;
  const correction=[0,0,0];
  if(mode==="heal"||mode==="spotHeal"){
    // Choose the donor whose perimeter matches the untouched skin. Only
    // compare opaque pixels, then remove the mean colour offset at the seam.
    let best=Infinity;
    const count=mode==="heal"?1:24;
    for(let n=0;n<count;n++){
      const angle=n*2*Math.PI/count;
      const ox=count===1?dx:Math.round(2.35*r*Math.cos(angle));
      const oy=count===1?dy:Math.round(2.35*r*Math.sin(angle));
      const diff=[0,0,0];
      let samples=0,sum=0;
      for(const p of b.points) for(let j=0;j<48;j++){
        const theta=j*Math.PI/24;
        const x=Math.round(p.x-area.x+r*Math.cos(theta)), y=Math.round(p.y-area.y+r*Math.sin(theta));
        if(x<0||x>=w||y<0||y>=h||x+ox<0||x+ox>=w||y+oy<0||y+oy>=h)continue;
        const k=index(x,y), m=index(x+ox,y+oy);
        if(!src[k+3]||!src[m+3])continue;
        for(let c=0;c<3;c++){const d=src[k+c]-src[m+c];diff[c]+=d;sum+=d*d;}
        samples++;
      }
      if(samples<12)continue;
      const means=diff.map(v=>v/samples);
      const score=sum/samples-.8*means.reduce((s,v)=>s+v*v,0);
      if(score<best){best=score;dx=ox;dy=oy;correction.splice(0,3,...means);}
    }
    if(!Number.isFinite(best))throw bad("找不到有效的修复源，请改用仿制并指定取样点。");
  }
  const paint=[1,3,5].map(i=>parseInt((b.colorHex??"#000000").slice(i,i+2),16)*max/255);
  const step=Math.max(1,Math.round(r/10));
  let painted=0;
  for(let i=0;i<w*h;i++){
    let a=coverage[i];
    if(!a)continue;
    const x=i%w,y=Math.floor(i/w),k=i*4;
    let sx=x,sy=y;
    const donor=mode==="clone"||mode==="heal"||mode==="spotHeal";
    if(donor){sx+=dx;sy+=dy;}
    if(warp) {
      const u=x-cx,v=y-cy;
      const weight=clamp(1-(u*u+v*v)/(r*r),1)**2;
      const scale=mode==="push"?0:(mode==="pinch"?1:-1)*strength*.55;
      sx+=(u*scale-delta.x)*weight;
      sy+=(v*scale-delta.y)*weight;
    }
    if(sx<0||sx>w-1||sy<0||sy>h-1)continue;
    if(mode!=="paint")a*=Math.min(src[k+3],bilinear(sx,sy,3))/max;
    if(a*max<.5)continue;
    for(let c=0;c<3;c++){
      const v=src[k+c];
      let value=v;
      if(mode==="paint")value=paint[c];
      else if(mode==="dodge")value=v+v*(1-v/max);
      else if(mode==="burn")value=v*v/max;
      else if(warp||donor)value=bilinear(sx,sy,c)+correction[c];
      else if(mode==="smooth"||mode==="sharpen"){
        let sum=0,total=0;
        for(let j=-1;j<=1;j++)for(let l=-1;l<=1;l++){
          const off=index(x+l*step,y+j*step), z=src[off+c];
          const weight=(l?1:2)*(j?1:2)*(src[off+3]/max)/(1+((z-v)*12/max)**2);
          sum+=weight*z;total+=weight;
        }
        if(total)value=v+(sum/total-v)*strength*(mode==="smooth"?1:-2);
      }
      out[k+c]=Math.round(clamp(value,max));
    }
    out[k+3]=Math.round(a*max);painted++;
  }
  if(!painted)throw bad("未取得可写入的像素，请检查透明区域、选区和取样点。");
  const result:RgbaImage={width:w,height:h,pixels:out instanceof Uint8Array?out:Uint8Array.from(out,v=>Math.round(v/257))};
  if(out instanceof Uint16Array)result.pixels16=out;
  return {image:result,painted,name:b.name||"Work · "+labels[mode],area};
}
