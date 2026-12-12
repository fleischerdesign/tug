"use strict";(()=>{var T="openchamber.sdk";var Ce="data-oc-scrolling",et=`
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${Ce}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${Ce}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${Ce}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${Ce}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;function no(e){let r=e.documentElement;if(r.hasAttribute("data-oc-scrollbar-activity"))return;r.setAttribute("data-oc-scrollbar-activity","");let s=new WeakMap;e.addEventListener("scroll",d=>{let u=d.target===e?r:d.target;if(!(u instanceof Element))return;u.hasAttribute("data-oc-scrolling")||u.setAttribute("data-oc-scrolling","");let l=s.get(u);l!==void 0&&clearTimeout(l),s.set(u,setTimeout(()=>{s.delete(u),u.removeAttribute("data-oc-scrolling")},1e3))},{capture:!0,passive:!0})}var ir=`(${no.toString()})(document);`;var so=e=>{let r=[],s=0,d=0;return{push:u=>{for(r.push(u),d+=u.length;d-s>e&&r.length>1;){let l=r.shift();d-=l?.length??0,s=0}},pull:u=>{let l=0;for(;l<u.length&&r.length>0;){let R=r[0],f=Math.min(u.length-l,R.length-s);u.set(R.subarray(s,s+f),l),l+=f,s+=f,s>=R.length&&(r.shift(),d-=R.length,s=0)}u.fill(0,l)},clear:()=>{r.length=0,s=0,d=0},get size(){return d-s}}};var lo=/^[a-z][a-z0-9-]{0,39}$/;var io=e=>Object(e)===e&&!Array.isArray(e),tt=(e,r)=>Object.keys(e).every(s=>r.includes(s)),ao=e=>String(e)===e&&e.length>=1&&e.length<=60,co=e=>String(e)===e&&e.length>=1&&e.length<=80,uo=e=>{if(!Array.isArray(e)||e.length>4)return!1;let r=new Set;for(let s of e){if(!io(s)||!lo.test(s.id)||!ao(s.label)||s.disabled!==void 0&&s.disabled!==!0&&s.disabled!==!1||r.has(s.id))return!1;if(r.add(s.id),s.kind==="button"){if(!tt(s,["kind","id","label","disabled"]))return!1;continue}if(s.kind!=="select"||!tt(s,["kind","id","label","value","options","disabled"])||!co(s.value)||!Array.isArray(s.options)||s.options.length<1||s.options.length>16)return!1;let d=new Set;for(let u of s.options){if(!io(u)||!tt(u,["value","label"])||!co(u.value)||!ao(u.label)||d.has(u.value))return!1;d.add(u.value)}if(!d.has(s.value))return!1}return!0};var cr=1024*1024;var po=["{id}","{segment}","{segments+}"];var Jr=new Set(po);var _o=["turn-finished","turn-failed","permission-asked","question-asked","turn-started","session-created","session-archived","session-deleted"];var Qr=new Set(_o);var ot=e=>"bytes"in e?e.bytes.byteLength:e.content.length,Eo=(e,r)=>{if(e.path!==r.path||e.readOnly!==r.readOnly)return!1;if(e.encoding==="text"||r.encoding==="text")return e.encoding==="text"&&r.encoding==="text"&&e.content===r.content;if(e.bytes.byteLength!==r.bytes.byteLength)return!1;for(let s=0;s<e.bytes.byteLength;s+=1)if(e.bytes[s]!==r.bytes[s])return!1;return!0};var To=/^[A-Za-z0-9_-]{1,80}$/;var So=["left","right","top","bottom"];var fo=(e,r=0,s={remaining:16e3})=>{if(--s.remaining<0||r>=32)return!1;if(e===null)return!0;let d=Array.isArray(e)?e:Object(e)===e?Object.values(e):[];for(let u of d)if(!fo(u,r+1,s))return!1;return!0},rt=e=>{if(e===null||e===!0||e===!1)return!0;if(Array.isArray(e))return Object.keys(e).every(r=>/^(0|[1-9]\d*)$/.test(r)&&Number(r)<e.length)&&e.every(rt);if(Object(e)===e){let r=Object.getPrototypeOf(e);return(r===null||r===Object.prototype)&&Object.values(e).every(rt)}return String(e)===e||Number.isFinite(e)},nt=e=>{try{return String(e.id)!==e.id||!To.test(e.id)||!Number.isFinite(e.anchor.x)||Math.abs(e.anchor.x)>1e5||!Number.isFinite(e.anchor.y)||Math.abs(e.anchor.y)>1e5||!Number.isFinite(e.anchor.width)||!Number.isFinite(e.anchor.height)||e.anchor.width<=0||e.anchor.height<=0||e.anchor.width>1e5||e.anchor.height>1e5||!Number.isInteger(e.width)||e.width<160||e.width>640||!Number.isInteger(e.height)||e.height<48||e.height>480||e.side!==void 0&&!So.includes(e.side)||e.focus!==void 0&&e.focus!==!0&&e.focus!==!1||!fo(e.data)||!rt(e.data)?!1:JSON.stringify(e.data).length<=16e3}catch{return!1}};var Ao=/^[0-9a-f]{7,64}$/i,Oo=e=>Ao.test(e),st=255,Ro=(e,r,s)=>({openCommit:d=>Oo(d)?e({channel:T,v:1,type:"open-commit",id:r(),payload:{sha:d}}):s("Commit id must be 7 to 64 hex characters."),openWalkthrough:({base:d})=>{let u=d.trim();return!u||u.length>st?s(`Base must contain 1 to ${st} characters.`):e({channel:T,v:1,type:"open-walkthrough",id:r(),payload:{base:u}})}});var at=2e3;var mo=["file","directory","other","missing"],ct=e=>!!(e&&"sessionId"in e),dt=e=>!!(e&&"sent"in e&&!("sessionId"in e));var Me=500,ye=32e3,Io=16e3,go=128,xo=200,bo=2e3,ko=16e3,Uo=80,Co=200,Mo=16e3;var yo=2e3;var lt=2e4,Ne=1024,ve=2e6;var Le=64e3,Pe=8e3,ut=4e3;var pt=96e4,dr=60*6e4;var No=999,vo=1e4,Ae=500,Lo=["HOST_UNAVAILABLE","HOST_TIMEOUT","HOST_REJECTED","DISCONNECTED","DISABLED","BAD_PATH","NO_INTEGRATION","NO_SERVICE","SERVICE_FAILED","REQUEST_FAILED","RESPONSE_TOO_LARGE","NO_SESSION","SESSION_BUSY","NOT_GRANTED","NO_DIRECTORY","NOT_FOUND","FILE_TOO_LARGE","DENIED","NO_MODEL","MODEL_FAILED","UNSUPPORTED"],Po=["stopped","starting","ready","failed"],lr=new Set(Lo),wo=e=>lr.has(e),Do=e=>e&&wo(e)?e:"HOST_REJECTED",ie=e=>e===void 0?!1:e===null||e===!0||e===!1||String(e)===e?!0:Number(e)===e?Number.isFinite(e):Array.isArray(e)?e.every(ie):Object(e)===e?Object.values(e).every(ie):!1,Go=e=>ie(e)&&JSON.stringify(e).length<=Mo,ho=e=>e?.trim().slice(0,Co)??"",ae=e=>{let r=e.id.trim().slice(0,go),s=e.title.trim().slice(0,xo),d=e.url.trim().slice(0,bo),u=e.text?.trim().slice(0,ko),l=e.author?.trim().slice(0,Uo),R=e.kind==="pull"?"pull":"issue",f={providerId:e.providerId.trim(),id:r,title:s||r,url:d,kind:R};if(u&&(f.text=u),l&&(f.author=l),R==="pull"){let C=ho(e.branches?.head),N=ho(e.branches?.base);C&&N&&(f.branches={head:C,base:N})}return Go(e.data)&&(f.data=e.data),f},_t=e=>{let r=ae(e);return e.projectId&&(r.projectId=e.projectId),e.navigation&&(r.navigation=e.navigation),e.worktree&&(r.worktree=e.worktree),r},Et=e=>{let r={text:e.text.trim().slice(0,Io)};return e.send&&(r.send=!0),r},Tt=e=>e===null||!Number.isFinite(e)?null:Math.min(No,Math.max(0,Math.round(e))),St=e=>Number.isFinite(e)?Math.min(vo,Math.max(0,Math.ceil(e))):0;var ce=e=>e.length>0&&e.length<=Ne&&!e.includes("\0")&&!e.includes("\\");var we=e=>!e.startsWith("/")||e.includes("\0")||e.includes("\\")||e.includes("://")||e.length>yo?!1:!e.split("/").some(s=>s==="."||s===".."),ur=new Set(Po),ft=e=>!!(e&&"status"in e&&ur.has(String(e.status))&&!("body"in e)),De=e=>!!(e&&"status"in e&&"body"in e&&Number.isInteger(e.status)),At=e=>!!(e&&"content"in e&&String(e.content)===e.content),Ot=e=>!!(e&&"written"in e&&e.written===!0),Rt=e=>!!(e&&"entries"in e&&Array.isArray(e.entries)),pr=new Set(mo),ht=e=>!!(e&&"kind"in e&&"size"in e&&pr.has(String(e.kind))&&Number.isFinite(e.size)),mt=e=>!!(e&&"text"in e&&String(e.text)===e.text&&!("status"in e)),_r=new Set(["workspace","shells","ready","directory","session","connection","settings","session-lifecycle","item","resolve","action","service-event","status-control-event","popover-closed","file-open","file-snapshot","file-saved","generate-late","microphone-audio","microphone-ended"]),Er=e=>Object(e)===e?e:null,it=e=>String(e)===e&&e.length>0,Tr=e=>{if(!it(e.id))return null;if(e.ok===!0){let r={channel:T,v:1,type:"result",id:e.id,ok:!0};return Object(e.payload)===e.payload&&(r.payload=e.payload),r}return e.ok===!1&&it(e.error)?{channel:T,v:1,type:"result",id:e.id,ok:!1,error:e.error,code:Do(it(e.code)?e.code:void 0)}:null},It=e=>{let r=Er(e);return!r||r.channel!==T||r.v!==1?null:r.type==="result"?Tr(r):!_r.has(String(r.type))||Object(r.payload)!==r.payload?null:r};var Ho=e=>"key"in e&&"metaKey"in e&&"ctrlKey"in e,Sr=e=>(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==="s",c=class extends Error{code;constructor(r,s){super(s),this.name="HostRequestError",this.code=r}},Xo=()=>Promise.reject(new c("BAD_PATH",'Request path must start with "/" and stay on the declared origin.')),Ge=()=>Promise.reject(new c("BAD_PATH",`File path must be 1 to ${Ne} characters without NUL or backslash.`)),He=e=>{if(e!==void 0){if(Object(e)!==e||Array.isArray(e)||e.scope!==void 0&&e.scope!=="instance"&&e.scope!=="device")throw new c("HOST_REJECTED",'Storage scope must be "instance" or "device".');return e.scope==="device"?"device":void 0}},E=e=>(e.value+=1,`oc-${e.value}`),Ut=(e={})=>{let r=e.target??("window"in globalThis?window:null);if(!r)throw new c("HOST_UNAVAILABLE","No window. connectHost runs in a browser frame.");let s=e.acceptSource??(t=>t===r.parent),d=e.requestTimeoutMs??lt,u=new Set,l=new Set,R=new Set,f=new Set,C=new Set,N=new Set,V=new Set,L=new Set,M=new Set,z=new Set,Ie=new Set,te=new Set,ze=[],pe=null,_e=null,ge=new Set,xe=new Set,Ee=null,Te=null,qe=!1,oe=new Map,re=new Map,ne=new Map,B=!1,_={value:0},p=null,q=null,Se=!1,fe=!1,Wt=null,X=null,jt=t=>t?{sessionId:t.id,phase:t.busy?"started":"completed"}:null,P=t=>{r.parent.postMessage(t,"*")},zt=()=>{B||r.parent===r||te.size===0||p?.features?.lateGenerateResults!==!0||P({channel:T,v:1,type:"generate-late-listen"})},h=(t,o)=>{for(let a of t)try{a(o)}catch(i){console.error(i)}},qt=t=>{if(!(t instanceof MessageEvent)||!s(t.source))return;let o=It(t.data);if(!o)return;if(o.type==="workspace"){let i=re.get(o.payload.subscriptionId);i&&h([i],o.payload.snapshot);return}if(o.type==="shells"){let i=ne.get(o.payload.subscriptionId);i&&h([i],o.payload.snapshot);return}if(o.type==="microphone-audio"){X?.queue.push(o.payload.samples);return}if(o.type==="microphone-ended"){let i=X;if(!i)return;X=null,i.release(),h(i.endedListeners,o.payload.reason);return}if(o.type==="ready"){p=o.payload,q=jt(o.payload.session),h(u,o.payload),h(l,o.payload.directory),h(R,o.payload.session),q&&h(f,q),h(C,o.payload.connection),h(N,o.payload.settings),h(V,o.payload.item),o.payload.block&&h(L,o.payload.block),zt();return}if(o.type==="service-event"){h(M,o.payload);return}if(o.type==="generate-late"){te.size===0?ze.push(o.payload):h(te,o.payload);return}if(o.type==="directory"){p&&(p={...p,directory:o.payload.directory}),h(l,o.payload.directory);return}if(o.type==="session"){p&&(p={...p,session:o.payload.session}),o.payload.session?q?.sessionId!==o.payload.session.id&&(q=jt(o.payload.session)):q=null,h(R,o.payload.session);return}if(o.type==="session-lifecycle"){q=o.payload,h(f,o.payload);return}if(o.type==="connection"){p&&(p={...p,connection:o.payload.connection}),h(C,o.payload.connection);return}if(o.type==="settings"){p&&(p={...p,settings:o.payload.settings}),h(N,o.payload.settings);return}if(o.type==="item"){p&&(p={...p,item:o.payload.item}),h(V,o.payload.item);return}if(o.type==="status-control-event"){h(z,o.payload);return}if(o.type==="popover-closed"){h(Ie,o.payload);return}if(o.type==="action"){let i=O=>{B||P({channel:T,v:1,type:"action-result",id:o.id,payload:O})},A=_e;if(!A){i({ok:!1,error:"This extension does not handle background actions."});return}Promise.resolve().then(()=>A(o.payload)).then(()=>i({ok:!0}),O=>{let m=(O instanceof Error?O.message:String(O)).trim();i({ok:!1,error:(m||"Action failed.").slice(0,Ae)})});return}if(o.type==="file-open"){let i=o.payload;if(Te&&Eo(Te,i))return;Te=i,h(ge,o.payload);return}if(o.type==="file-saved"){h(xe,o.payload.version);return}if(o.type==="file-snapshot"){let i=m=>{B||P({channel:T,v:1,type:"file-snapshot-result",id:o.id,payload:m})},A=m=>i({error:(m.trim()||"Could not read the edited file.").slice(0,Ae)}),O=Ee;if(!O){A("This extension does not edit files.");return}Promise.resolve().then(()=>O(o.payload.purpose)).then(m=>{if(ot(m)>2e7){A(`The file is over ${2e7} ${"bytes"in m?"bytes":"characters"}.`);return}if(m.version.length>256){A(`The snapshot version is over ${256} characters.`);return}i({snapshot:"bytes"in m?{bytes:m.bytes,version:m.version}:{content:m.content,version:m.version}})},m=>A(m instanceof Error?m.message:String(m)));return}if(o.type==="resolve"){let i=O=>{P({channel:T,v:1,type:"resolve-result",id:o.id,payload:O})},A=pe;if(!A){i({error:"This extension does not resolve commands."});return}Promise.resolve().then(()=>A(o.payload)).then(O=>i({item:O?ae(O):null}),O=>{let m=(O instanceof Error?O.message:String(O)).trim();i({error:(m||"Command failed.").slice(0,Ae)})});return}let a=oe.get(o.id);if(a){if(clearTimeout(a.timer),oe.delete(o.id),o.ok){a.resolve(o.payload);return}a.reject(new c(o.code,o.error))}};r.addEventListener("message",qt),P({channel:T,v:1,type:"hello"});let y=(t,o=d)=>B||r.parent===r?Promise.reject(new c("HOST_UNAVAILABLE","No host frame. This page is not in an iframe.")):new Promise((a,i)=>{let A=setTimeout(()=>{oe.delete(t.id),i(new c("HOST_TIMEOUT","Host did not answer in time."))},o);oe.set(t.id,{resolve:a,reject:i,timer:A}),P(t)}),k=t=>y(t).then(()=>{}),g={channel:T,v:1},Je=t=>{!B&&r.parent!==r&&P(t)},Jt=()=>Je({...g,type:"file-save"}),Ye=()=>{!B&&r.parent!==r&&P({...g,type:"microphone-close",id:E(_)})},nr=async()=>{if(X)throw new c("HOST_REJECTED","The microphone is already open in this frame.");if(p?.features?.microphone!==!0)throw new c("UNSUPPORTED","This OpenChamber cannot share the microphone with extensions.");let t=globalThis.AudioContext;if(typeof t!="function")throw new c("UNSUPPORTED","This frame has no Web Audio.");let o=new t;if(o.sampleRate<8e3||o.sampleRate>192e3)throw o.close().catch(()=>{}),new c("UNSUPPORTED",`Audio at ${o.sampleRate} Hz is not supported.`);let a=o.state==="suspended"?o.resume().catch(()=>{}):void 0,i=so(Math.round(o.sampleRate/4)),A=o.createScriptProcessor(1024,1,1);A.onaudioprocess=F=>i.pull(F.outputBuffer.getChannelData(0));let O=o.createMediaStreamDestination();A.connect(O);let m=new Set,se={queue:i,endedListeners:m,release:()=>{A.onaudioprocess=null,A.disconnect(),i.clear();for(let F of O.stream.getTracks())F.stop();o.close().catch(()=>{})}};X=se;try{let F=await y({...g,type:"microphone-open",id:E(_),payload:{sampleRate:o.sampleRate}},12e4);if(!F||!("opened"in F)||F.opened!==!0)throw new c("HOST_REJECTED","Host did not open the microphone.");if(await a,X!==se)throw new c("DISCONNECTED","The microphone closed while it was opening.")}catch(F){throw X===se&&(X=null),se.release(),Ye(),F}return{stream:O.stream,close:()=>{X===se&&(X=null,se.release(),Ye())},onEnded:F=>(m.add(F),()=>{m.delete(F)})}},Yt=t=>{!Ho(t)||!Sr(t)||(t.preventDefault(),Jt())},Qt=t=>{!Ho(t)||t.key!=="Escape"||p?.surface!=="popover"||!p.popover||(t.preventDefault(),oo(p.popover.id,"escape").catch(()=>{}))},be=()=>{let t=p?.surface==="popover"?p.popover:void 0;if(!t)return;let o=Se||fe;Wt!==o&&(Wt=o,ro(t.id,o).catch(()=>{}))},ke=()=>{p?.surface!=="popover"||Se||(Se=!0,be())},Zt=t=>{p?.surface!=="popover"||t.relatedTarget!==null||!Se||(Se=!1,be())},eo=()=>{p?.surface!=="popover"||fe||(fe=!0,be())},to=()=>{p?.surface!=="popover"||!fe||(fe=!1,be())},K=(t,o=1024)=>{if(!t.trim()||t.length>o)throw new c("HOST_REJECTED",`Identity must contain 1 to ${o} characters.`)},Qe=async t=>{t.kind!=="projects"&&K(t.projectId);let o=await y({...g,type:"workspace-read",id:E(_),payload:t});if(!o||!("kind"in o)||!("state"in o)||o.kind!==t.kind)throw new c("HOST_REJECTED","Host did not return workspace data.");return o},Ze=async(t,o)=>{t.kind!=="projects"&&K(t.projectId);let a=E(_);re.set(a,o);try{await k({...g,type:"workspace-subscribe",id:E(_),payload:{subscriptionId:a,query:t}})}catch(i){throw re.delete(a),B||P({...g,type:"workspace-unsubscribe",id:E(_),payload:{subscriptionId:a}}),i}return()=>{!re.delete(a)||B||P({...g,type:"workspace-unsubscribe",id:E(_),payload:{subscriptionId:a}})}},sr=async(t,o)=>{t.kind==="session"&&K(t.sessionId),t.kind==="project"&&K(t.projectId);let a=E(_);ne.set(a,o);try{await k({...g,type:"shells-subscribe",id:E(_),payload:{subscriptionId:a,scope:t}})}catch(i){throw ne.delete(a),B||P({...g,type:"shells-unsubscribe",id:E(_),payload:{subscriptionId:a}}),i}return()=>{!ne.delete(a)||B||P({...g,type:"shells-unsubscribe",id:E(_),payload:{subscriptionId:a}})}},Ue=async t=>{if("key"in t&&(t.key.length===0||t.key.length>128))throw new c("HOST_REJECTED","Storage key must contain 1 to 128 characters.");if(t.op==="set"&&!ie(t.value))throw new c("HOST_REJECTED","Storage values must be JSON.");if(t.op==="set"&&new TextEncoder().encode(JSON.stringify(t.value)).length>65536)throw new c("HOST_REJECTED","Storage value exceeds 64 KiB.");if(t.scope==="device"&&p?.features?.deviceStorage!==!0)throw new c("UNSUPPORTED","This host does not support device storage.");let o=await y({...g,type:"storage",id:E(_),payload:t});if(!o||!("storage"in o)||o.op!==t.op)throw new c("HOST_REJECTED","Host did not return storage data.");return o},oo=(t,o)=>p?.features?.popovers!==!0&&!(p?.surface==="popover"&&p.popover?.id===t)?Promise.reject(new c("UNSUPPORTED","This host does not support popovers.")):k({...g,type:"popover-close",id:E(_),payload:o?{id:t,reason:o}:{id:t}}),ro=(t,o)=>p?.features?.popovers!==!0&&!(p?.surface==="popover"&&p.popover?.id===t)?Promise.reject(new c("UNSUPPORTED","This host does not support popovers.")):k({...g,type:"popover-anchor",id:E(_),payload:{id:t,active:o}});return r.addEventListener("keydown",Qt,!0),r.addEventListener("pointerover",ke),r.addEventListener("pointermove",ke),r.addEventListener("pointerout",Zt),r.addEventListener("focus",eo),r.addEventListener("blur",to),{onAction:t=>(_e=t,()=>{_e===t&&(_e=null)}),listProjects:async()=>{let t=await Qe({kind:"projects"});if(t.kind!=="projects")throw new c("HOST_REJECTED","Expected projects.");return t},listWorktrees:async t=>{let o=await Qe({kind:"worktrees",projectId:t});if(o.kind!=="worktrees")throw new c("HOST_REJECTED","Expected worktrees.");return o},listSessions:async t=>{let o=await Qe({kind:"sessions",projectId:t});if(o.kind!=="sessions")throw new c("HOST_REJECTED","Expected sessions.");return o},onProjects:t=>Ze({kind:"projects"},o=>{o.kind==="projects"&&t(o)}),onWorktrees:(t,o)=>Ze({kind:"worktrees",projectId:t},a=>{a.kind==="worktrees"&&o(a)}),onSessions:(t,o)=>Ze({kind:"sessions",projectId:t},a=>{a.kind==="sessions"&&o(a)}),onRunningShells:(t,o)=>sr(t,o),readShellOutput:async(t,o)=>{K(t,128);let a=o?.cursor;if(a!==void 0&&(!Number.isInteger(a)||a<0))throw new c("HOST_REJECTED","Shell output cursor must be a non-negative integer.");let i=o?.tailBytes;if(i!==void 0&&(!Number.isInteger(i)||i<1||i>65536))throw new c("HOST_REJECTED",`Shell output tailBytes must be an integer between 1 and ${65536}.`);let O=await y({...g,type:"shell-output",id:E(_),payload:{shellId:t,cursor:a,tailBytes:i}});if(!O||typeof O.output!="string"||!Number.isFinite(O.cursor))throw new c("HOST_REJECTED","Host did not return shell output.");return O},stopShell:async t=>{if(K(t,128),(await y({...g,type:"shell-stop",id:E(_),payload:{shellId:t}}))?.stopped!==!0)throw new c("HOST_REJECTED","Host did not stop the shell.");return{stopped:!0}},openSession:async t=>{K(t),await k({...g,type:"open-session",id:E(_),payload:{sessionId:t}})},storage:{get:async(t,o)=>{let a=He(o),i={op:"get",key:t};a&&(i.scope=a);let A=await Ue(i);return A.op==="get"&&A.found?A.value:void 0},set:async(t,o,a)=>{let i=He(a),A={op:"set",key:t,value:o};i&&(A.scope=i),await Ue(A)},delete:async(t,o)=>{let a=He(o),i={op:"delete",key:t};a&&(i.scope=a),await Ue(i)},keys:async t=>{let o=He(t),a={op:"keys"};o&&(a.scope=o);let i=await Ue(a);if(i.op!=="keys")throw new c("HOST_REJECTED","Expected storage keys.");return i.keys}},onReady:t=>(u.add(t),p&&t(p),()=>{u.delete(t)}),onDirectory:t=>(l.add(t),p&&t(p.directory),()=>{l.delete(t)}),onSession:t=>(R.add(t),p&&t(p.session),()=>{R.delete(t)}),onSessionLifecycle:t=>(f.add(t),q&&t(q),()=>{f.delete(t)}),onConnection:t=>(C.add(t),p&&t(p.connection),()=>{C.delete(t)}),onSettings:t=>(N.add(t),p&&t(p.settings),()=>{N.delete(t)}),onItem:t=>(V.add(t),p&&t(p.item),()=>{V.delete(t)}),onBlock:t=>(L.add(t),p?.block&&t(p.block),()=>{L.delete(t)}),onServiceEvent:t=>(M.add(t),()=>{M.delete(t)}),onStatusControl:t=>(z.add(t),()=>{z.delete(t)}),onPopoverClosed:t=>(Ie.add(t),()=>{Ie.delete(t)}),setStatusControls:t=>p?.features?.statusControls!==!0?Promise.reject(new c("UNSUPPORTED","This host does not support status controls.")):uo(t)?k({...g,type:"status-controls",id:E(_),payload:{controls:t}}):Promise.reject(new c("HOST_REJECTED","Status controls must have unique bounded ids and valid selected options.")),openPopover:t=>p?.features?.popovers!==!0?Promise.reject(new c("UNSUPPORTED","This host does not support popovers.")):nt(t)?k({...g,type:"popover-open",id:E(_),payload:t}):Promise.reject(new c("HOST_REJECTED","Popover requests need bounded geometry and JSON data.")),closePopover:oo,setPopoverAnchorActive:ro,onResolve:t=>(pe=t,()=>{pe===t&&(pe=null)}),toast:t=>{let o=t.message.trim();return!o||o.length>Me?Promise.reject(new c("HOST_REJECTED",`Toast message must contain 1 to ${Me} characters.`)):t.copy&&t.copy!==!0&&(!t.copy.text.length||t.copy.text.length>ye)?Promise.reject(new c("HOST_REJECTED",`Toast copy text must contain 1 to ${ye} characters.`)):k({channel:T,v:1,type:"toast",id:E(_),payload:{...t,message:o}})},openUrl:t=>k({channel:T,v:1,type:"open-url",id:E(_),payload:{url:t}}),...Ro(k,()=>E(_),t=>Promise.reject(new c("HOST_REJECTED",t))),answerBlock:t=>k({channel:T,v:1,type:"block-answer",id:E(_),payload:{text:t.trim().slice(0,at)}}),openSurface:t=>k({channel:T,v:1,type:"open-surface",id:E(_),payload:{surfaceId:t}}),writeClipboard:t=>k({channel:T,v:1,type:"clipboard-write",id:E(_),payload:{text:t}}),compose:t=>k({channel:T,v:1,type:"compose",id:E(_),payload:t}),attach:t=>k({channel:T,v:1,type:"attach",id:E(_),payload:ae(t)}),startSession:async t=>{t.projectId!==void 0&&K(t.projectId);let o=t.worktree;o&&o!==!0&&(o.kind==="existing"?K(o.directory):(o.name!==void 0&&K(o.name,200),o.baseBranch!==void 0&&K(o.baseBranch,200)));let a=await y({channel:T,v:1,type:"start-session",id:E(_),payload:_t(t)},e.requestTimeoutMs??18e4);if(!ct(a))throw new c("HOST_REJECTED","Host did not return a session.");return a},prompt:t=>y({channel:T,v:1,type:"prompt",id:E(_),payload:Et(t)}).then(o=>{if(!dt(o))throw new c("HOST_REJECTED","Host did not return a prompt result.");return o}),sessionLink:t=>k({channel:T,v:1,type:"session-link",id:E(_),payload:ae(t)}),close:()=>k({channel:T,v:1,type:"close",id:E(_)}),oauthStart:()=>k({channel:T,v:1,type:"oauth-start",id:E(_)}),oauthDisconnect:()=>k({channel:T,v:1,type:"oauth-disconnect",id:E(_)}),request:t=>(we(t.path)?y({channel:T,v:1,type:"request",id:E(_),payload:t}):Xo()).then(o=>{if(!De(o))throw new c("HOST_REJECTED","Host request result was empty.");return o}),serviceRequest:t=>(we(t.path)?y({channel:T,v:1,type:"service-request",id:E(_),payload:t}):Xo()).then(o=>{if(!De(o))throw new c("HOST_REJECTED","Host service request result was empty.");return o}),serviceStatus:()=>y({channel:T,v:1,type:"service-status",id:E(_)}).then(t=>{if(!ft(t))throw new c("HOST_REJECTED","Host did not return service status.");return t}),readFile:t=>(ce(t)?y({channel:T,v:1,type:"file-read",id:E(_),payload:{path:t}}):Ge()).then(o=>{if(!At(o))throw new c("HOST_REJECTED","Host did not return file content.");return o}),writeFile:(t,o)=>ce(t)?o.length>ve?Promise.reject(new c("FILE_TOO_LARGE",`Content is over ${ve} characters.`)):y({channel:T,v:1,type:"file-write",id:E(_),payload:{path:t,content:o}}).then(a=>{if(!Ot(a))throw new c("HOST_REJECTED","Host did not confirm the write.");return a}):Ge(),listDir:t=>(ce(t)?y({channel:T,v:1,type:"file-list",id:E(_),payload:{path:t}}):Ge()).then(o=>{if(!Rt(o))throw new c("HOST_REJECTED","Host did not return directory entries.");return o}),stat:t=>(ce(t)?y({channel:T,v:1,type:"file-stat",id:E(_),payload:{path:t}}):Ge()).then(o=>{if(!ht(o))throw new c("HOST_REJECTED","Host did not return file status.");return o}),generate:t=>{let o=t.prompt.trim(),a=t.system?.trim();if(o.length===0||o.length>Le)return Promise.reject(new c("HOST_REJECTED",`Prompt must be 1 to ${Le} characters.`));if(a!==void 0&&(a.length===0||a.length>Pe))return Promise.reject(new c("HOST_REJECTED",`System prompt must be 1 to ${Pe} characters.`));let i=t.maxOutputTokens===void 0?void 0:Math.min(ut,Math.max(1,Math.floor(t.maxOutputTokens)));if(i!==void 0&&!Number.isFinite(i))return Promise.reject(new c("HOST_REJECTED","maxOutputTokens must be a number."));let A={prompt:o};return a!==void 0&&(A.system=a),i!==void 0&&(A.maxOutputTokens=i),y({channel:T,v:1,type:"generate",id:E(_),payload:A},e.requestTimeoutMs??pt).then(O=>{if(!mt(O))throw new c("HOST_REJECTED","Host did not return generated text.");return O})},onLateGenerateResult:t=>{te.add(t);for(let o of ze.splice(0))h([t],o);return zt(),()=>{te.delete(t)}},openMicrophone:nr,setBadge:t=>k({channel:T,v:1,type:"badge",id:E(_),payload:{count:Tt(t)}}),setHeight:t=>k({channel:T,v:1,type:"resize",id:E(_),payload:{height:St(t)}}),onFileOpen:t=>(ge.add(t),qe||(qe=!0,r.addEventListener("keydown",Yt,!0)),Te&&t(Te),()=>{ge.delete(t)}),onFileSnapshot:t=>(Ee=t,()=>{Ee===t&&(Ee=null)}),onFileSaved:t=>(xe.add(t),()=>{xe.delete(t)}),reportFileChange:t=>Je({...g,type:"file-change",payload:{dirty:t.dirty,edited:t.edited}}),requestFileSave:Jt,reportFileUnsupported:()=>Je({...g,type:"file-unsupported"}),dispose:()=>{for(let t of re.keys())P({...g,type:"workspace-unsubscribe",id:E(_),payload:{subscriptionId:t}});re.clear();for(let t of ne.keys())P({...g,type:"shells-unsubscribe",id:E(_),payload:{subscriptionId:t}});ne.clear(),X&&(Ye(),X.release(),X=null),B=!0,pe=null,_e=null,Ee=null,ge.clear(),xe.clear(),qe&&r.removeEventListener("keydown",Yt,!0),r.removeEventListener("message",qt),r.removeEventListener("keydown",Qt,!0),r.removeEventListener("pointerover",ke),r.removeEventListener("pointermove",ke),r.removeEventListener("pointerout",Zt),r.removeEventListener("focus",eo),r.removeEventListener("blur",to);for(let t of oe.values())clearTimeout(t.timer),t.reject(new c("HOST_UNAVAILABLE","Host client was disposed."));oe.clear(),u.clear(),l.clear(),R.clear(),f.clear(),C.clear(),N.clear(),V.clear(),L.clear(),M.clear(),z.clear(),Ie.clear(),te.clear(),ze.length=0}}};var Wo=["browser.open","browser.snapshot","browser.click","browser.type","browser.select","browser.scroll","browser.back","browser.forward","browser.inspect","browser.capture","browser.resize","browser.close"];var On=new Set(Wo);var fr=10*6e4;var Ar=10*6e4;var Or=10*6e4;var Rr=10*6e4;var jo=["none","agent","user"];var hn=new Set(jo);var hr=[["--oc-bg","background"],["--oc-elevated","elevated"],["--oc-fg","foreground"],["--oc-muted","muted"],["--oc-subtle","subtle"],["--oc-border","border"],["--oc-hover","hover"],["--oc-selection","selection"],["--oc-focus","focus"],["--oc-primary","primary"],["--oc-muted-surface","mutedSurface"],["--oc-elevated-fg","elevatedForeground"],["--oc-active","active"],["--oc-selection-fg","selectionForeground"],["--oc-primary-fg","primaryForeground"],["--oc-primary-text","primaryText"],["--oc-success-text","successText"],["--oc-warning-text","warningText"],["--oc-error-text","errorText"],["--oc-info-text","infoText"],["--oc-success","success"],["--oc-warning","warning"],["--oc-error","error"],["--oc-info","info"],["--oc-font","font"],["--oc-mono","mono"],["--oc-radius","radius"],["--surface-background","background"],["--surface-elevated","elevated"],["--surface-foreground","foreground"],["--surface-muted-foreground","muted"],["--surface-subtle","subtle"],["--interactive-border","border"],["--interactive-hover","hover"],["--interactive-selection","selection"],["--interactive-focus-ring","focus"],["--primary","primary"],["--surface-muted","mutedSurface"],["--surface-elevated-foreground","elevatedForeground"],["--interactive-active","active"],["--interactive-selection-foreground","selectionForeground"],["--primary-foreground","primaryForeground"],["--primary-text","primaryText"],["--success-text","successText"],["--warning-text","warningText"],["--error-text","errorText"],["--info-text","infoText"],["--status-success","success"],["--status-warning","warning"],["--status-error","error"],["--status-info","info"],["--font-sans","font"],["--font-mono","mono"],["--radius","radius"]],mr=[["--oc-syntax-keyword","--syntax-keyword","syntaxKeyword"],["--oc-syntax-string","--syntax-string","syntaxString"],["--oc-syntax-number","--syntax-number","syntaxNumber"],["--oc-syntax-function","--syntax-function","syntaxFunction"],["--oc-syntax-type","--syntax-type","syntaxType"],["--oc-syntax-comment","--syntax-comment","syntaxComment"],["--oc-syntax-variable","--syntax-variable","syntaxVariable"],["--oc-syntax-operator","--syntax-operator","syntaxOperator"]],zo=(e,r)=>{r.style.colorScheme=e.mode;for(let[s,d]of hr)r.style.setProperty(s,e.tokens[d]);for(let[s,d,u]of mr){let l=e.tokens[u]??"";r.style.setProperty(s,l),r.style.setProperty(d,l)}r.style.setProperty("font-family",e.tokens.font),r.style.setProperty("font-size",e.tokens.fontSize??"0.875rem"),r.style.setProperty("line-height","1.45"),r.style.setProperty("color",e.tokens.foreground)},Ct=(e,r)=>{zo(e.theme,r),r.dataset&&(r.dataset.ocSurface=e.surface,r.dataset.ocTheme=e.theme.mode)};var Ir={"surface-background":"bg","surface-elevated":"elevated","surface-elevated-foreground":"elevated-fg","surface-foreground":"fg","surface-muted-foreground":"muted","surface-muted":"muted-surface","surface-subtle":"subtle","interactive-border":"border","interactive-hover":"hover","interactive-active":"active","interactive-selection":"selection","interactive-selection-foreground":"selection-fg","interactive-focus-ring":"focus",primary:"primary","primary-foreground":"primary-fg","primary-text":"primary-text","success-text":"success-text","warning-text":"warning-text","error-text":"error-text","info-text":"info-text","status-success":"success","status-warning":"warning","status-error":"error","status-info":"info","font-sans":"font","font-mono":"mono",radius:"radius"},I=(e,r)=>`var(--${e}, var(--oc-${Ir[e]}, ${r}))`,Y=I("surface-background","transparent"),$e=I("surface-elevated","transparent"),de=I("surface-elevated-foreground","inherit"),$=I("surface-foreground","inherit"),x=I("surface-muted-foreground","gray"),gr=I("surface-muted","transparent"),Z=I("interactive-border","currentColor"),w=I("interactive-hover","transparent"),ee=I("interactive-active","transparent"),Mt=I("interactive-selection","transparent"),yt=I("interactive-selection-foreground","inherit"),J=I("primary","currentColor"),Nt=I("primary-text","inherit"),vt=I("error-text","inherit"),xr=I("font-sans","inherit"),Lt=I("font-mono","monospace"),Qo=I("radius","9px"),Pt=`calc(${Qo} - 2px)`,qo=`calc(${Qo} - 4px)`,b=(e,r,s="transparent")=>`color-mix(in srgb, ${e} ${r}%, ${s})`,Jo=`background-image: linear-gradient(${w}, ${w});`,wt=(e,r="0.5px")=>`box-shadow: inset 0 0 0 ${r} ${e}, var(--oc-sdk-field-lift);`,Dt="border-color: var(--oc-sdk-edge); box-shadow: var(--oc-sdk-raised-lift);",Yo="box-shadow: var(--oc-sdk-lit);",Gt=`inset 0 0.5px 0 0 ${b($,8)}, 0 1px 2px 0 rgb(0 0 0 / 0.4)`,br=`
:root {
  --oc-sdk-edge: ${b($,16)};
  --oc-sdk-field-bg: ${$e};
  --oc-sdk-raised-bg: ${Y};
  --oc-sdk-field-lift: inset 0 1px 2px 0 rgb(0 0 0 / 0.04);
  --oc-sdk-raised-lift: 0 1px 1.5px 0 rgb(0 0 0 / 0.08);
  --oc-sdk-lit: inset 0 1px 0 0 rgb(255 255 255 / 0.2), 0 1px 1.5px 0 rgb(0 0 0 / 0.1);
  --oc-sdk-float-edge: rgb(0 0 0 / 0.14);
  --oc-sdk-float: inset 0 1px 0 0 rgb(255 255 255 / 0.7), 0 1px 2px -0.5px rgb(0 0 0 / 0.06), 0 4px 8px -2px rgb(0 0 0 / 0.08), 0 12px 20px -4px rgb(0 0 0 / 0.06);
}
:root[data-oc-theme="dark"] {
  --oc-sdk-edge: ${b($,14)};
  --oc-sdk-field-bg: ${b(Y,50,$e)};
  --oc-sdk-raised-bg: ${$e};
  --oc-sdk-field-lift: ${Gt};
  --oc-sdk-raised-lift: ${Gt};
  --oc-sdk-lit: ${Gt};
  --oc-sdk-float-edge: rgb(0 0 0 / 0.55);
  --oc-sdk-float: inset 0 1px 0 0 rgb(255 255 255 / 0.04), inset 0 0 0 0.5px rgb(255 255 255 / 0.08), 0 8px 16px 0 rgb(0 0 0 / 0.25), 0 4px 8px 0 rgb(0 0 0 / 0.25);
}`,Xe=e=>{let r=I(`status-${e}`,"currentColor");return`
.oc-sdk[data-tone="${e}"], .oc-sdk [data-tone="${e}"] { --oc-sdk-tone: ${r}; --oc-sdk-tone-text: ${I(`${e}-text`,"inherit")}; }`},n=e=>`calc(${e}rem / 14)`,kr=`
.oc-sdk { box-sizing: border-box; font-size: 0.875rem; line-height: 1.45; }
.oc-sdk *, .oc-sdk *::before, .oc-sdk *::after { box-sizing: border-box; }
/* :where() keeps the reset at zero specificity so every primitive class below overrides it. */
:where(.oc-sdk) :where(button, input, textarea), :where(button.oc-sdk, input.oc-sdk, textarea.oc-sdk) { font: inherit; color: inherit; margin: 0; }
:where(.oc-sdk) :where(button), :where(button.oc-sdk) { cursor: pointer; background: none; border: 0; padding: 0; }
.oc-sdk button:disabled, button.oc-sdk:disabled, .oc-sdk[aria-disabled="true"], .oc-sdk [aria-disabled="true"] { opacity: .5; pointer-events: none; }

.oc-sdk-btn { display: inline-flex; align-items: center; justify-content: center; gap: ${n(8)}; height: ${n(32)}; padding: 0 ${n(12)}; border: 1px solid transparent; font-size: 0.875rem; font-weight: 500; line-height: 1; white-space: nowrap; }
.oc-sdk-btn[data-size="sm"] { gap: ${n(6)}; height: ${n(28)}; padding: 0 ${n(10)}; font-size: 0.8125rem; }
.oc-sdk-btn[data-size="xs"] { gap: ${n(4)}; height: ${n(24)}; padding: 0 ${n(8)}; font-size: 0.75rem; }
.oc-sdk-btn[data-loading="true"] { opacity: .5; pointer-events: none; }
.oc-sdk-btn > .oc-sdk-spinner-ring { width: ${n(14)}; height: ${n(14)}; }

.oc-sdk-field { display: flex; flex-direction: column; gap: ${n(4)}; min-width: 0; }
.oc-sdk-field-label { font-size: 0.8125rem; font-weight: 500; }
.oc-sdk-field-note { font-size: 0.75rem; }
.oc-sdk-input { display: block; width: 100%; min-width: 0; height: ${n(32)}; padding: 0 ${n(10)}; border: 0; font-size: 0.875rem; line-height: 1.45; appearance: none; }
textarea.oc-sdk-input { height: auto; padding: ${n(8)} ${n(10)}; resize: vertical; }

.oc-sdk-search { position: relative; min-width: 0; }
.oc-sdk-search .oc-sdk-input { padding-left: ${n(34)}; padding-right: ${n(34)}; }
.oc-sdk-search-icon { position: absolute; left: ${n(11)}; top: 50%; transform: translateY(-50%); pointer-events: none; }
.oc-sdk-search-clear { position: absolute; right: ${n(6)}; top: 50%; transform: translateY(-50%); display: none; align-items: center; justify-content: center; width: ${n(24)}; height: ${n(24)}; }
.oc-sdk-search[data-active="true"] .oc-sdk-search-clear { display: inline-flex; }

.oc-sdk-select { position: relative; display: flex; flex-direction: column; gap: ${n(4)}; min-width: 0; }
.oc-sdk-trigger { display: inline-flex; align-items: center; gap: ${n(6)}; align-self: flex-start; width: auto; max-width: 100%; min-width: 0; height: ${n(28)}; padding: 0 ${n(10)}; border: 1px solid transparent; font-size: 0.8125rem; text-align: left; }
.oc-sdk-trigger-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oc-sdk-trigger-chevron { flex: 0 0 auto; }
.oc-sdk-popup { position: fixed; z-index: 50; display: flex; flex-direction: column; gap: ${n(2)}; min-width: ${n(160)}; max-width: calc(100vw - ${n(16)}); max-height: min(${n(320)}, calc(100vh - ${n(16)})); overflow: auto; padding: ${n(4)}; border: 1px solid transparent; }
.oc-sdk-popup-search { flex: 0 0 auto; padding: ${n(2)} ${n(2)} ${n(4)}; }
.oc-sdk-popup-search .oc-sdk-input { height: ${n(28)}; font-size: 0.8125rem; }
.oc-sdk-option { display: flex; align-items: center; gap: ${n(8)}; width: 100%; padding: ${n(6)} ${n(8)}; font-size: 0.8125rem; text-align: left; }
.oc-sdk-option-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oc-sdk-option-hint { flex: 0 0 auto; font-size: 0.75rem; }
.oc-sdk-option-check { flex: 0 0 auto; display: inline-flex; width: ${n(14)}; visibility: hidden; }
.oc-sdk-option[aria-selected="true"] > .oc-sdk-option-check { visibility: visible; }
.oc-sdk-popup-empty { padding: ${n(8)}; font-size: 0.8125rem; }

.oc-sdk-check { display: inline-flex; align-items: flex-start; gap: ${n(8)}; width: 100%; text-align: left; }
.oc-sdk-check-box { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: ${n(14)}; height: ${n(14)}; margin-top: ${n(3)}; border: 1px solid transparent; }
.oc-sdk-check-box > svg { display: none; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-box > svg { display: block; }
.oc-sdk-check-thumb { flex: 0 0 auto; position: relative; width: ${n(36)}; height: ${n(20)}; --oc-sdk-thumb-travel: ${n(16)}; }
.oc-sdk-check-thumb::after { content: ""; position: absolute; top: ${n(2)}; left: ${n(2)}; width: ${n(16)}; height: ${n(16)}; }
.oc-sdk-check-text { display: flex; flex-direction: column; min-width: 0; }
.oc-sdk-check-label { font-size: 0.875rem; }
.oc-sdk-check-desc { font-size: 0.75rem; }

.oc-sdk-tabs { display: inline-flex; gap: ${n(2)}; padding: ${n(2)}; max-width: 100%; overflow: auto; }
.oc-sdk-tab { display: inline-flex; align-items: center; gap: ${n(6)}; height: ${n(28)}; padding: 0 ${n(10)}; border: 1px solid transparent; font-size: 0.8125rem; font-weight: 500; white-space: nowrap; }
.oc-sdk-tab-count { font-size: 0.75rem; font-variant-numeric: tabular-nums; }

.oc-sdk-badge { display: inline-flex; align-items: center; padding: ${n(1)} ${n(6)}; font-size: ${n(11)}; font-weight: 500; line-height: ${n(16)}; white-space: nowrap; }

.oc-sdk-list { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.oc-sdk-row { display: flex; align-items: center; gap: ${n(8)}; width: 100%; padding: ${n(6)} ${n(8)}; text-align: left; }
.oc-sdk-row-lead { flex: 0 0 auto; width: ${n(64)}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.75rem; }
.oc-sdk-row-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; }
.oc-sdk-row-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.oc-sdk-row-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 0.75rem; }
.oc-sdk-row-meta { flex: 0 0 auto; font-size: 0.75rem; font-variant-numeric: tabular-nums; }
.oc-sdk-list-empty { padding: ${n(16)} ${n(8)}; text-align: center; font-size: 0.8125rem; }

.oc-sdk-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: ${n(4)}; padding: ${n(40)} ${n(16)}; text-align: center; }
.oc-sdk-empty-title { margin: 0; font-size: 0.8125rem; font-weight: 600; }
.oc-sdk-empty-body { margin: 0; max-width: 32rem; font-size: 0.8125rem; }
.oc-sdk-empty-action { margin-top: ${n(12)}; }

@keyframes oc-sdk-spin { to { transform: rotate(360deg); } }
.oc-sdk-spinner { display: inline-flex; align-items: center; gap: ${n(8)}; font-size: 0.8125rem; }
.oc-sdk-spinner-ring { width: ${n(16)}; height: ${n(16)}; border: 2px solid transparent; animation: oc-sdk-spin .8s linear infinite; }
.oc-sdk-spinner[data-size="sm"] .oc-sdk-spinner-ring { width: ${n(12)}; height: ${n(12)}; }

.oc-sdk-banner { display: flex; align-items: flex-start; gap: ${n(12)}; padding: ${n(8)} ${n(12)}; border: 1px solid transparent; }
.oc-sdk-banner-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: ${n(2)}; }
.oc-sdk-banner-title { font-size: 0.8125rem; font-weight: 500; }
.oc-sdk-banner-body { font-size: 0.8125rem; }
.oc-sdk-banner-action { flex: 0 0 auto; }

.oc-sdk-separator { display: flex; align-items: center; gap: ${n(8)}; width: 100%; margin: ${n(8)} 0; font-size: 0.75rem; }
.oc-sdk-separator::before, .oc-sdk-separator::after { content: ""; flex: 1 1 auto; height: 1px; }
.oc-sdk-separator[data-labeled="false"]::after { display: none; }
.oc-sdk-popup > .oc-sdk-separator { margin: ${n(4)} 0; }

.oc-sdk-progress { display: flex; flex-direction: column; gap: ${n(4)}; min-width: 0; }
.oc-sdk-progress-label { display: flex; justify-content: space-between; font-size: 0.75rem; font-variant-numeric: tabular-nums; }
.oc-sdk-progress-track { height: ${n(6)}; overflow: hidden; }
.oc-sdk-progress-fill { height: 100%; transform-origin: left; transition: transform 200ms ease-out; }
.oc-sdk-progress-value { display: inline-flex; align-items: center; gap: ${n(2)}; }
.oc-sdk-progress[data-done="true"] .oc-sdk-progress-value { font-weight: 600; }

.oc-sdk-menu { position: relative; display: inline-flex; }

.oc-sdk-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.oc-sdk-text img { display: block; max-width: 100%; margin: ${n(8)} 0; }

/* Under a finger the controls reach the app's touch sizes: rows and options 44px like its sheets, every other
   control at least 36px. Inputs keep 16px text, below which iOS zooms the page on focus. */
@media (pointer: coarse) {
  .oc-sdk-btn, .oc-sdk-input { height: ${n(40)}; }
  .oc-sdk-btn[data-size="sm"], .oc-sdk-btn[data-size="xs"], .oc-sdk-trigger, .oc-sdk-tab, .oc-sdk-popup-search .oc-sdk-input { height: ${n(36)}; }
  .oc-sdk-input, .oc-sdk-popup-search .oc-sdk-input { font-size: max(16px, 0.875rem); }
  .oc-sdk-search-clear { width: ${n(36)}; height: ${n(36)}; right: 0; }
  .oc-sdk-row, .oc-sdk-option { min-height: ${n(44)}; }
  .oc-sdk-check { min-height: ${n(36)}; padding: ${n(8)} 0; }
}
`,Zo=`${br}
.oc-sdk { color: ${$}; font-family: ${xr}; }
.oc-sdk :focus-visible, .oc-sdk:focus-visible { outline: none; }
.oc-sdk :where(button, a[href], [role="button"], [role="tab"], [role="option"]):focus-visible, button.oc-sdk:focus-visible { ${Jo} }
.oc-sdk-mono { font-family: ${Lt}; }
.oc-sdk-muted { color: ${x}; }
${Xe("success")}${Xe("warning")}${Xe("error")}${Xe("info")}
.oc-sdk[data-tone="primary"], .oc-sdk [data-tone="primary"] { --oc-sdk-tone: ${J}; --oc-sdk-tone-text: ${Nt}; }

.oc-sdk-btn { border-radius: ${Pt}; transition: background 150ms ease-out, color 150ms ease-out; }
.oc-sdk-btn[data-size="xs"] { border-radius: ${qo}; }
.oc-sdk-btn[data-variant="default"] { color: ${Nt}; background: ${b(J,10,Y)}; border-color: ${b(J,12)}; ${Yo} }
.oc-sdk-btn[data-variant="default"]:hover { background: ${b(J,16,Y)}; }
.oc-sdk-btn[data-variant="default"]:active { background: ${b(J,22,Y)}; box-shadow: none; }
.oc-sdk-btn[data-variant="secondary"] { background: ${gr}; color: var(--oc-fg); }
.oc-sdk-btn[data-variant="secondary"]:hover { background-image: linear-gradient(${w}, ${w}); }
.oc-sdk-btn[data-variant="secondary"]:active { background-image: linear-gradient(${ee}, ${ee}); }
.oc-sdk-btn[data-variant="outline"] { background: var(--oc-sdk-raised-bg); color: ${de}; ${Dt} }
.oc-sdk-btn[data-variant="outline"]:hover { background-image: linear-gradient(${w}, ${w}); }
.oc-sdk-btn[data-variant="outline"]:active { background-image: linear-gradient(${ee}, ${ee}); box-shadow: none; }
.oc-sdk-btn[data-variant="ghost"] { background: transparent; }
.oc-sdk-btn[data-variant="ghost"]:hover { background: ${w}; }
.oc-sdk-btn[data-variant="ghost"]:active { background: ${ee}; }
.oc-sdk-btn[data-variant="destructive"] { --oc-sdk-tone: ${I("status-error","red")}; color: ${vt}; background: ${b("var(--oc-sdk-tone)",7,Y)}; border-color: ${b("var(--oc-sdk-tone)",12)}; ${Yo} }
.oc-sdk-btn[data-variant="destructive"]:hover { background: ${b("var(--oc-sdk-tone)",9,Y)}; }
.oc-sdk-btn[data-variant="destructive"]:active { background: ${b("var(--oc-sdk-tone)",11,Y)}; box-shadow: none; }

.oc-sdk-field-note { color: ${x}; }
.oc-sdk-field[data-invalid="true"] .oc-sdk-field-note { color: ${vt}; }
.oc-sdk-input { border-radius: ${Pt}; background: var(--oc-sdk-field-bg); color: ${de}; ${wt("var(--oc-sdk-edge)")} transition: background 150ms ease-out; }
.oc-sdk-input::placeholder { color: ${x}; }
.oc-sdk-input:hover:not(:focus) { background-image: linear-gradient(${w}, ${w}); }
.oc-sdk-input:focus, .oc-sdk-input:focus-visible { ${wt(b($,26),"1px")} }
.oc-sdk-field[data-invalid="true"] .oc-sdk-input, .oc-sdk-field[data-invalid="true"] .oc-sdk-input:focus { ${wt(I("status-error","red"),"1px")} }
.oc-sdk-input[data-mono="true"] { font-family: ${Lt}; }

.oc-sdk-search-icon { color: ${x}; }
.oc-sdk-search[data-active="true"] .oc-sdk-search-icon { color: ${J}; }
.oc-sdk-search-clear { border-radius: ${qo}; color: ${x}; }
.oc-sdk-search-clear:hover { background: ${w}; color: ${$}; }

.oc-sdk-trigger { border-radius: ${Pt}; background: var(--oc-sdk-raised-bg); color: ${de}; ${Dt} transition: background 150ms ease-out; }
.oc-sdk-trigger:hover { background-image: linear-gradient(${w}, ${w}); }
.oc-sdk-trigger[aria-expanded="true"] { background-image: linear-gradient(${ee}, ${ee}); }
.oc-sdk-trigger-value[data-empty="true"] { color: ${x}; }
.oc-sdk-trigger-chevron { color: ${x}; }
/* The app's floating level: the glass edge (a hairline ring and a lit top line, dark outside and light inside in dark themes) over soft shadows. The outer ring is the border, over the page like the app's. */
.oc-sdk-popup { --surface-foreground: ${de}; border-color: var(--oc-sdk-float-edge); border-radius: 12px; background: ${$e}; background-clip: padding-box; color: ${de}; box-shadow: var(--oc-sdk-float); }
.oc-sdk-option { border-radius: 8px; }
.oc-sdk-option[data-active="true"] { background: ${w}; }
/* A selected option shows a check mark in the text colour, like the app's own pickers. Options without the mark come
   from bundles built before it existed and keep the selection fill as their only sign of the choice. */
.oc-sdk-option[aria-selected="true"]:not([data-mark]) { background: ${Mt}; color: ${yt}; }
.oc-sdk-option-check { color: ${$}; }
.oc-sdk-option[data-destructive="true"] { color: ${vt}; }
.oc-sdk-option[data-destructive="true"][data-active="true"] { background: ${b(I("status-error","red"),10)}; }
.oc-sdk-option-hint { color: ${x}; }
.oc-sdk-popup-empty { color: ${x}; }

/* Checked stays neutral: the mark carries the state, and the primary colour stays with primary actions. */
.oc-sdk-check-box { border-color: ${Z}; border-radius: 4px; color: ${$}; transition: border-color 150ms ease-out; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-box { border-color: ${b($,60,Z)}; }
.oc-sdk-check-thumb { border-radius: 9999px; background: ${Z}; transition: background 150ms ease-out; }
.oc-sdk-check-thumb::after { border-radius: 9999px; background: ${Y}; transition: transform 150ms ease-out; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-thumb { background: ${J}; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-thumb::after { transform: translateX(var(--oc-sdk-thumb-travel, 16px)); }
.oc-sdk-check:focus-visible { box-shadow: none; }
.oc-sdk-check:focus-visible .oc-sdk-check-box, .oc-sdk-check:focus-visible .oc-sdk-check-thumb { ${Jo} }
.oc-sdk-check-desc { color: ${x}; }

.oc-sdk-tabs { border-radius: 10px; }
.oc-sdk-tabs[data-track="true"] { background: ${b($,4)}; box-shadow: inset 0 1px 2px 0 rgb(0 0 0 / 0.16); }
.oc-sdk-tab { border-radius: 8px; color: ${x}; transition: color 150ms ease-out, background 150ms ease-out; }
.oc-sdk-tab:hover { color: ${$}; }
.oc-sdk-tab[aria-selected="true"] { color: ${yt}; background: ${Mt}; border-color: ${Z}; }
.oc-sdk-tabs[data-track="true"] .oc-sdk-tab[aria-selected="true"] { color: ${de}; background: var(--oc-sdk-raised-bg); ${Dt} }
.oc-sdk-tab-count { color: ${x}; }

/* The app's neutral badge: a step of the text colour, the same in every theme. */
.oc-sdk-badge { border-radius: 9999px; background: ${b($,6)}; color: ${x}; }
.oc-sdk-badge[data-tone] { color: var(--oc-sdk-tone-text, var(--oc-sdk-tone)); background: ${b("var(--oc-sdk-tone)",15)}; }

.oc-sdk-row { border-radius: 6px; transition: background 120ms ease-out; }
.oc-sdk-row:hover, .oc-sdk-row[data-active="true"] { background: ${w}; }
.oc-sdk-row[aria-selected="true"] { background: ${Mt}; color: ${yt}; }
.oc-sdk-row-lead { font-family: ${Lt}; color: ${x}; }
.oc-sdk-row-sub { color: ${x}; }
.oc-sdk-row-meta { color: ${x}; }
.oc-sdk-row[aria-selected="true"] .oc-sdk-row-lead, .oc-sdk-row[aria-selected="true"] .oc-sdk-row-sub, .oc-sdk-row[aria-selected="true"] .oc-sdk-row-meta { color: inherit; opacity: .75; }
.oc-sdk-list-empty { color: ${x}; }

.oc-sdk-empty-body { color: ${x}; }

.oc-sdk-spinner { color: ${x}; }
.oc-sdk-spinner-ring { border-color: ${Z}; border-top-color: ${J}; border-radius: 9999px; }

/* Set apart by its tint alone, like the app's banners. */
.oc-sdk-banner { border-color: transparent; border-radius: 8px; background: ${b("var(--oc-sdk-tone)",10)}; }
.oc-sdk-banner-title { color: var(--oc-sdk-tone-text, var(--oc-sdk-tone)); }
.oc-sdk-banner-body { color: ${x}; }

.oc-sdk-separator { color: ${x}; }
.oc-sdk-separator::before, .oc-sdk-separator::after { background: ${b(Z,40)}; }

.oc-sdk-progress-label { color: ${x}; }
/* The app's progress: a groove a step of the text colour, green once done. Older bundles mark done only through aria-valuenow. */
.oc-sdk-progress-track { border-radius: 9999px; background: ${b($,6)}; }
.oc-sdk-progress-fill { border-radius: 9999px; background: var(--oc-sdk-tone, ${J}); }
.oc-sdk-progress-track[aria-valuenow="100"] > .oc-sdk-progress-fill:not([data-tone]) { background: ${I("status-success","currentColor")}; }
.oc-sdk-progress[data-done="true"] .oc-sdk-progress-value { color: ${I("success-text","inherit")}; }

.oc-sdk-text a { color: ${Nt}; text-decoration: underline; text-underline-offset: 2px; }
.oc-sdk-text img { border-radius: 8px; border: 1px solid ${b(Z,60)}; }
`,v=`
${et}
${kr}
${Zo}`;var Nr={queued:"Queued",starting:"Starting",running:"Running","cancel-requested":"Cancelling",succeeded:"Succeeded",failed:"Failed",cancelled:"Cancelled",interrupted:"Interrupted",unknown:"Unknown","sync-required":"Sync required"};function er(e){return Nr[e]??e}var W=Ut(),Bt=document.querySelector("#body"),H=null,j=null,Xt=!1,We=!1,$t=null,Kt=null,Vt=null,tr=null,Re=null,he=null,me=null,U=(e,r,s)=>{let d=document.createElement(e);return r&&(d.className=r),s!==void 0&&(d.textContent=s),d},vr=e=>{switch(e){case"success":case"warning":case"error":case"info":case"accent":return e;default:return""}},je=e=>e instanceof Error?e.message:String(e);async function Ft(e){let r=await W.serviceRequest({method:"GET",path:e,body:""}),s=JSON.parse(r.body||"{}");if(r.status<200||r.status>=300||s.ok===!1)throw new Error(s.error?.message??`Tug service returned HTTP ${r.status}`);return s.result??s}async function Lr(e){let s=(await W.listProjects()).projects??[];for(let d of s){if(d.directory===e)return d;try{if(((await W.listWorktrees(d.id)).worktrees??[]).some(R=>R.directory===e))return d}catch{}}return null}async function Pr(e){let r=await Lr(e);if(r===null)return{sessions:[],ids:[]};let d=(await W.listSessions(r.id)).sessions??[],u=new Map(d.map(f=>[f.id,f])),l=[],R=H===null?[]:[H];for(;R.length>0&&l.length<64;){let f=R.shift();if(!(l.includes(f)||!u.has(f))){l.push(f);for(let C of d)C.parentId===f&&!l.includes(C.id)&&R.push(C.id)}}return{sessions:d,ids:l}}function or(e,r){if(r!==null)for(let s of r.rows.slice(0,8)){if(s.kind==="note"){e.append(U("div",`note ${s.tone??""}`,s.text??""));continue}let d=U("div","row");s.tooltip&&(d.title=s.tooltip);let u=U("span",`dot ${vr(s.dot)}`);d.append(u,U("span","label",s.label??"")),s.value&&d.append(U("span","value",s.value)),e.append(d)}}function wr(e){if(e.live)return"info";switch(e.state){case"succeeded":return"success";case"failed":case"interrupted":case"unknown":return"error";case"cancelled":case"cancel-requested":return"warning";default:return"info"}}function Dr(e,r,s,d){if(e.append(U("div","head","Jobs")),r.length===0){d||e.append(U("div","note","No Tug jobs in this session."));return}let u=[...r.filter(l=>l.live),...r.filter(l=>!l.live)].slice(0,6);for(let l of u){let R=U("div","job"),f=U("span",`dot ${wr(l)}`);f.style.marginTop="4px";let C=U("span","command",l.command);C.title=l.command;let N=U("span","state",er(l.state)),V=U("div","meta"),L=U("span","meta-text",`${l.host}${l.replicaId===void 0?"":` \xB7 replica ${l.replicaId}`}`);if(V.append(L),R.append(f,C,N,V),s!==null&&l.sessionID!==s){let M=U("button","open","Open");M.title="Open the session that owns this job",M.setAttribute("aria-label",`Open the session that owns ${l.command}`),M.addEventListener("click",()=>{W.openSession(l.sessionID).catch(()=>{})}),V.append(M)}e.append(R)}}function Gr(e,r){let s=Object.keys(r.hosts?.hosts??{}).length,d=s===0?"No Tug host yet. Add one in Tug settings; after that the agent can run everything.":"Tug is not initialized for this project. The agent creates it with tug_init; you can also save the form in Tug settings.";e.append(U("div",`note ${s===0?"warning":""}`,d));let u=U("div","actions"),l=U("button","","Open Tug settings");l.addEventListener("click",()=>{W.openSurface("plugin:tug").catch(()=>{})}),u.append(l),e.append(u)}async function ue(){if(Xt){We=!0;return}Xt=!0;try{if(j===null){Vt=null,Re=null,he=null,me=null;let M=document.createDocumentFragment();M.append(U("div","note","Open a project to inspect its Tug hosts.")),Bt.replaceChildren(M);return}j!==Vt&&(Vt=j,Re=null,he=null,me=null),H!==tr&&(tr=H,me=null);let e=j,r=H,[s,d,u]=await Promise.allSettled([Ft(`/config?directory=${encodeURIComponent(j)}`),Ft(`/status-view?directory=${encodeURIComponent(j)}`),H===null?Promise.resolve({sessions:[],ids:[]}):Pr(j)]),l=[],R=Re;s.status==="fulfilled"?(R=s.value,Re=R):l.push(`Tug configuration could not be read: ${je(s.reason)}${Re===null?"":" Showing the last result."}`);let f=he;d.status==="fulfilled"?(f=d.value,he=f):l.push(`Tug status could not be read: ${je(d.reason)}${he===null?"":" Showing the last result."}`);let C=[];u.status==="fulfilled"?C=u.value.ids:l.push(`Child sessions could not be read: ${je(u.reason)}. Showing this session's jobs only.`);let N=me,V=!1;if(R?.configMissing!==!0&&H!==null){let M=[H,...C.filter(z=>z!==H)];try{N=(await Ft(`/session-jobs?session=${encodeURIComponent(M.join(","))}`)).jobs??[],me=N}catch(z){V=!0,l.push(`Tug jobs could not be read: ${je(z)}${N===null?"":" Showing the last result."}`)}}if(j!==e||H!==r){We=!0;return}let L=document.createDocumentFragment();for(let M of l)L.append(U("div","note warning",M));R?.configMissing?(Gr(L,R),or(L,f)):(or(L,f),H===null?L.append(U("div","note","Open a chat to inspect its Tug jobs.")):Dr(L,N??[],H,V)),Bt.replaceChildren(L)}finally{Xt=!1,We&&(We=!1,ue()),rr()}}function rr(){let e=Math.max(140,Math.min(480,Bt.scrollHeight+12));e!==Kt&&(Kt=e,W.setHeight(e).catch(()=>{}))}function Hr(){$t!==null&&window.clearInterval($t),$t=window.setInterval(()=>{ue()},1e4)}W.onReady(e=>{Ct(e,document.documentElement),j=e.directory,H=e.session?.id??null,Kt=null,Hr(),ue()});W.onDirectory(e=>{j=e,ue()});W.onSession(e=>{H=e?.id??null,ue()});W.onSessionLifecycle(()=>{ue()});window.addEventListener("resize",rr);})();
