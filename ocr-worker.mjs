// All inputs are decoded to pixels on this device. The worker only downloads versioned recognition assets.
import * as ort from "./ort.wasm.min.mjs";
ort.env.wasm.numThreads=1;
ort.env.wasm.proxy=false;
const min=Math.min, max=Math.max, round=Math.round, ceil=Math.ceil;
const modelOptions={executionProviders:["wasm"],graphOptimizationLevel:"all"};
function rotated(src,turn){
  if(!turn)return src;
  const {width:w,height:h,data:p}=src;
  const out=new Uint8ClampedArray(p.length);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const a=(y*w+x)*4,b=((turn===1?(w-1-x)*h+y:turn===2?w*h-1-y*w-x:x*h+(h-1-y)))*4;
    out[b]=p[a];out[b+1]=p[a+1];out[b+2]=p[a+2];out[b+3]=255;
  }
  return {width:turn===2?w:h,height:turn===2?h:w,data:out};
}
function resize(image,box,w,h,buffer,stride=w,offset=0){
  const pixels=image.data, W=image.width,H=image.height;
  const sx=box.w/w,sy=box.h/h,plane=stride*h;
  for(let y=0;y<h;y++){
    for(let x=0;x<w;x++){
      const tx=min(W-1.01,max(0,box.x+(x+.5)*sx-.5)),ty=min(H-1.01,max(0,box.y+(y+.5)*sy-.5+(box.slope||0)*((x+.5)*sx-box.w/2)));
      const a=Math.floor(tx),b=Math.floor(ty),dx=tx-a,dy=ty-b;
      for(let c=0;c<3;c++){
        const i=(b*W+a)*4+2-c,j=i+4*W;
        const value=(pixels[i]*(1-dx)+pixels[i+4]*dx)*(1-dy)+(pixels[j]*(1-dx)+pixels[j+4]*dx)*dy;
        buffer[offset+c*plane+y*stride+x]=value/127.5-1;
      }
    }
  }
}
// Connected high-probability regions are expanded into slightly padded word crops.
function regions(scores,w,h,sx,sy){
  const n=w*h,seen=new Uint8Array(n),queue=new Int32Array(n);
  const result=[];
  for(let seed=0;seed<n;seed++){
    if(seen[seed] || scores[seed]<.3)continue;
    let len=1,lo=w,hi=0,top=h,bottom=0,sum=0,xx=0,xy=0,ax=0,ay=0;
    queue[0]=seed;seen[seed]=1;
    for(let j=0;j<len;j++){
      const at=queue[j],x=at%w,y=Math.floor(at/w);
      if(x<lo)lo=x;if(x>hi)hi=x;if(y<top)top=y;if(y>bottom)bottom=y;
      sum+=scores[at];xx+=x*x;xy+=x*y;ax+=x;ay+=y;
      for(let r=max(0,y-1);r<=min(h-1,y+1);r++)for(let u=max(0,x-1);u<=min(w-1,x+1);u++){
        const p=r*w+u;
        if(!seen[p] && scores[p]>=.3){queue[len++]=p;seen[p]=1;}
      }
    }
    const bw=hi-lo+1,bh=bottom-top+1;
    if(len<10||min(bw,bh)<3||sum/len<.46)continue;
    let slope=bw>2.3*bh?(xy-ax*ay/len)/(xx-ax*ax/len):0;
    if(!Number.isFinite(slope)||Math.abs(slope)>.2)slope=0;
    let t=top,b=bottom;
    if(slope){
      t=h;b=0;
      for(let j=0;j<len;j++){
        const v=Math.floor(queue[j]/w)-slope*(queue[j]%w-(lo+hi)/2);
        t=min(t,v);b=max(b,v);
      }
    }
    const ht=b-t+1, pad=1.6*(bw*ht)/(2*(bw+ht));
    const box={x:(lo-pad)*sx,y:(t-pad)*sy,w:(bw+2*pad)*sx,h:(ht+2*pad)*sy,slope:slope*sy/sx};
    if(box.w>4 && box.h>4)result.push(box);
  }
  return result;
}
async function predict(session,buf,shape){
  const t=new ort.Tensor("float32",buf,shape);
  try{
    const result=await session.run({[session.inputNames[0]]:t});
    return result[session.outputNames[0]];
  }finally{t.dispose();}
}
async function detect(session,img,limit){
  const scale=min(1.4,limit/max(img.width,img.height));
  const width=max(32,round(img.width*scale/32)*32),height=max(32,round(img.height*scale/32)*32);
  const buf=new Float32Array(width*height*3);
  resize(img,{x:0,y:0,w:img.width,h:img.height},width,height,buf);
  const out=await predict(session,buf,[1,3,height,width]);
  try{return regions(out.data,width,height,img.width/width,img.height/height);}
  finally{out.dispose();}
}
async function readRegions(session,keys,img,boxes,progress){
  const found=[];
  const ordered=boxes.slice().sort((a,b)=>a.w/a.h-b.w/b.h);
  for(let i=0;i<ordered.length;i+=6){
    const part=ordered.slice(i,i+6);
    const widths=part.map(box=>min(768,max(8,ceil(48*box.w/box.h))));
    const stride=max(64,ceil(max(...widths)/32)*32);
    const buf=new Float32Array(part.length*48*3*stride);
    part.forEach((box,k)=>resize(img,box,widths[k],48,buf,stride,k*48*3*stride));
    const out=await predict(session,buf,[part.length,3,48,stride]);
    const [,steps,d]=out.dims;
    if(d!==keys.length)throw Error("识别字典与模型不匹配");
    const probs=out.data;
    for(let k=0;k<part.length;k++){
      let last=-1,conf=0,text="",count=0;
      for(let j=0;j<steps;j++){
        const o=(k*steps+j)*d;
        let arg=0;
        for(let z=1;z<d;z++)if(probs[o+z]>probs[o+arg])arg=z;
        if(arg && arg!==last){text+=keys[arg];count++;conf+=probs[o+arg];}
        last=arg;
      }
      if(count)found.push({...part[k],text:text.trim(),score:conf/count});
    }
    out.dispose();progress?.(Math.min(i+part.length,ordered.length),ordered.length);
  }
  return found.sort((a,b)=>a.y+a.h/2-b.y-b.h/2);
}
let models;
export async function recognize(img,load,progress,limit=1280){
  if(!models)models=Promise.all(["det.onnx","rec.onnx","keys.txt"].map(async name=>{
    const bytes=await load(name);
    if(name==="keys.txt")return ["",...new TextDecoder().decode(bytes).trimEnd().split(/\r?\n/)," "];
    return ort.InferenceSession.create(bytes,modelOptions);
  }));
  const [det,rec,keys]=await models;
  let boxes=await detect(det,img,limit), turn=0;
  const vertical=boxes.filter(b=>b.h>b.w*1.75).length,horizontal=boxes.filter(b=>b.w>b.h*1.75).length;
  if(vertical>horizontal && vertical>=3){
    turn=1;img=rotated(img,turn);boxes=await detect(det,img,limit);
  }
  if(boxes.length>360)throw Error("页面文字过多，请仅保留一张报告。");
  const entries=await readRegions(rec,keys,img,boxes,progress);
  return {boxes:entries,turn};
}
if(typeof self!=="undefined" && typeof document==="undefined"){
  self.onmessage=async({data})=>{
    try{
      const load=async name=>{
        const res=await fetch(new URL("./ocr-"+name,import.meta.url),{credentials:"omit",redirect:"error"});
        if(!res.ok)throw Error("无法加载识别资源");
        return new Uint8Array(await res.arrayBuffer());
      };
      const result=await recognize(data,load,(done,total)=>self.postMessage({done,total}));
      self.postMessage({result});
    }catch(error){self.postMessage({error:String(error.message).slice(0,130)});}
  };
}
