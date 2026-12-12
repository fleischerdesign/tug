"use strict";(()=>{var E="openchamber.sdk";var ke="data-oc-scrolling",qe=`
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
:hover, [${ke}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${ke}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${ke}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${ke}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;function Qt(e){let r=e.documentElement;if(r.hasAttribute("data-oc-scrollbar-activity"))return;r.setAttribute("data-oc-scrollbar-activity","");let s=new WeakMap;e.addEventListener("scroll",l=>{let i=l.target===e?r:l.target;if(!(i instanceof Element))return;i.hasAttribute("data-oc-scrolling")||i.setAttribute("data-oc-scrolling","");let S=s.get(i);S!==void 0&&clearTimeout(S),s.set(i,setTimeout(()=>{s.delete(i),i.removeAttribute("data-oc-scrolling")},1e3))},{capture:!0,passive:!0})}var Qo=`(${Qt.toString()})(document);`;var Zt=e=>{let r=[],s=0,l=0;return{push:i=>{for(r.push(i),l+=i.length;l-s>e&&r.length>1;){let S=r.shift();l-=S?.length??0,s=0}},pull:i=>{let S=0;for(;S<i.length&&r.length>0;){let I=r[0],O=Math.min(i.length-S,I.length-s);i.set(I.subarray(s,s+O),S),S+=O,s+=O,s>=I.length&&(r.shift(),l-=I.length,s=0)}i.fill(0,S)},clear:()=>{r.length=0,s=0,l=0},get size(){return l-s}}};var ro=/^[a-z][a-z0-9-]{0,39}$/;var eo=e=>Object(e)===e&&!Array.isArray(e),Ye=(e,r)=>Object.keys(e).every(s=>r.includes(s)),to=e=>String(e)===e&&e.length>=1&&e.length<=60,oo=e=>String(e)===e&&e.length>=1&&e.length<=80,no=e=>{if(!Array.isArray(e)||e.length>4)return!1;let r=new Set;for(let s of e){if(!eo(s)||!ro.test(s.id)||!to(s.label)||s.disabled!==void 0&&s.disabled!==!0&&s.disabled!==!1||r.has(s.id))return!1;if(r.add(s.id),s.kind==="button"){if(!Ye(s,["kind","id","label","disabled"]))return!1;continue}if(s.kind!=="select"||!Ye(s,["kind","id","label","value","options","disabled"])||!oo(s.value)||!Array.isArray(s.options)||s.options.length<1||s.options.length>16)return!1;let l=new Set;for(let i of s.options){if(!eo(i)||!Ye(i,["value","label"])||!oo(i.value)||!to(i.label)||l.has(i.value))return!1;l.add(i.value)}if(!l.has(s.value))return!1}return!0};var er=1024*1024;var so=["{id}","{segment}","{segments+}"];var Xr=new Set(so);var io=["turn-finished","turn-failed","permission-asked","question-asked","turn-started","session-created","session-archived","session-deleted"];var Vr=new Set(io);var Qe=e=>"bytes"in e?e.bytes.byteLength:e.content.length,ao=(e,r)=>{if(e.path!==r.path||e.readOnly!==r.readOnly)return!1;if(e.encoding==="text"||r.encoding==="text")return e.encoding==="text"&&r.encoding==="text"&&e.content===r.content;if(e.bytes.byteLength!==r.bytes.byteLength)return!1;for(let s=0;s<e.bytes.byteLength;s+=1)if(e.bytes[s]!==r.bytes[s])return!1;return!0};var co=/^[A-Za-z0-9_-]{1,80}$/;var lo=["left","right","top","bottom"];var po=(e,r=0,s={remaining:16e3})=>{if(--s.remaining<0||r>=32)return!1;if(e===null)return!0;let l=Array.isArray(e)?e:Object(e)===e?Object.values(e):[];for(let i of l)if(!po(i,r+1,s))return!1;return!0},Ze=e=>{if(e===null||e===!0||e===!1)return!0;if(Array.isArray(e))return Object.keys(e).every(r=>/^(0|[1-9]\d*)$/.test(r)&&Number(r)<e.length)&&e.every(Ze);if(Object(e)===e){let r=Object.getPrototypeOf(e);return(r===null||r===Object.prototype)&&Object.values(e).every(Ze)}return String(e)===e||Number.isFinite(e)},et=e=>{try{return String(e.id)!==e.id||!co.test(e.id)||!Number.isFinite(e.anchor.x)||Math.abs(e.anchor.x)>1e5||!Number.isFinite(e.anchor.y)||Math.abs(e.anchor.y)>1e5||!Number.isFinite(e.anchor.width)||!Number.isFinite(e.anchor.height)||e.anchor.width<=0||e.anchor.height<=0||e.anchor.width>1e5||e.anchor.height>1e5||!Number.isInteger(e.width)||e.width<160||e.width>640||!Number.isInteger(e.height)||e.height<48||e.height>480||e.side!==void 0&&!lo.includes(e.side)||e.focus!==void 0&&e.focus!==!0&&e.focus!==!1||!po(e.data)||!Ze(e.data)?!1:JSON.stringify(e.data).length<=16e3}catch{return!1}};var uo=/^[0-9a-f]{7,64}$/i,_o=e=>uo.test(e),tt=255,Eo=(e,r,s)=>({openCommit:l=>_o(l)?e({channel:E,v:1,type:"open-commit",id:r(),payload:{sha:l}}):s("Commit id must be 7 to 64 hex characters."),openWalkthrough:({base:l})=>{let i=l.trim();return!i||i.length>tt?s(`Base must contain 1 to ${tt} characters.`):e({channel:E,v:1,type:"open-walkthrough",id:r(),payload:{base:i}})}});var rt=2e3;var So=["file","directory","other","missing"],nt=e=>!!(e&&"sessionId"in e),st=e=>!!(e&&"sent"in e&&!("sessionId"in e));var Ue=500,Ce=32e3,fo=16e3,Ao=128,Oo=200,Ro=2e3,ho=16e3,mo=80,Io=200,go=16e3;var xo=2e3;var it=2e4,Me=1024,ye=2e6;var Ne=64e3,ve=8e3,at=4e3;var ct=96e4,tr=60*6e4;var bo=999,ko=1e4,Se=500,Uo=["HOST_UNAVAILABLE","HOST_TIMEOUT","HOST_REJECTED","DISCONNECTED","DISABLED","BAD_PATH","NO_INTEGRATION","NO_SERVICE","SERVICE_FAILED","REQUEST_FAILED","RESPONSE_TOO_LARGE","NO_SESSION","SESSION_BUSY","NOT_GRANTED","NO_DIRECTORY","NOT_FOUND","FILE_TOO_LARGE","DENIED","NO_MODEL","MODEL_FAILED","UNSUPPORTED"],Co=["stopped","starting","ready","failed"],or=new Set(Uo),Mo=e=>or.has(e),yo=e=>e&&Mo(e)?e:"HOST_REJECTED",re=e=>e===void 0?!1:e===null||e===!0||e===!1||String(e)===e?!0:Number(e)===e?Number.isFinite(e):Array.isArray(e)?e.every(re):Object(e)===e?Object.values(e).every(re):!1,No=e=>re(e)&&JSON.stringify(e).length<=go,To=e=>e?.trim().slice(0,Io)??"",ne=e=>{let r=e.id.trim().slice(0,Ao),s=e.title.trim().slice(0,Oo),l=e.url.trim().slice(0,Ro),i=e.text?.trim().slice(0,ho),S=e.author?.trim().slice(0,mo),I=e.kind==="pull"?"pull":"issue",O={providerId:e.providerId.trim(),id:r,title:s||r,url:l,kind:I};if(i&&(O.text=i),S&&(O.author=S),I==="pull"){let M=To(e.branches?.head),F=To(e.branches?.base);M&&F&&(O.branches={head:M,base:F})}return No(e.data)&&(O.data=e.data),O},dt=e=>{let r=ne(e);return e.projectId&&(r.projectId=e.projectId),e.navigation&&(r.navigation=e.navigation),e.worktree&&(r.worktree=e.worktree),r},lt=e=>{let r={text:e.text.trim().slice(0,fo)};return e.send&&(r.send=!0),r},pt=e=>e===null||!Number.isFinite(e)?null:Math.min(bo,Math.max(0,Math.round(e))),ut=e=>Number.isFinite(e)?Math.min(ko,Math.max(0,Math.ceil(e))):0;var se=e=>e.length>0&&e.length<=Me&&!e.includes("\0")&&!e.includes("\\");var Le=e=>!e.startsWith("/")||e.includes("\0")||e.includes("\\")||e.includes("://")||e.length>xo?!1:!e.split("/").some(s=>s==="."||s===".."),rr=new Set(Co),_t=e=>!!(e&&"status"in e&&rr.has(String(e.status))&&!("body"in e)),Pe=e=>!!(e&&"status"in e&&"body"in e&&Number.isInteger(e.status)),Et=e=>!!(e&&"content"in e&&String(e.content)===e.content),Tt=e=>!!(e&&"written"in e&&e.written===!0),St=e=>!!(e&&"entries"in e&&Array.isArray(e.entries)),nr=new Set(So),ft=e=>!!(e&&"kind"in e&&"size"in e&&nr.has(String(e.kind))&&Number.isFinite(e.size)),At=e=>!!(e&&"text"in e&&String(e.text)===e.text&&!("status"in e)),sr=new Set(["workspace","shells","ready","directory","session","connection","settings","session-lifecycle","item","resolve","action","service-event","status-control-event","popover-closed","file-open","file-snapshot","file-saved","generate-late","microphone-audio","microphone-ended"]),ir=e=>Object(e)===e?e:null,ot=e=>String(e)===e&&e.length>0,ar=e=>{if(!ot(e.id))return null;if(e.ok===!0){let r={channel:E,v:1,type:"result",id:e.id,ok:!0};return Object(e.payload)===e.payload&&(r.payload=e.payload),r}return e.ok===!1&&ot(e.error)?{channel:E,v:1,type:"result",id:e.id,ok:!1,error:e.error,code:yo(ot(e.code)?e.code:void 0)}:null},Ot=e=>{let r=ir(e);return!r||r.channel!==E||r.v!==1?null:r.type==="result"?ar(r):!sr.has(String(r.type))||Object(r.payload)!==r.payload?null:r};var vo=e=>"key"in e&&"metaKey"in e&&"ctrlKey"in e,cr=e=>(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==="s",d=class extends Error{code;constructor(r,s){super(s),this.name="HostRequestError",this.code=r}},Lo=()=>Promise.reject(new d("BAD_PATH",'Request path must start with "/" and stay on the declared origin.')),we=()=>Promise.reject(new d("BAD_PATH",`File path must be 1 to ${Me} characters without NUL or backslash.`)),Ge=e=>{if(e!==void 0){if(Object(e)!==e||Array.isArray(e)||e.scope!==void 0&&e.scope!=="instance"&&e.scope!=="device")throw new d("HOST_REJECTED",'Storage scope must be "instance" or "device".');return e.scope==="device"?"device":void 0}},_=e=>(e.value+=1,`oc-${e.value}`),gt=(e={})=>{let r=e.target??("window"in globalThis?window:null);if(!r)throw new d("HOST_UNAVAILABLE","No window. connectHost runs in a browser frame.");let s=e.acceptSource??(t=>t===r.parent),l=e.requestTimeoutMs??it,i=new Set,S=new Set,I=new Set,O=new Set,M=new Set,F=new Set,K=new Set,Ae=new Set,Oe=new Set,Re=new Set,he=new Set,Q=new Set,Be=[],le=null,pe=null,me=new Set,Ie=new Set,ue=null,_e=null,Ke=!1,Z=new Map,ee=new Map,te=new Map,H=!1,u={value:0},p=null,W=null,Ee=!1,Te=!1,Xt=null,w=null,$t=t=>t?{sessionId:t.id,phase:t.busy?"started":"completed"}:null,N=t=>{r.parent.postMessage(t,"*")},Vt=()=>{H||r.parent===r||Q.size===0||p?.features?.lateGenerateResults!==!0||N({channel:E,v:1,type:"generate-late-listen"})},R=(t,o)=>{for(let c of t)try{c(o)}catch(a){console.error(a)}},Ft=t=>{if(!(t instanceof MessageEvent)||!s(t.source))return;let o=Ot(t.data);if(!o)return;if(o.type==="workspace"){let a=ee.get(o.payload.subscriptionId);a&&R([a],o.payload.snapshot);return}if(o.type==="shells"){let a=te.get(o.payload.subscriptionId);a&&R([a],o.payload.snapshot);return}if(o.type==="microphone-audio"){w?.queue.push(o.payload.samples);return}if(o.type==="microphone-ended"){let a=w;if(!a)return;w=null,a.release(),R(a.endedListeners,o.payload.reason);return}if(o.type==="ready"){p=o.payload,W=$t(o.payload.session),R(i,o.payload),R(S,o.payload.directory),R(I,o.payload.session),W&&R(O,W),R(M,o.payload.connection),R(F,o.payload.settings),R(K,o.payload.item),o.payload.block&&R(Ae,o.payload.block),Vt();return}if(o.type==="service-event"){R(Oe,o.payload);return}if(o.type==="generate-late"){Q.size===0?Be.push(o.payload):R(Q,o.payload);return}if(o.type==="directory"){p&&(p={...p,directory:o.payload.directory}),R(S,o.payload.directory);return}if(o.type==="session"){p&&(p={...p,session:o.payload.session}),o.payload.session?W?.sessionId!==o.payload.session.id&&(W=$t(o.payload.session)):W=null,R(I,o.payload.session);return}if(o.type==="session-lifecycle"){W=o.payload,R(O,o.payload);return}if(o.type==="connection"){p&&(p={...p,connection:o.payload.connection}),R(M,o.payload.connection);return}if(o.type==="settings"){p&&(p={...p,settings:o.payload.settings}),R(F,o.payload.settings);return}if(o.type==="item"){p&&(p={...p,item:o.payload.item}),R(K,o.payload.item);return}if(o.type==="status-control-event"){R(Re,o.payload);return}if(o.type==="popover-closed"){R(he,o.payload);return}if(o.type==="action"){let a=A=>{H||N({channel:E,v:1,type:"action-result",id:o.id,payload:A})},f=pe;if(!f){a({ok:!1,error:"This extension does not handle background actions."});return}Promise.resolve().then(()=>f(o.payload)).then(()=>a({ok:!0}),A=>{let h=(A instanceof Error?A.message:String(A)).trim();a({ok:!1,error:(h||"Action failed.").slice(0,Se)})});return}if(o.type==="file-open"){let a=o.payload;if(_e&&ao(_e,a))return;_e=a,R(me,o.payload);return}if(o.type==="file-saved"){R(Ie,o.payload.version);return}if(o.type==="file-snapshot"){let a=h=>{H||N({channel:E,v:1,type:"file-snapshot-result",id:o.id,payload:h})},f=h=>a({error:(h.trim()||"Could not read the edited file.").slice(0,Se)}),A=ue;if(!A){f("This extension does not edit files.");return}Promise.resolve().then(()=>A(o.payload.purpose)).then(h=>{if(Qe(h)>2e7){f(`The file is over ${2e7} ${"bytes"in h?"bytes":"characters"}.`);return}if(h.version.length>256){f(`The snapshot version is over ${256} characters.`);return}a({snapshot:"bytes"in h?{bytes:h.bytes,version:h.version}:{content:h.content,version:h.version}})},h=>f(h instanceof Error?h.message:String(h)));return}if(o.type==="resolve"){let a=A=>{N({channel:E,v:1,type:"resolve-result",id:o.id,payload:A})},f=le;if(!f){a({error:"This extension does not resolve commands."});return}Promise.resolve().then(()=>f(o.payload)).then(A=>a({item:A?ne(A):null}),A=>{let h=(A instanceof Error?A.message:String(A)).trim();a({error:(h||"Command failed.").slice(0,Se)})});return}let c=Z.get(o.id);if(c){if(clearTimeout(c.timer),Z.delete(o.id),o.ok){c.resolve(o.payload);return}c.reject(new d(o.code,o.error))}};r.addEventListener("message",Ft),N({channel:E,v:1,type:"hello"});let C=(t,o=l)=>H||r.parent===r?Promise.reject(new d("HOST_UNAVAILABLE","No host frame. This page is not in an iframe.")):new Promise((c,a)=>{let f=setTimeout(()=>{Z.delete(t.id),a(new d("HOST_TIMEOUT","Host did not answer in time."))},o);Z.set(t.id,{resolve:c,reject:a,timer:f}),N(t)}),k=t=>C(t).then(()=>{}),g={channel:E,v:1},We=t=>{!H&&r.parent!==r&&N(t)},Bt=()=>We({...g,type:"file-save"}),je=()=>{!H&&r.parent!==r&&N({...g,type:"microphone-close",id:_(u)})},qo=async()=>{if(w)throw new d("HOST_REJECTED","The microphone is already open in this frame.");if(p?.features?.microphone!==!0)throw new d("UNSUPPORTED","This OpenChamber cannot share the microphone with extensions.");let t=globalThis.AudioContext;if(typeof t!="function")throw new d("UNSUPPORTED","This frame has no Web Audio.");let o=new t;if(o.sampleRate<8e3||o.sampleRate>192e3)throw o.close().catch(()=>{}),new d("UNSUPPORTED",`Audio at ${o.sampleRate} Hz is not supported.`);let c=o.state==="suspended"?o.resume().catch(()=>{}):void 0,a=Zt(Math.round(o.sampleRate/4)),f=o.createScriptProcessor(1024,1,1);f.onaudioprocess=D=>a.pull(D.outputBuffer.getChannelData(0));let A=o.createMediaStreamDestination();f.connect(A);let h=new Set,oe={queue:a,endedListeners:h,release:()=>{f.onaudioprocess=null,f.disconnect(),a.clear();for(let D of A.stream.getTracks())D.stop();o.close().catch(()=>{})}};w=oe;try{let D=await C({...g,type:"microphone-open",id:_(u),payload:{sampleRate:o.sampleRate}},12e4);if(!D||!("opened"in D)||D.opened!==!0)throw new d("HOST_REJECTED","Host did not open the microphone.");if(await c,w!==oe)throw new d("DISCONNECTED","The microphone closed while it was opening.")}catch(D){throw w===oe&&(w=null),oe.release(),je(),D}return{stream:A.stream,close:()=>{w===oe&&(w=null,oe.release(),je())},onEnded:D=>(h.add(D),()=>{h.delete(D)})}},Kt=t=>{!vo(t)||!cr(t)||(t.preventDefault(),Bt())},Wt=t=>{!vo(t)||t.key!=="Escape"||p?.surface!=="popover"||!p.popover||(t.preventDefault(),qt(p.popover.id,"escape").catch(()=>{}))},ge=()=>{let t=p?.surface==="popover"?p.popover:void 0;if(!t)return;let o=Ee||Te;Xt!==o&&(Xt=o,Yt(t.id,o).catch(()=>{}))},xe=()=>{p?.surface!=="popover"||Ee||(Ee=!0,ge())},jt=t=>{p?.surface!=="popover"||t.relatedTarget!==null||!Ee||(Ee=!1,ge())},zt=()=>{p?.surface!=="popover"||Te||(Te=!0,ge())},Jt=()=>{p?.surface!=="popover"||!Te||(Te=!1,ge())},X=(t,o=1024)=>{if(!t.trim()||t.length>o)throw new d("HOST_REJECTED",`Identity must contain 1 to ${o} characters.`)},ze=async t=>{t.kind!=="projects"&&X(t.projectId);let o=await C({...g,type:"workspace-read",id:_(u),payload:t});if(!o||!("kind"in o)||!("state"in o)||o.kind!==t.kind)throw new d("HOST_REJECTED","Host did not return workspace data.");return o},Je=async(t,o)=>{t.kind!=="projects"&&X(t.projectId);let c=_(u);ee.set(c,o);try{await k({...g,type:"workspace-subscribe",id:_(u),payload:{subscriptionId:c,query:t}})}catch(a){throw ee.delete(c),H||N({...g,type:"workspace-unsubscribe",id:_(u),payload:{subscriptionId:c}}),a}return()=>{!ee.delete(c)||H||N({...g,type:"workspace-unsubscribe",id:_(u),payload:{subscriptionId:c}})}},Yo=async(t,o)=>{t.kind==="session"&&X(t.sessionId),t.kind==="project"&&X(t.projectId);let c=_(u);te.set(c,o);try{await k({...g,type:"shells-subscribe",id:_(u),payload:{subscriptionId:c,scope:t}})}catch(a){throw te.delete(c),H||N({...g,type:"shells-unsubscribe",id:_(u),payload:{subscriptionId:c}}),a}return()=>{!te.delete(c)||H||N({...g,type:"shells-unsubscribe",id:_(u),payload:{subscriptionId:c}})}},be=async t=>{if("key"in t&&(t.key.length===0||t.key.length>128))throw new d("HOST_REJECTED","Storage key must contain 1 to 128 characters.");if(t.op==="set"&&!re(t.value))throw new d("HOST_REJECTED","Storage values must be JSON.");if(t.op==="set"&&new TextEncoder().encode(JSON.stringify(t.value)).length>65536)throw new d("HOST_REJECTED","Storage value exceeds 64 KiB.");if(t.scope==="device"&&p?.features?.deviceStorage!==!0)throw new d("UNSUPPORTED","This host does not support device storage.");let o=await C({...g,type:"storage",id:_(u),payload:t});if(!o||!("storage"in o)||o.op!==t.op)throw new d("HOST_REJECTED","Host did not return storage data.");return o},qt=(t,o)=>p?.features?.popovers!==!0&&!(p?.surface==="popover"&&p.popover?.id===t)?Promise.reject(new d("UNSUPPORTED","This host does not support popovers.")):k({...g,type:"popover-close",id:_(u),payload:o?{id:t,reason:o}:{id:t}}),Yt=(t,o)=>p?.features?.popovers!==!0&&!(p?.surface==="popover"&&p.popover?.id===t)?Promise.reject(new d("UNSUPPORTED","This host does not support popovers.")):k({...g,type:"popover-anchor",id:_(u),payload:{id:t,active:o}});return r.addEventListener("keydown",Wt,!0),r.addEventListener("pointerover",xe),r.addEventListener("pointermove",xe),r.addEventListener("pointerout",jt),r.addEventListener("focus",zt),r.addEventListener("blur",Jt),{onAction:t=>(pe=t,()=>{pe===t&&(pe=null)}),listProjects:async()=>{let t=await ze({kind:"projects"});if(t.kind!=="projects")throw new d("HOST_REJECTED","Expected projects.");return t},listWorktrees:async t=>{let o=await ze({kind:"worktrees",projectId:t});if(o.kind!=="worktrees")throw new d("HOST_REJECTED","Expected worktrees.");return o},listSessions:async t=>{let o=await ze({kind:"sessions",projectId:t});if(o.kind!=="sessions")throw new d("HOST_REJECTED","Expected sessions.");return o},onProjects:t=>Je({kind:"projects"},o=>{o.kind==="projects"&&t(o)}),onWorktrees:(t,o)=>Je({kind:"worktrees",projectId:t},c=>{c.kind==="worktrees"&&o(c)}),onSessions:(t,o)=>Je({kind:"sessions",projectId:t},c=>{c.kind==="sessions"&&o(c)}),onRunningShells:(t,o)=>Yo(t,o),readShellOutput:async(t,o)=>{X(t,128);let c=o?.cursor;if(c!==void 0&&(!Number.isInteger(c)||c<0))throw new d("HOST_REJECTED","Shell output cursor must be a non-negative integer.");let a=o?.tailBytes;if(a!==void 0&&(!Number.isInteger(a)||a<1||a>65536))throw new d("HOST_REJECTED",`Shell output tailBytes must be an integer between 1 and ${65536}.`);let A=await C({...g,type:"shell-output",id:_(u),payload:{shellId:t,cursor:c,tailBytes:a}});if(!A||typeof A.output!="string"||!Number.isFinite(A.cursor))throw new d("HOST_REJECTED","Host did not return shell output.");return A},stopShell:async t=>{if(X(t,128),(await C({...g,type:"shell-stop",id:_(u),payload:{shellId:t}}))?.stopped!==!0)throw new d("HOST_REJECTED","Host did not stop the shell.");return{stopped:!0}},openSession:async t=>{X(t),await k({...g,type:"open-session",id:_(u),payload:{sessionId:t}})},storage:{get:async(t,o)=>{let c=Ge(o),a={op:"get",key:t};c&&(a.scope=c);let f=await be(a);return f.op==="get"&&f.found?f.value:void 0},set:async(t,o,c)=>{let a=Ge(c),f={op:"set",key:t,value:o};a&&(f.scope=a),await be(f)},delete:async(t,o)=>{let c=Ge(o),a={op:"delete",key:t};c&&(a.scope=c),await be(a)},keys:async t=>{let o=Ge(t),c={op:"keys"};o&&(c.scope=o);let a=await be(c);if(a.op!=="keys")throw new d("HOST_REJECTED","Expected storage keys.");return a.keys}},onReady:t=>(i.add(t),p&&t(p),()=>{i.delete(t)}),onDirectory:t=>(S.add(t),p&&t(p.directory),()=>{S.delete(t)}),onSession:t=>(I.add(t),p&&t(p.session),()=>{I.delete(t)}),onSessionLifecycle:t=>(O.add(t),W&&t(W),()=>{O.delete(t)}),onConnection:t=>(M.add(t),p&&t(p.connection),()=>{M.delete(t)}),onSettings:t=>(F.add(t),p&&t(p.settings),()=>{F.delete(t)}),onItem:t=>(K.add(t),p&&t(p.item),()=>{K.delete(t)}),onBlock:t=>(Ae.add(t),p?.block&&t(p.block),()=>{Ae.delete(t)}),onServiceEvent:t=>(Oe.add(t),()=>{Oe.delete(t)}),onStatusControl:t=>(Re.add(t),()=>{Re.delete(t)}),onPopoverClosed:t=>(he.add(t),()=>{he.delete(t)}),setStatusControls:t=>p?.features?.statusControls!==!0?Promise.reject(new d("UNSUPPORTED","This host does not support status controls.")):no(t)?k({...g,type:"status-controls",id:_(u),payload:{controls:t}}):Promise.reject(new d("HOST_REJECTED","Status controls must have unique bounded ids and valid selected options.")),openPopover:t=>p?.features?.popovers!==!0?Promise.reject(new d("UNSUPPORTED","This host does not support popovers.")):et(t)?k({...g,type:"popover-open",id:_(u),payload:t}):Promise.reject(new d("HOST_REJECTED","Popover requests need bounded geometry and JSON data.")),closePopover:qt,setPopoverAnchorActive:Yt,onResolve:t=>(le=t,()=>{le===t&&(le=null)}),toast:t=>{let o=t.message.trim();return!o||o.length>Ue?Promise.reject(new d("HOST_REJECTED",`Toast message must contain 1 to ${Ue} characters.`)):t.copy&&t.copy!==!0&&(!t.copy.text.length||t.copy.text.length>Ce)?Promise.reject(new d("HOST_REJECTED",`Toast copy text must contain 1 to ${Ce} characters.`)):k({channel:E,v:1,type:"toast",id:_(u),payload:{...t,message:o}})},openUrl:t=>k({channel:E,v:1,type:"open-url",id:_(u),payload:{url:t}}),...Eo(k,()=>_(u),t=>Promise.reject(new d("HOST_REJECTED",t))),answerBlock:t=>k({channel:E,v:1,type:"block-answer",id:_(u),payload:{text:t.trim().slice(0,rt)}}),openSurface:t=>k({channel:E,v:1,type:"open-surface",id:_(u),payload:{surfaceId:t}}),writeClipboard:t=>k({channel:E,v:1,type:"clipboard-write",id:_(u),payload:{text:t}}),compose:t=>k({channel:E,v:1,type:"compose",id:_(u),payload:t}),attach:t=>k({channel:E,v:1,type:"attach",id:_(u),payload:ne(t)}),startSession:async t=>{t.projectId!==void 0&&X(t.projectId);let o=t.worktree;o&&o!==!0&&(o.kind==="existing"?X(o.directory):(o.name!==void 0&&X(o.name,200),o.baseBranch!==void 0&&X(o.baseBranch,200)));let c=await C({channel:E,v:1,type:"start-session",id:_(u),payload:dt(t)},e.requestTimeoutMs??18e4);if(!nt(c))throw new d("HOST_REJECTED","Host did not return a session.");return c},prompt:t=>C({channel:E,v:1,type:"prompt",id:_(u),payload:lt(t)}).then(o=>{if(!st(o))throw new d("HOST_REJECTED","Host did not return a prompt result.");return o}),sessionLink:t=>k({channel:E,v:1,type:"session-link",id:_(u),payload:ne(t)}),close:()=>k({channel:E,v:1,type:"close",id:_(u)}),oauthStart:()=>k({channel:E,v:1,type:"oauth-start",id:_(u)}),oauthDisconnect:()=>k({channel:E,v:1,type:"oauth-disconnect",id:_(u)}),request:t=>(Le(t.path)?C({channel:E,v:1,type:"request",id:_(u),payload:t}):Lo()).then(o=>{if(!Pe(o))throw new d("HOST_REJECTED","Host request result was empty.");return o}),serviceRequest:t=>(Le(t.path)?C({channel:E,v:1,type:"service-request",id:_(u),payload:t}):Lo()).then(o=>{if(!Pe(o))throw new d("HOST_REJECTED","Host service request result was empty.");return o}),serviceStatus:()=>C({channel:E,v:1,type:"service-status",id:_(u)}).then(t=>{if(!_t(t))throw new d("HOST_REJECTED","Host did not return service status.");return t}),readFile:t=>(se(t)?C({channel:E,v:1,type:"file-read",id:_(u),payload:{path:t}}):we()).then(o=>{if(!Et(o))throw new d("HOST_REJECTED","Host did not return file content.");return o}),writeFile:(t,o)=>se(t)?o.length>ye?Promise.reject(new d("FILE_TOO_LARGE",`Content is over ${ye} characters.`)):C({channel:E,v:1,type:"file-write",id:_(u),payload:{path:t,content:o}}).then(c=>{if(!Tt(c))throw new d("HOST_REJECTED","Host did not confirm the write.");return c}):we(),listDir:t=>(se(t)?C({channel:E,v:1,type:"file-list",id:_(u),payload:{path:t}}):we()).then(o=>{if(!St(o))throw new d("HOST_REJECTED","Host did not return directory entries.");return o}),stat:t=>(se(t)?C({channel:E,v:1,type:"file-stat",id:_(u),payload:{path:t}}):we()).then(o=>{if(!ft(o))throw new d("HOST_REJECTED","Host did not return file status.");return o}),generate:t=>{let o=t.prompt.trim(),c=t.system?.trim();if(o.length===0||o.length>Ne)return Promise.reject(new d("HOST_REJECTED",`Prompt must be 1 to ${Ne} characters.`));if(c!==void 0&&(c.length===0||c.length>ve))return Promise.reject(new d("HOST_REJECTED",`System prompt must be 1 to ${ve} characters.`));let a=t.maxOutputTokens===void 0?void 0:Math.min(at,Math.max(1,Math.floor(t.maxOutputTokens)));if(a!==void 0&&!Number.isFinite(a))return Promise.reject(new d("HOST_REJECTED","maxOutputTokens must be a number."));let f={prompt:o};return c!==void 0&&(f.system=c),a!==void 0&&(f.maxOutputTokens=a),C({channel:E,v:1,type:"generate",id:_(u),payload:f},e.requestTimeoutMs??ct).then(A=>{if(!At(A))throw new d("HOST_REJECTED","Host did not return generated text.");return A})},onLateGenerateResult:t=>{Q.add(t);for(let o of Be.splice(0))R([t],o);return Vt(),()=>{Q.delete(t)}},openMicrophone:qo,setBadge:t=>k({channel:E,v:1,type:"badge",id:_(u),payload:{count:pt(t)}}),setHeight:t=>k({channel:E,v:1,type:"resize",id:_(u),payload:{height:ut(t)}}),onFileOpen:t=>(me.add(t),Ke||(Ke=!0,r.addEventListener("keydown",Kt,!0)),_e&&t(_e),()=>{me.delete(t)}),onFileSnapshot:t=>(ue=t,()=>{ue===t&&(ue=null)}),onFileSaved:t=>(Ie.add(t),()=>{Ie.delete(t)}),reportFileChange:t=>We({...g,type:"file-change",payload:{dirty:t.dirty,edited:t.edited}}),requestFileSave:Bt,reportFileUnsupported:()=>We({...g,type:"file-unsupported"}),dispose:()=>{for(let t of ee.keys())N({...g,type:"workspace-unsubscribe",id:_(u),payload:{subscriptionId:t}});ee.clear();for(let t of te.keys())N({...g,type:"shells-unsubscribe",id:_(u),payload:{subscriptionId:t}});te.clear(),w&&(je(),w.release(),w=null),H=!0,le=null,pe=null,ue=null,me.clear(),Ie.clear(),Ke&&r.removeEventListener("keydown",Kt,!0),r.removeEventListener("message",Ft),r.removeEventListener("keydown",Wt,!0),r.removeEventListener("pointerover",xe),r.removeEventListener("pointermove",xe),r.removeEventListener("pointerout",jt),r.removeEventListener("focus",zt),r.removeEventListener("blur",Jt);for(let t of Z.values())clearTimeout(t.timer),t.reject(new d("HOST_UNAVAILABLE","Host client was disposed."));Z.clear(),i.clear(),S.clear(),I.clear(),O.clear(),M.clear(),F.clear(),K.clear(),Ae.clear(),Oe.clear(),Re.clear(),he.clear(),Q.clear(),Be.length=0}}};var Xo=["browser.open","browser.snapshot","browser.click","browser.type","browser.select","browser.scroll","browser.back","browser.forward","browser.inspect","browser.capture","browser.resize","browser.close"];var dn=new Set(Xo);var dr=10*6e4;var lr=10*6e4;var pr=10*6e4;var ur=10*6e4;var $o=["none","agent","user"];var pn=new Set($o);var _r=[["--oc-bg","background"],["--oc-elevated","elevated"],["--oc-fg","foreground"],["--oc-muted","muted"],["--oc-subtle","subtle"],["--oc-border","border"],["--oc-hover","hover"],["--oc-selection","selection"],["--oc-focus","focus"],["--oc-primary","primary"],["--oc-muted-surface","mutedSurface"],["--oc-elevated-fg","elevatedForeground"],["--oc-active","active"],["--oc-selection-fg","selectionForeground"],["--oc-primary-fg","primaryForeground"],["--oc-primary-text","primaryText"],["--oc-success-text","successText"],["--oc-warning-text","warningText"],["--oc-error-text","errorText"],["--oc-info-text","infoText"],["--oc-success","success"],["--oc-warning","warning"],["--oc-error","error"],["--oc-info","info"],["--oc-font","font"],["--oc-mono","mono"],["--oc-radius","radius"],["--surface-background","background"],["--surface-elevated","elevated"],["--surface-foreground","foreground"],["--surface-muted-foreground","muted"],["--surface-subtle","subtle"],["--interactive-border","border"],["--interactive-hover","hover"],["--interactive-selection","selection"],["--interactive-focus-ring","focus"],["--primary","primary"],["--surface-muted","mutedSurface"],["--surface-elevated-foreground","elevatedForeground"],["--interactive-active","active"],["--interactive-selection-foreground","selectionForeground"],["--primary-foreground","primaryForeground"],["--primary-text","primaryText"],["--success-text","successText"],["--warning-text","warningText"],["--error-text","errorText"],["--info-text","infoText"],["--status-success","success"],["--status-warning","warning"],["--status-error","error"],["--status-info","info"],["--font-sans","font"],["--font-mono","mono"],["--radius","radius"]],Er=[["--oc-syntax-keyword","--syntax-keyword","syntaxKeyword"],["--oc-syntax-string","--syntax-string","syntaxString"],["--oc-syntax-number","--syntax-number","syntaxNumber"],["--oc-syntax-function","--syntax-function","syntaxFunction"],["--oc-syntax-type","--syntax-type","syntaxType"],["--oc-syntax-comment","--syntax-comment","syntaxComment"],["--oc-syntax-variable","--syntax-variable","syntaxVariable"],["--oc-syntax-operator","--syntax-operator","syntaxOperator"]],Vo=(e,r)=>{r.style.colorScheme=e.mode;for(let[s,l]of _r)r.style.setProperty(s,e.tokens[l]);for(let[s,l,i]of Er){let S=e.tokens[i]??"";r.style.setProperty(s,S),r.style.setProperty(l,S)}r.style.setProperty("font-family",e.tokens.font),r.style.setProperty("font-size",e.tokens.fontSize??"0.875rem"),r.style.setProperty("line-height","1.45"),r.style.setProperty("color",e.tokens.foreground)},xt=(e,r)=>{Vo(e.theme,r),r.dataset&&(r.dataset.ocSurface=e.surface,r.dataset.ocTheme=e.theme.mode)};var Tr={"surface-background":"bg","surface-elevated":"elevated","surface-elevated-foreground":"elevated-fg","surface-foreground":"fg","surface-muted-foreground":"muted","surface-muted":"muted-surface","surface-subtle":"subtle","interactive-border":"border","interactive-hover":"hover","interactive-active":"active","interactive-selection":"selection","interactive-selection-foreground":"selection-fg","interactive-focus-ring":"focus",primary:"primary","primary-foreground":"primary-fg","primary-text":"primary-text","success-text":"success-text","warning-text":"warning-text","error-text":"error-text","info-text":"info-text","status-success":"success","status-warning":"warning","status-error":"error","status-info":"info","font-sans":"font","font-mono":"mono",radius:"radius"},m=(e,r)=>`var(--${e}, var(--oc-${Tr[e]}, ${r}))`,z=m("surface-background","transparent"),He=m("surface-elevated","transparent"),ie=m("surface-elevated-foreground","inherit"),G=m("surface-foreground","inherit"),x=m("surface-muted-foreground","gray"),Sr=m("surface-muted","transparent"),q=m("interactive-border","currentColor"),v=m("interactive-hover","transparent"),Y=m("interactive-active","transparent"),bt=m("interactive-selection","transparent"),kt=m("interactive-selection-foreground","inherit"),j=m("primary","currentColor"),Ut=m("primary-text","inherit"),Ct=m("error-text","inherit"),fr=m("font-sans","inherit"),Mt=m("font-mono","monospace"),Wo=m("radius","9px"),yt=`calc(${Wo} - 2px)`,Fo=`calc(${Wo} - 4px)`,b=(e,r,s="transparent")=>`color-mix(in srgb, ${e} ${r}%, ${s})`,Bo=`background-image: linear-gradient(${v}, ${v});`,Nt=(e,r="0.5px")=>`box-shadow: inset 0 0 0 ${r} ${e}, var(--oc-sdk-field-lift);`,vt="border-color: var(--oc-sdk-edge); box-shadow: var(--oc-sdk-raised-lift);",Ko="box-shadow: var(--oc-sdk-lit);",Lt=`inset 0 0.5px 0 0 ${b(G,8)}, 0 1px 2px 0 rgb(0 0 0 / 0.4)`,Ar=`
:root {
  --oc-sdk-edge: ${b(G,16)};
  --oc-sdk-field-bg: ${He};
  --oc-sdk-raised-bg: ${z};
  --oc-sdk-field-lift: inset 0 1px 2px 0 rgb(0 0 0 / 0.04);
  --oc-sdk-raised-lift: 0 1px 1.5px 0 rgb(0 0 0 / 0.08);
  --oc-sdk-lit: inset 0 1px 0 0 rgb(255 255 255 / 0.2), 0 1px 1.5px 0 rgb(0 0 0 / 0.1);
  --oc-sdk-float-edge: rgb(0 0 0 / 0.14);
  --oc-sdk-float: inset 0 1px 0 0 rgb(255 255 255 / 0.7), 0 1px 2px -0.5px rgb(0 0 0 / 0.06), 0 4px 8px -2px rgb(0 0 0 / 0.08), 0 12px 20px -4px rgb(0 0 0 / 0.06);
}
:root[data-oc-theme="dark"] {
  --oc-sdk-edge: ${b(G,14)};
  --oc-sdk-field-bg: ${b(z,50,He)};
  --oc-sdk-raised-bg: ${He};
  --oc-sdk-field-lift: ${Lt};
  --oc-sdk-raised-lift: ${Lt};
  --oc-sdk-lit: ${Lt};
  --oc-sdk-float-edge: rgb(0 0 0 / 0.55);
  --oc-sdk-float: inset 0 1px 0 0 rgb(255 255 255 / 0.04), inset 0 0 0 0.5px rgb(255 255 255 / 0.08), 0 8px 16px 0 rgb(0 0 0 / 0.25), 0 4px 8px 0 rgb(0 0 0 / 0.25);
}`,De=e=>{let r=m(`status-${e}`,"currentColor");return`
.oc-sdk[data-tone="${e}"], .oc-sdk [data-tone="${e}"] { --oc-sdk-tone: ${r}; --oc-sdk-tone-text: ${m(`${e}-text`,"inherit")}; }`},n=e=>`calc(${e}rem / 14)`,Or=`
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
`,jo=`${Ar}
.oc-sdk { color: ${G}; font-family: ${fr}; }
.oc-sdk :focus-visible, .oc-sdk:focus-visible { outline: none; }
.oc-sdk :where(button, a[href], [role="button"], [role="tab"], [role="option"]):focus-visible, button.oc-sdk:focus-visible { ${Bo} }
.oc-sdk-mono { font-family: ${Mt}; }
.oc-sdk-muted { color: ${x}; }
${De("success")}${De("warning")}${De("error")}${De("info")}
.oc-sdk[data-tone="primary"], .oc-sdk [data-tone="primary"] { --oc-sdk-tone: ${j}; --oc-sdk-tone-text: ${Ut}; }

.oc-sdk-btn { border-radius: ${yt}; transition: background 150ms ease-out, color 150ms ease-out; }
.oc-sdk-btn[data-size="xs"] { border-radius: ${Fo}; }
.oc-sdk-btn[data-variant="default"] { color: ${Ut}; background: ${b(j,10,z)}; border-color: ${b(j,12)}; ${Ko} }
.oc-sdk-btn[data-variant="default"]:hover { background: ${b(j,16,z)}; }
.oc-sdk-btn[data-variant="default"]:active { background: ${b(j,22,z)}; box-shadow: none; }
.oc-sdk-btn[data-variant="secondary"] { background: ${Sr}; color: var(--oc-fg); }
.oc-sdk-btn[data-variant="secondary"]:hover { background-image: linear-gradient(${v}, ${v}); }
.oc-sdk-btn[data-variant="secondary"]:active { background-image: linear-gradient(${Y}, ${Y}); }
.oc-sdk-btn[data-variant="outline"] { background: var(--oc-sdk-raised-bg); color: ${ie}; ${vt} }
.oc-sdk-btn[data-variant="outline"]:hover { background-image: linear-gradient(${v}, ${v}); }
.oc-sdk-btn[data-variant="outline"]:active { background-image: linear-gradient(${Y}, ${Y}); box-shadow: none; }
.oc-sdk-btn[data-variant="ghost"] { background: transparent; }
.oc-sdk-btn[data-variant="ghost"]:hover { background: ${v}; }
.oc-sdk-btn[data-variant="ghost"]:active { background: ${Y}; }
.oc-sdk-btn[data-variant="destructive"] { --oc-sdk-tone: ${m("status-error","red")}; color: ${Ct}; background: ${b("var(--oc-sdk-tone)",7,z)}; border-color: ${b("var(--oc-sdk-tone)",12)}; ${Ko} }
.oc-sdk-btn[data-variant="destructive"]:hover { background: ${b("var(--oc-sdk-tone)",9,z)}; }
.oc-sdk-btn[data-variant="destructive"]:active { background: ${b("var(--oc-sdk-tone)",11,z)}; box-shadow: none; }

.oc-sdk-field-note { color: ${x}; }
.oc-sdk-field[data-invalid="true"] .oc-sdk-field-note { color: ${Ct}; }
.oc-sdk-input { border-radius: ${yt}; background: var(--oc-sdk-field-bg); color: ${ie}; ${Nt("var(--oc-sdk-edge)")} transition: background 150ms ease-out; }
.oc-sdk-input::placeholder { color: ${x}; }
.oc-sdk-input:hover:not(:focus) { background-image: linear-gradient(${v}, ${v}); }
.oc-sdk-input:focus, .oc-sdk-input:focus-visible { ${Nt(b(G,26),"1px")} }
.oc-sdk-field[data-invalid="true"] .oc-sdk-input, .oc-sdk-field[data-invalid="true"] .oc-sdk-input:focus { ${Nt(m("status-error","red"),"1px")} }
.oc-sdk-input[data-mono="true"] { font-family: ${Mt}; }

.oc-sdk-search-icon { color: ${x}; }
.oc-sdk-search[data-active="true"] .oc-sdk-search-icon { color: ${j}; }
.oc-sdk-search-clear { border-radius: ${Fo}; color: ${x}; }
.oc-sdk-search-clear:hover { background: ${v}; color: ${G}; }

.oc-sdk-trigger { border-radius: ${yt}; background: var(--oc-sdk-raised-bg); color: ${ie}; ${vt} transition: background 150ms ease-out; }
.oc-sdk-trigger:hover { background-image: linear-gradient(${v}, ${v}); }
.oc-sdk-trigger[aria-expanded="true"] { background-image: linear-gradient(${Y}, ${Y}); }
.oc-sdk-trigger-value[data-empty="true"] { color: ${x}; }
.oc-sdk-trigger-chevron { color: ${x}; }
/* The app's floating level: the glass edge (a hairline ring and a lit top line, dark outside and light inside in dark themes) over soft shadows. The outer ring is the border, over the page like the app's. */
.oc-sdk-popup { --surface-foreground: ${ie}; border-color: var(--oc-sdk-float-edge); border-radius: 12px; background: ${He}; background-clip: padding-box; color: ${ie}; box-shadow: var(--oc-sdk-float); }
.oc-sdk-option { border-radius: 8px; }
.oc-sdk-option[data-active="true"] { background: ${v}; }
/* A selected option shows a check mark in the text colour, like the app's own pickers. Options without the mark come
   from bundles built before it existed and keep the selection fill as their only sign of the choice. */
.oc-sdk-option[aria-selected="true"]:not([data-mark]) { background: ${bt}; color: ${kt}; }
.oc-sdk-option-check { color: ${G}; }
.oc-sdk-option[data-destructive="true"] { color: ${Ct}; }
.oc-sdk-option[data-destructive="true"][data-active="true"] { background: ${b(m("status-error","red"),10)}; }
.oc-sdk-option-hint { color: ${x}; }
.oc-sdk-popup-empty { color: ${x}; }

/* Checked stays neutral: the mark carries the state, and the primary colour stays with primary actions. */
.oc-sdk-check-box { border-color: ${q}; border-radius: 4px; color: ${G}; transition: border-color 150ms ease-out; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-box { border-color: ${b(G,60,q)}; }
.oc-sdk-check-thumb { border-radius: 9999px; background: ${q}; transition: background 150ms ease-out; }
.oc-sdk-check-thumb::after { border-radius: 9999px; background: ${z}; transition: transform 150ms ease-out; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-thumb { background: ${j}; }
.oc-sdk-check[aria-checked="true"] .oc-sdk-check-thumb::after { transform: translateX(var(--oc-sdk-thumb-travel, 16px)); }
.oc-sdk-check:focus-visible { box-shadow: none; }
.oc-sdk-check:focus-visible .oc-sdk-check-box, .oc-sdk-check:focus-visible .oc-sdk-check-thumb { ${Bo} }
.oc-sdk-check-desc { color: ${x}; }

.oc-sdk-tabs { border-radius: 10px; }
.oc-sdk-tabs[data-track="true"] { background: ${b(G,4)}; box-shadow: inset 0 1px 2px 0 rgb(0 0 0 / 0.16); }
.oc-sdk-tab { border-radius: 8px; color: ${x}; transition: color 150ms ease-out, background 150ms ease-out; }
.oc-sdk-tab:hover { color: ${G}; }
.oc-sdk-tab[aria-selected="true"] { color: ${kt}; background: ${bt}; border-color: ${q}; }
.oc-sdk-tabs[data-track="true"] .oc-sdk-tab[aria-selected="true"] { color: ${ie}; background: var(--oc-sdk-raised-bg); ${vt} }
.oc-sdk-tab-count { color: ${x}; }

/* The app's neutral badge: a step of the text colour, the same in every theme. */
.oc-sdk-badge { border-radius: 9999px; background: ${b(G,6)}; color: ${x}; }
.oc-sdk-badge[data-tone] { color: var(--oc-sdk-tone-text, var(--oc-sdk-tone)); background: ${b("var(--oc-sdk-tone)",15)}; }

.oc-sdk-row { border-radius: 6px; transition: background 120ms ease-out; }
.oc-sdk-row:hover, .oc-sdk-row[data-active="true"] { background: ${v}; }
.oc-sdk-row[aria-selected="true"] { background: ${bt}; color: ${kt}; }
.oc-sdk-row-lead { font-family: ${Mt}; color: ${x}; }
.oc-sdk-row-sub { color: ${x}; }
.oc-sdk-row-meta { color: ${x}; }
.oc-sdk-row[aria-selected="true"] .oc-sdk-row-lead, .oc-sdk-row[aria-selected="true"] .oc-sdk-row-sub, .oc-sdk-row[aria-selected="true"] .oc-sdk-row-meta { color: inherit; opacity: .75; }
.oc-sdk-list-empty { color: ${x}; }

.oc-sdk-empty-body { color: ${x}; }

.oc-sdk-spinner { color: ${x}; }
.oc-sdk-spinner-ring { border-color: ${q}; border-top-color: ${j}; border-radius: 9999px; }

/* Set apart by its tint alone, like the app's banners. */
.oc-sdk-banner { border-color: transparent; border-radius: 8px; background: ${b("var(--oc-sdk-tone)",10)}; }
.oc-sdk-banner-title { color: var(--oc-sdk-tone-text, var(--oc-sdk-tone)); }
.oc-sdk-banner-body { color: ${x}; }

.oc-sdk-separator { color: ${x}; }
.oc-sdk-separator::before, .oc-sdk-separator::after { background: ${b(q,40)}; }

.oc-sdk-progress-label { color: ${x}; }
/* The app's progress: a groove a step of the text colour, green once done. Older bundles mark done only through aria-valuenow. */
.oc-sdk-progress-track { border-radius: 9999px; background: ${b(G,6)}; }
.oc-sdk-progress-fill { border-radius: 9999px; background: var(--oc-sdk-tone, ${j}); }
.oc-sdk-progress-track[aria-valuenow="100"] > .oc-sdk-progress-fill:not([data-tone]) { background: ${m("status-success","currentColor")}; }
.oc-sdk-progress[data-done="true"] .oc-sdk-progress-value { color: ${m("success-text","inherit")}; }

.oc-sdk-text a { color: ${Ut}; text-decoration: underline; text-underline-offset: 2px; }
.oc-sdk-text img { border-radius: 8px; border: 1px solid ${b(q,60)}; }
`,y=`
${qe}
${Or}
${jo}`;var V=gt(),$=document.querySelector("#body"),B=null,ce=null,wt=!1,Gt=!1,Dt=null,U=(e,r,s)=>{let l=document.createElement(e);return r&&(l.className=r),s!==void 0&&(l.textContent=s),l},gr=e=>{switch(e){case"success":case"warning":case"error":case"info":case"accent":return e;default:return""}};async function Ht(e){let r=await V.serviceRequest({method:"GET",path:e,body:""}),s=JSON.parse(r.body||"{}");if(r.status<200||r.status>=300||s.ok===!1)throw new Error(s.error?.message??`Tug service returned HTTP ${r.status}`);return s.result??s}async function xr(e){let s=(await V.listProjects()).projects??[];for(let l of s){if(l.directory===e)return l;try{if(((await V.listWorktrees(l.id)).worktrees??[]).some(I=>I.directory===e))return l}catch{}}return null}async function br(e){let r=await xr(e);if(r===null)return{sessions:[],ids:[]};let l=(await V.listSessions(r.id)).sessions??[],i=new Map(l.map(O=>[O.id,O])),S=[],I=B===null?[]:[B];for(;I.length>0&&S.length<64;){let O=I.shift();if(!(S.includes(O)||!i.has(O))){S.push(O);for(let M of l)M.parentId===O&&!S.includes(M.id)&&I.push(M.id)}}return{sessions:l,ids:S}}function zo(e){if(e!==null)for(let r of e.rows.slice(0,8)){if(r.kind==="note"){$.append(U("div",`note ${r.tone??""}`,r.text??""));continue}let s=U("div","row"),l=U("span",`dot ${gr(r.dot)}`);s.append(l,U("span","label",r.label??"")),r.value&&s.append(U("span","value",r.value)),$.append(s)}}function kr(e,r){let s=U("div","head","Jobs");if($.append(s),e.length===0){$.append(U("div","note","No Tug jobs in this session."));return}let l=[...e.filter(i=>i.live),...e.filter(i=>!i.live)].slice(0,6);for(let i of l){let S=U("div","job"),I=U("span",`dot ${i.live?"info":i.state==="succeeded"?"success":"error"}`);I.style.marginTop="4px";let O=U("span","command",i.command);O.title=i.command;let M=U("span","state",i.state),F=U("div","meta",`${i.host}${i.replicaId===void 0?"":` \xB7 replica ${i.replicaId}`}`);if(S.append(I,O,M,F),r!==null&&i.sessionID!==r){let K=U("button","","Open");K.title="Open the session that owns this job",K.addEventListener("click",()=>{V.openSession(i.sessionID).catch(()=>{})}),M.replaceWith(K)}$.append(S)}}function Ur(e){let r=Object.keys(e.hosts?.hosts??{}).length,s=r===0?"No Tug host yet. Add one in Tug settings; after that the agent can run everything.":"Tug is not initialized for this project. The agent creates it with tug_init; you can also save the form in Tug settings.";$.append(U("div",`note ${r===0?"warning":""}`,s));let l=U("div","actions"),i=U("button","","Open Tug settings");i.addEventListener("click",()=>{V.openSurface("plugin:tug").catch(()=>{})}),l.append(i),$.append(l)}async function de(){if(wt){Gt=!0;return}wt=!0;try{if($.replaceChildren(),ce===null){$.append(U("div","note","Open a project to inspect its Tug hosts."));return}B===null&&$.append(U("div","note","Open a chat to inspect its Tug jobs."));let[e,r,s]=await Promise.all([Ht(`/config?directory=${encodeURIComponent(ce)}`).catch(()=>null),Ht(`/status-view?directory=${encodeURIComponent(ce)}`).catch(()=>null),B===null?Promise.resolve({sessions:[],ids:[]}):br(ce).catch(()=>({sessions:[],ids:[]}))]);if(e?.configMissing){Ur(e),zo(r);return}zo(r);let l=B===null?[]:[B,...s.ids.filter(S=>S!==B)],i=l.length===0?[]:await Ht(`/session-jobs?session=${encodeURIComponent(l.join(","))}`).then(S=>S.jobs??[]).catch(()=>[]);kr(i,B)}finally{wt=!1,Gt&&(Gt=!1,de()),Jo()}}function Jo(){let e=Math.max(70,Math.min(480,$.scrollHeight+12));V.setHeight(e).catch(()=>{})}function Cr(){Dt!==null&&window.clearInterval(Dt),Dt=window.setInterval(()=>{de()},1e4)}V.onReady(e=>{xt(e,document.documentElement),ce=e.directory,B=e.session?.id??null,Cr(),de()});V.onDirectory(e=>{ce=e,de()});V.onSession(e=>{B=e?.id??null,de()});V.onSessionLifecycle(()=>{de()});window.addEventListener("resize",Jo);})();
