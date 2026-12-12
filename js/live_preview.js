import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
const TYPE = "LiveSamplerPreview";
const monitors = new Set();
let executing = null, busy = false, submitting = false, interrupting = false;
let latestProgress = null;
const capturing = new Set();
let autoPending = null;
function finishAuto(){
 if(!autoPending || busy || submitting) return;
 const n=autoPending; autoPending=null;
 if(active(n)) void decodeSource(n);
}
const root = () => app.rootGraph ?? app.graph;
const idOf = v => typeof v === "string" || typeof v === "number" ? String(v) : null;
function active(n) { let g=n.graph; const seen=new Set(); while(g && !seen.has(g)){ if(g===root() || g===app.graph) return true; seen.add(g); g=g.parentGraph ?? g._subgraph_node?.graph ?? g.subgraphNode?.graph; } return false; }
function redraw(){ app.graph?.setDirtyCanvas(true,true); app.canvas?.setDirty?.(true,true); }
async function executeSource(node) {
    if (busy || submitting || !node.properties.source) return;
    const target = String(node.properties.source);
    submitting = true;
    try {
        if (node.sourceGraph && node.sourceGraph !== root()) throw new Error("Workflow changed; capture a new preview.");
        const prompt = await app.graphToPrompt();
        if (!Object.hasOwn(prompt.output ?? {}, target)) throw new Error("Source not found in current prompt.");
        console.info("[LiveSamplerPreview] Partial execution target:", target, prompt.output[target]);
        node.status = "Submitting " + target;
        redraw();
        // Preserve the native queue lifecycle, including seed widget callbacks.
        // Intercept only this submission and require the expected partial target.
        const original = api.queuePrompt;
        let intercepted = false;
        const wrapper = async function(number, payload, options, ...rest) {
            const targets = Array.isArray(options) ? options : options?.partialExecutionTargets;
            if (!Array.isArray(targets) || targets.length !== 1 || String(targets[0]) !== target) {
                throw new Error("Unexpected queue target; refusing to submit full workflow.");
            }
            if (!Object.hasOwn(payload?.output ?? {}, target)) throw new Error("Source missing from serialized prompt.");
            intercepted = true;
            const marker = "__lsp_source__:" + target;
            const next = Array.isArray(options) ? [marker] : {...options, partialExecutionTargets: [marker]};
            return original.call(this, number, payload, next, ...rest);
        };
        api.queuePrompt = wrapper;
        try {
            const accepted = await app.queuePrompt(0, 1, [target]);
            node.status = !intercepted ? "Queue hook not reached" : accepted === false ? "Rejected; check console" : "Submitted; check queue";
        } finally {
            if (api.queuePrompt === wrapper) api.queuePrompt = original;
        }
    } catch (error) {
        node.status = String(error.message ?? error);
        console.error("[LiveSamplerPreview] Execute Source failed", error);
    } finally {
        submitting = false;
        redraw();
        finishAuto();
    }
}

async function interruptSource(node) {
    if (!busy || interrupting) return;
    interrupting = true;
    try { await api.interrupt(); node.status = "Interrupt requested"; }
    catch (error) { node.status = String(error.message ?? error); console.error(error); }
    finally { interrupting = false; redraw(); }
}


async function decodeSource(node){
 if(busy||submitting||!node.properties.source)return;
 submitting=true;
 try{node.syncSource();const target=String(node.id);const prompt=await app.graphToPrompt();if(!Object.hasOwn(prompt.output??{},target))throw Error("Decode requires a root-level preview node");await app.queuePrompt(0,1,[target]);}
 catch(e){node.status=String(e.message??e);console.error(e);}finally{submitting=false;redraw();finishAuto();}
}
function receivePreview(event) {
    const d=event.detail, blob=d instanceof Blob?d:d?.blob??d?.image;
    if (!(blob instanceof Blob)) return;
    const source=idOf(d?.metadata?.node_id??d?.metadata?.node??d?.node_id??d?.node)??executing;
    if(source===null) return;
    // Only follow sources confirmed by our sampler callback.
    if (!capturing.has(source)) return;
    const targets=[];
    for(const n of monitors){
        if(!active(n) || (n.properties.locked && String(n.properties.source)!==source)) continue;
        n.properties.source=source; n.syncSource(); n.sourceGraph=root(); n.status="Sampling";
        if(latestProgress?.node===source) n.progress=latestProgress;
        else if(n.progress?.node!==source) n.progress=null;
        targets.push([n,++n.revision]);
    }
    if(!targets.length) return;
    const url=URL.createObjectURL(blob), img=new Image();
    img.onload=()=>{ URL.revokeObjectURL(url); for(const [n,r] of targets) if(n.revision===r) {n.preview=img;n.imgs=[];n.imageIndex=null;} redraw(); };
    img.onerror=()=>URL.revokeObjectURL(url); img.src=url; redraw();
}
// Keep native image metadata and selection, but disable the duplicate canvas widget.
function suppressNativePreview(node) {
    for (const widget of node.widgets ?? []) {
        if (widget.name !== "$$canvas-image-preview") continue;
        if (widget._lspSuppressed) continue;
        widget._lspSuppressed = true;
        widget.draw = () => {};
        widget.drawWidget = () => {};
        widget.mouse = () => false;
        widget.onPointerDown = () => false;
        widget.onClick = () => {};
        widget.computeSize = () => [0, 0];
        widget.computeLayoutSize = () => ({minHeight: 0, minWidth: 0, maxHeight: 0});
    }
}
function rounded(ctx,x,y,w,h,r,fill){ctx.fillStyle=fill;ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fill();}
app.registerExtension({
 name:"LiveSamplerPreview.POC",
 beforeRegisterNodeDef(nodeType, nodeData){
  if(nodeData.name !== TYPE) return;
  const proto=nodeType.prototype;
  const created=proto.onNodeCreated;
  proto.onNodeCreated=function(...args){
    const result=created?.apply(this,args);
    this.size=[320,480]; this.properties={...this.properties,source:null,locked:false,autoDecode:false};
    this.status="Waiting for source"; this.revision=0; this.preview=null; this.progress=null;
    const widget=this.widgets?.find(w=>w.name==="source");
    if(widget){widget.type="hidden";widget.computeSize=()=>[0,-4];}
    monitors.add(this); return result;
  };
  class Presentation {
   onAdded(){monitors.add(this);}
   onRemoved(){monitors.delete(this);this.revision++;}
   onConfigure(){this.sourceGraph=null;this.syncSource();this.status=this.properties.source?"Source restored":"Waiting for source";}
   syncSource(){const widget=this.widgets?.find(w=>w.name==="source");if(widget)widget.value=String(this.properties.source??"");}
   onExecuted(message){const item=message?.images?.[0];if(!item)return;const r=++this.revision;const im=new Image();im.onload=()=>{if(this.revision===r){this.preview=im;this.imgs=[im];this.imageIndex=0;this.status="VAE decoded";suppressNativePreview(this);redraw();}};im.onerror=()=>{if(this.revision===r){this.status="Image load failed";redraw();}};im.src=api.apiURL("/view?"+new URLSearchParams({...item,t:Date.now()}));}
   onResize(size){size[0]=Math.max(220,size[0]);size[1]=Math.max(350,size[1]);}
   layout(){const [w,h]=this.size;return {w,h,p:12,aw:w-24,top:86,ah:Math.max(1,h-86-170),lock:[w-42,48,30,30],decode:[12,h-137,w-24,25],auto:[12,h-166,w-24,24],execute:[12,h-70,w-24,34],interrupt:[12,h-29,w-24,25]};}
   onDrawForeground(ctx){
    suppressNativePreview(this);
    if(this.flags.collapsed)return;
    const {w,h,p,aw,top,ah,lock,execute,interrupt}=this.layout();
    ctx.save();ctx.font="13px sans-serif";ctx.textBaseline="middle";ctx.textAlign="left";
    ctx.fillStyle="#bfc5c4";ctx.fillText("Source ID",p,63);
    ctx.textAlign="right";ctx.fillStyle="#a4d7ae";ctx.fillText(String(this.properties.source??"—"),w-48,63,Math.max(20,w-125));
    rounded(ctx,...lock,6,this.properties.locked?"#42634b":"#303638");
    ctx.strokeStyle="#c9d4ce";ctx.lineWidth=1.5;const lx=w-27;
    ctx.strokeRect(lx-5,62,10,8);ctx.beginPath();ctx.arc(lx+(this.properties.locked?0:3),61,4,Math.PI,0);ctx.stroke();
    rounded(ctx,p,top,aw,ah,8,"#151819");
    if(this.preview){const im=this.preview,scale=Math.min(aw/im.width,ah/im.height);ctx.save();ctx.beginPath();ctx.roundRect(p,top,aw,ah,8);ctx.clip();ctx.drawImage(im,p+(aw-im.width*scale)/2,top+(ah-im.height*scale)/2,im.width*scale,im.height*scale);ctx.restore();}
    else{ctx.textAlign="center";ctx.fillStyle="#a0a7a4";ctx.fillText("Waiting for sampler preview",w/2,top+ah/2,aw-12);}
    ctx.textAlign="left";ctx.fillStyle="#c4cbca";ctx.font="12px sans-serif";ctx.fillText(this.progress?`Step ${this.progress.value} / ${this.progress.max}`:"Live preview",p,h-92);
    ctx.textAlign="right";ctx.fillText(this.status,w-p,h-92,Math.max(50,w-125));
    rounded(ctx,p,h-81,aw,5,3,"#3b4142");const f=this.progress?.max?Math.max(0,Math.min(1,this.progress.value/this.progress.max)):0;if(f)rounded(ctx,p,h-81,aw*f,5,3,"#729e80");
    const button=(r,label,color,enabled)=>{rounded(ctx,...r,7,enabled?color:"#292d2e");ctx.fillStyle=enabled?"#e5e9e7":"#777e7b";ctx.textAlign="center";ctx.font="bold 13px sans-serif";ctx.fillText(label,r[0]+r[2]/2,r[1]+r[3]/2);};
    button(this.layout().auto,this.properties.autoDecode?"Auto decode: ON":"Auto decode: OFF","#394449",true);button(this.layout().decode,"Decode Current Latent","#394449",!!this.properties.source&&!busy&&!submitting);button(execute,"▶  Execute Source","#34483b",!!this.properties.source&&!busy&&!submitting);button(interrupt,"Interrupt","#603b3b",busy&&!interrupting);ctx.restore();
   }
   onMouseDown(e,pos){if(this.flags.collapsed||e.button!==0)return;const l=this.layout(),hit=r=>pos[0]>=r[0]&&pos[0]<=r[0]+r[2]&&pos[1]>=r[1]&&pos[1]<=r[1]+r[3];
    if(hit(l.lock)){if(this.properties.source){this.properties.locked=!this.properties.locked;this.status=this.properties.locked?"Locked":"Unlocked";this.graph?.change?.();redraw();}return true;}
    if(hit(l.auto)){this.properties.autoDecode=!this.properties.autoDecode;this.graph?.change?.();redraw();return true;}if(hit(l.decode)){void decodeSource(this);return true;}if(hit(l.execute)){void executeSource(this);return true;}if(hit(l.interrupt)){void interruptSource(this);return true;}
   }
  }
  for(const key of Object.getOwnPropertyNames(Presentation.prototype)){
    if(key==="constructor")continue;
    const fn=Presentation.prototype[key], old=proto[key];
    proto[key]=function(...args){if(key==="onDrawForeground")suppressNativePreview(this);if(key==="onMouseDown")return fn.apply(this,args)||old?.apply(this,args);const result=old?.apply(this,args);const own=fn.apply(this,args);return own===undefined?result:own;};
  }
 },
 setup(){
  api.addEventListener("lsp.capture",e=>{const d=e.detail;capturing.add(String(d.source));for(const n of monitors){if(!active(n)||(n.properties.locked&&String(n.properties.source)!==String(d.source)))continue;n.properties.source=String(d.source);n.syncSource();n.sourceGraph=root();n.captured=true;n.status=d.final?"Latent ready":"Sampling";}redraw();});
  api.addEventListener("b_preview",receivePreview);api.addEventListener("b_preview_with_metadata",receivePreview);
  api.addEventListener("progress",e=>{const d=e.detail;executing=idOf(d?.node)??executing;latestProgress={...d,node:executing};for(const n of monitors)if(active(n)&&String(n.properties.source)===executing){n.progress=latestProgress;n.status="Sampling";}redraw();});
  api.addEventListener("execution_start",()=>{busy=true;executing=null;latestProgress=null;capturing.clear();for(const n of monitors)n.captured=false;redraw();});
  api.addEventListener("executing",e=>{executing=idOf(e.detail?.node??e.detail);if(executing===null){busy=false;finishAuto();}else busy=true;redraw();});
  for(const name of ["execution_success","execution_error","execution_interrupted"])api.addEventListener(name,()=>{busy=false;executing=null;for(const n of monitors)if(active(n)&&n.status==="Sampling")n.status=name==="execution_success"?"Complete":name==="execution_interrupted"?"Interrupted":"Error";redraw();if(name!=="execution_error"){const n=[...monitors].find(n=>active(n)&&n.captured&&n.properties.autoDecode);if(n){n.captured=false;autoPending=n;setTimeout(finishAuto,0);}}});
  console.info("[LiveSamplerPreview] Ready v0.5.3 experimental");
 }
});
