import { configureTileFilter, uploadPhoto, type GL, type PhotoTile } from "./image-tiles";

export type Frame = { x:number; y:number; w:number; h:number; wipe:number };
function gpu(gl:GL, photos:HTMLImageElement[]) {
  const program=gl.createProgram()!;
  const buffer=gl.createBuffer()!;
  const layers:PhotoTile[][]=[];
  function dispose(){
    for(const layer of layers)for(const t of layer)gl.deleteTexture(t.texture);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  }
  function shader(type:number,src:string){
    const s=gl.createShader(type)!;
    gl.shaderSource(s,src);gl.compileShader(s);
    gl.attachShader(program,s);gl.deleteShader(s);
  }
  try {
    shader(gl.VERTEX_SHADER,`attribute vec2 corner;
      uniform vec4 rect,tex; varying vec2 uv;
      void main(){vec2 p=rect.xy+corner*rect.zw;
        gl_Position=vec4(p.x*2.-1.,1.-p.y*2.,0.,1.);
        uv=tex.xy+corner*tex.zw;}`);
    shader(gl.FRAGMENT_SHADER,`precision highp float; varying vec2 uv; uniform sampler2D photo;
      void main(){gl_FragColor=texture2D(photo,uv);}`);
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program)||"GPU 着色器不可用");
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([0,0,0,1,1,0,1,1]),gl.STATIC_DRAW);
    const corner=gl.getAttribLocation(program,"corner");
    gl.enableVertexAttribArray(corner);gl.vertexAttribPointer(corner,2,gl.FLOAT,false,0,0);
    const rect=gl.getUniformLocation(program,"rect"),tex=gl.getUniformLocation(program,"tex");
    for(const photo of photos)layers.push(uploadPhoto(gl,photo));
    return {dispose,replace(photo:HTMLImageElement){
      const next=uploadPhoto(gl,photo);
      for(const t of layers[0])gl.deleteTexture(t.texture);
      layers[0]=next;
    },draw({x,y,w,h,wipe}:Frame){
      const W=gl.drawingBufferWidth,H=gl.drawingBufferHeight;
      gl.viewport(0,0,W,H);
      gl.disable(gl.SCISSOR_TEST);gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.SCISSOR_TEST);
      layers.forEach((tiles,i)=>{
        const l=i?0:wipe,r=i?wipe:W;
        if(r<=l)return;
        gl.scissor(l,0,r-l,H);
        const {naturalWidth:iw,naturalHeight:ih}=photos[i];
        configureTileFilter(gl,tiles,w/iw);
        for(const t of tiles){
          const a=t.x/iw,b=t.y/ih,c=t.w/iw,d=t.h/ih;
          const X=x+a*w,Y=y+b*h;
          if(X>=r||X+c*w<=l||Y>=H||Y+d*h<=0)continue;
          gl.uniform4f(rect,X/W,Y/H,c*w/W,d*h/H);
          gl.uniform4f(tex,(a-t.origin[0])/t.extent[0],(b-t.origin[1])/t.extent[1],c/t.extent[0],d/t.extent[1]);
          gl.bindTexture(gl.TEXTURE_2D,t.texture);
          gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
        }
      });
    }};
  } catch(error){dispose();throw error;}
}

// All geometry uses physical display pixels, including anchored pointer deltas.
export function photoViewport(host:HTMLElement,photos:HTMLImageElement[],report:(zoom:number)=>void,create?: (gl:GL)=>{draw:(frame:Frame)=>void;dispose:()=>void;replace?:(photo:HTMLImageElement)=>void}){
  const canvas=document.createElement("canvas");
  canvas.setAttribute("aria-label","原图与工作流效果");
  host.prepend(canvas);
  const opts={antialias:false,depth:false,premultipliedAlpha:false};
  const gl=(canvas.getContext("webgl2",opts)||canvas.getContext("webgl",opts)) as GL|null;
  const ctx=gl?null:canvas.getContext("2d");
  let renderer:ReturnType<NonNullable<typeof create>>|undefined;
  const {naturalWidth:w,naturalHeight:h}=photos[1]??photos[0];
  let dx=0,dy=0,z=0,scale=1,lastScale=-1,split=0,raf=0,lost=false,visible=true;
  function draw(){
    raf=0;
    if(document.hidden||lost||!visible)return;
    const ratio=window.devicePixelRatio||1;
    const W=Math.round(host.clientWidth*ratio),H=Math.round(host.clientHeight*ratio);
    if(!W||!H)return;
    if(canvas.width!==W)canvas.width=W;
    if(canvas.height!==H)canvas.height=H;
    scale=z||Math.min(W/w,H/h,1);
    const width=w*scale,height=h*scale;
    dx=Math.min((W+width)*.48,Math.max(-(W+width)*.48,dx));
    dy=Math.min((H+height)*.48,Math.max(-(H+height)*.48,dy));
    const x=Math.round((W-width)/2+dx),y=Math.round((H-height)/2+dy);
    const wipe=Math.round(split*W);
    const quantized=Math.round(scale*1000);
    if(quantized!==lastScale){lastScale=quantized;report(scale);}
    if(gl){
      try{
        renderer??=create?create(gl):gpu(gl,photos);
        renderer.draw({x,y,w:width,h:height,wipe});
      }catch(error){
        lost=true;
        canvas.setAttribute("aria-label",String(error));
        host.dispatchEvent(new CustomEvent("previewerror",{detail:String(error)}));
      }
    }else if(create){
      lost=true;
      host.dispatchEvent(new CustomEvent("previewerror",{detail:"需要 WebGL2 支持。"}));
    }else if(ctx){
      ctx.clearRect(0,0,W,H);
      photos.forEach((img,i)=>{
        ctx.save();ctx.beginPath();ctx.rect(i?0:wipe,0,i?wipe:W-wipe,H);ctx.clip();
        ctx.imageSmoothingEnabled=width/img.naturalWidth<.999;ctx.drawImage(img,x,y,width,height);ctx.restore();
      });
    }
  }
  function queue(){if(!raf&&!lost&&visible&&!document.hidden)raf=requestAnimationFrame(draw);}
  function zoom(next:number,x=0,y=0){
    const current=z||scale;
    z=Math.max(Math.min(.005,current),Math.min(next,16));
    dx=x+(dx-x)*z/current;dy=y+(dy-y)*z/current;queue();
  }
  function wheel(e:WheelEvent){
    e.preventDefault();
    const b=host.getBoundingClientRect(),d=window.devicePixelRatio||1;
    zoom((z||scale)*Math.exp(-e.deltaY*.002),(e.clientX-b.left-b.width/2)*d,(e.clientY-b.top-b.height/2)*d);
  }
  function onLost(e:Event){e.preventDefault();lost=true;renderer=undefined;}
  function restore(){lost=false;queue();}
  const observer=new ResizeObserver(queue);
  observer.observe(host);
  const visibility=typeof IntersectionObserver==="function"?new IntersectionObserver(([e])=>{visible=e.isIntersecting;queue();}):null;
  visibility?.observe(host);
  document.addEventListener("visibilitychange",queue);
  window.addEventListener("resize",queue);
  canvas.addEventListener("webglcontextlost",onLost);
  canvas.addEventListener("webglcontextrestored",restore);
  host.addEventListener("wheel",wheel,{passive:false});
  queue();
  return {zoom,queue,replace(photo:HTMLImageElement){
      if(photos[0]===photo)return;
      renderer?.replace?.(photo);photos[0]=photo;queue();
    },fit(){z=dx=dy=0;queue();},wipe(fraction:number){split=fraction;queue();},
    pan(x:number,y:number){const d=window.devicePixelRatio||1;dx+=x*d;dy+=y*d;queue();},
    dispose(){
      observer.disconnect();visibility?.disconnect();cancelAnimationFrame(raf);
      host.removeEventListener("wheel",wheel);
      document.removeEventListener("visibilitychange",queue);
      window.removeEventListener("resize",queue);
      canvas.removeEventListener("webglcontextlost",onLost);
      canvas.removeEventListener("webglcontextrestored",restore);
      renderer?.dispose();canvas.remove();
    }};
}
