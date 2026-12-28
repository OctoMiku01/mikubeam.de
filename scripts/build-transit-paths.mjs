// Match GTA6transit stop groups to Open GTA 6 Map, then trace each directed
// trip offline. No road network, external requests or pathfinding in the Worker.
// Data: https://github.com/fbritoferreira/gta6 (CC BY 4.0).
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {prepareTransit} from "../src/transit-prepare.js";
import feed from "../src/transit-data.json" with {type:"json"};

const revision = "79416f554b6412a4438cdbde24302a6b7cd28945";
async function read(name) {
  if (process.argv[2]) return JSON.parse(readFileSync(join(process.argv[2],name+".json"),"utf8"));
  const r = await fetch("https://raw.githubusercontent.com/fbritoferreira/gta6/"+revision+"/public/data/"+name+".json");
  if (!r.ok) throw Error(name+" "+r.status);
  return r.json();
}
const [markers,roads,rails] = await Promise.all(["locations","roads","rails"].map(read));
const data = prepareTransit(feed);
const round = x=>Math.round(x*100)/100;
const convert = ([x,y])=>[round(x*1.5625-200),round(y*1.5625-200)];
const distance = (a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const point = m=>convert([m.x,m.y]);
const bus = markers.filter(m=>m.type==="Bus stop");
const ref = (id,kind="bus-stop")=>markers.find(m=>m.id===kind+"-"+String(id).padStart(3,"0"));
const norm = s=>s.toLowerCase().replace(/[^a-z0-9]/g,"");
const stations = Object.fromEntries(data.stations.map(s=>[s.id,s]));

const lines = Object.fromEntries(data.lines.map(s=>[s.id,s]));
const pins = {}, positions = {}, paths = {};
// Disambiguate names reused in Hamlet and Vice City using their districts.
for (const s of data.signs) {
  const ms=bus.filter(m=>norm(s.name)===norm(m.name));
  if (!ms.length) continue;
  const near=stations[s.parent].g;
  ms.sort((a,b)=>distance(near,point(a))-distance(near,point(b)));
  if(distance(near,point(ms[0]))<45) pins[s.id]=point(ms[0]);
}
for (const [id,n] of Object.entries({p_cicada_ave_a:270,p_palmetto_ave_a:272,p_palmetto_ave_b:271,p_discovery_st_a:278})) {
  pins[id]=point(ref(n));
}
// Unmarked stops use the opposite sign or a nearby landmark as an estimate.
const estimates={
  p_atlantic_ave_unmarked_opposite_f:96,p_atlantic_ave_unmarked_opposite_i:64,
  p_delphino_cir_unmarked_opposite_c:85,p_del_rio_blvd_unmapped_opposite_h:67,
  p_sw_3rd_st_unmarked_opposite_a:226,p_seabell_ave_unmarked_behind_a:280,
  p_ne_1st_ave_unmarked_bay_below_d:116,p_nw_18th_ave_c:199,p_s_hamlet_shuttle:302
};
// Station and ferry marker IDs in the pinned community dataset.
const transport = {s_dtn:10,s_arts:1,s_pgell:2,s_stad:3,s_ambrosia:6,s_dtown:7,s_shore:8,
  s_aterm:9,s_capri:20,s_waning:21,s_millport:22,s_teqn:27,s_pbay:28,s_vcc:29,
  s_xtown:33,c_dalton:34,s_breakwater:35,s_teq:36,s_court:38,s_avil:39,
  s_draper:40,s_grayson:41,s_civic:44,c_waxman:45};
const nearby = {s_h_hcf:300,s_h_zeke:301,s_h_righto:307,s_h_cicgal:298,
  s_h_pawn:304,s_h_bigshots:305,s_h_grace:306,s_c_chang:289,s_c_scun:295,
  s_c_police:290,s_c_velfort:291,s_c_mezza:292,s_c_topfun:293,s_c_sweetwb:294,
  c_sw3_peacock:265,c_sw5_peacock:246,c_borough:254,c_pixel:[563,636],c_catdt:170,
  c_ne1st:176,c_nvice:131,c_wroy:192,c_vfs:133,c_sr25b:112,c_sw3st:226,
  c_vcia:227,c_nw17:139,c_atlantic:96,c_shorebeach:64,s_bogwood:252,
  s_cicada:270,s_hamlet:271,c_cicada:266,c_wroy18:205,c_nw13:37};
for (const st of data.stations) {
  const id=st.id, v=nearby[id];
  const served=data.trips.flatMap(t=>t.stops.flatMap((s,i)=>s===id && pins[t.signs[i]]?[pins[t.signs[i]]]:[]));
  const options=served.length?served:data.signs.filter(s=>s.parent===id && pins[s.id]).map(s=>pins[s.id]);
  const score=p=>options.reduce((sum,q)=>sum+distance(p,q),0);
  positions[id]=transport[id]?point(ref(transport[id],"public-transport")):
    Array.isArray(v)?v:v?point(ref(v)):options.sort((a,b)=>score(a)-score(b))[0] || st.g;
  if (!options.length && !transport[id] && !v) console.log("Landmark fallback",id);
}

// The traced centerlines have small breaks and are not a routable graph.
// Sample them at short intervals, joining intersections and nearby ends.
const nodes=[], cells=new Map();
const key=(x,y)=>Math.floor(x)*2048+Math.floor(y);
function nearbyNodes([x,y],r,visit) {
  for(let i=Math.floor(x-r);i<=x+r;i++) for(let j=Math.floor(y-r);j<=y+r;j++)
    for(const n of cells.get(key(i,j))||[]) {
      const d=Math.hypot(n.p[0]-x,n.p[1]-y);
      if(d<=r) visit(n,d);
    }
}
function connect(a,b,weight) {
  const cost=distance(a.p,b.p)*weight;
  a.edges.push([b,cost]); b.edges.push([a,cost]);
}
for(const [id,f] of roads.features.entries()) {
  const weight={highway:1,main:1.04,street:1.16,minor:1.9}[f.properties.kind]||1.2;
  const pts=f.geometry.coordinates.map(convert);
  let prev;
  for(let i=0;i<pts.length;i++) {
    const a=pts[i-1]||pts[i], b=pts[i], count=Math.max(1,Math.ceil(distance(a,b)/.44));
    for(let j=1;j<=count;j++) {
      const p=a.map((v,k)=>round(v+(b[k]-v)*j/count));
      const n={p,id,end:i===0||(i===pts.length-1&&j===count),edges:[],i:nodes.length};
      if(prev) connect(prev,n,weight);
      nodes.push(n);
      const k=key(...p);
      if(!cells.has(k)) cells.set(k,[]);
      cells.get(k).push(n);
      prev=n;
    }
  }
}
for(const n of nodes) {
  const end=n.end;
  nearbyNodes(n.p,end?1.55:.4,(other,d)=>{
    if(n.id!==other.id && (end || n.i<other.i)) connect(n,other,d>.4?2:1.2);
  });
}
let largest=new Set(), visited=new Set();
for(const n of nodes) {
  if(visited.has(n)) continue;
  const comp=new Set([n]);
  for(const a of comp) {
    visited.add(a);
    for(const [b] of a.edges)comp.add(b);
  }
  if(comp.size>largest.size)largest=comp;
}
console.log("Connected road samples",largest.size,"/",nodes.length);
function closest(p) {
  let best, min=Infinity;
  for(const r of [2,6,16,50]) {
    nearbyNodes(p,r,(n,d)=>{if(d<min&&largest.has(n)){best=n;min=d;}});
    if(best)break;
  }
  if(!best)throw Error("No road near "+p);
  if(min>3)console.log("Gap",p,best.p,round(min));
  return best;
}
const costs=new Float64Array(nodes.length), previous=new Int32Array(nodes.length);
function route(a,b) {
  const start=closest(a), end=closest(b);
  costs.fill(Infinity); costs[start.i]=0;
  const queue=[];
  function push(v) {
    let i=queue.length;
    while(i&&queue[(i-1)>>1][0]>v[0]) {queue[i]=queue[(i-1)>>1];i=(i-1)>>1;}
    queue[i]=v;
  }
  push([0,start,0]);
  while(queue.length) {
    const [,cur,cost]=queue[0],last=queue.pop();
    if(queue.length){
      let i=0;
      while(i*2+1<queue.length) {
        let c=i*2+1;
        if(c+1<queue.length&&queue[c+1][0]<queue[c][0])c++;
        if(queue[c][0]>=last[0])break;
        queue[i]=queue[c];i=c;
      }
      queue[i]=last;
    }
    if(cur===end)break;
    if(cost>costs[cur.i])continue;
    for(const [next,w] of cur.edges) {
      const alt=cost+w;
      if(alt>=costs[next.i])continue;
      costs[next.i]=alt;
      previous[next.i]=cur.i;
      push([alt+distance(next.p,end.p),next,alt]);
    }
  }
  const points=[b];
  for(let n=end;n!==start;n=nodes[previous[n.i]])points.push(n.p);
  return [...points,start.p,a].reverse();
}
function simplify(pts,tolerance=.13) {
  const a=pts[0],b=pts.at(-1),dx=b[0]-a[0],dy=b[1]-a[1];
  let at=0,max=tolerance;
  for(let i=1;i<pts.length-1;i++){
    const [x,y]=pts[i],t=Math.min(1,Math.max(0,((x-a[0])*dx+(y-a[1])*dy)/(dx*dx+dy*dy||1)));
    const dist=Math.hypot(x-a[0]-dx*t,y-a[1]-dy*t);
    if(dist>max){at=i;max=dist;}
  }
  return at?[...simplify(pts.slice(0,at+1),tolerance).slice(0,-1),...simplify(pts.slice(at),tolerance)]:[a,b];
}

// Short interruption on the causeway south of Hamlet.
connect(closest([478.79,790.86]),closest([480.34,795.13]),1);
const track=rails.features.map(f=>f.geometry.coordinates.map(convert));
// Exclude switch branches and short returns that double back on the trace.
track[1]=track[1].slice(11,60);
track[157]=track[157].slice(12);
track[165]=track[165].slice(0,34);
track[190]=track[190].slice(0,44);
track[205]=track[205].slice(0,22);
// Indices into the pinned rails feature collection. Negative = reverse.
// Coordinates bridge missing parts of the trace. Both directions share it.
const sections={
  "s_pgell|s_capri":[112,123,129,130,132,143,147,183],
  "s_draper|s_pgell":[[236,367],77,99],
  "s_draper|s_grayson":[54,-61,-279,-43,-38,-33,-276,-302,-275,-26,-25,-23],
  "s_capri|s_breakwater":[299,186,287,223,232,247,250,259,263,267],
  "s_breakwater|s_vcc":[269,290,-271,-289,-260,-233,-218,-208,-203],
  "s_grayson|s_ambrosia":[20,32,37,277,41,48,57,68,69,-75,-58,[415,345],52,67,86,89,92,[473,417]],
  "s_ambrosia|s_vcc":[[475,421],109,121,125,137,139,141,144,146,153,165,190,196],
  "s_grayson|s_millport":[-18,-16,-13,-8,272,12,7,-1,2,4,[500,235],[535,241],273,274,19,24,29],
  "s_millport|s_waning":[[577,308],46,66,90],
  "s_waning|s_vcc":[108,128,133,134,135,[536,513],[525,532],[513,550],153,165,190,196],
  "s_avil|s_vcc":[-191,192,197,199,201],
  "s_vcc|s_aterm":[[525,617],211],
  "s_vcc|s_stad":[-196,-190,-165,-153,-149],
  "s_stad|s_civic":[148,151,[560,546],156,164,285,189],
  "s_civic|s_vcc":[[536,595],[520,598]],
  "s_xtown|s_arts":[157,-163],
  "s_arts|s_court":[168,298,284],
  "s_court|s_civic":[[575,592],193],
  "s_civic|s_dtown":[[561,592],[575,592]],
  "s_dtown|s_teqn":[198,[560,611],205],
  "s_teqn|s_teq":[222,234],
  "s_teq|s_pbay":[248],
  "s_civic|s_dtn":[],
  "s_dtn|s_shore":[[560,592],[575,592],200],
  "s_dtn|s_arts":[[560,592],[575,592],-284,-298,-168],
  "c_waxman|c_dalton":[[640,607],[662,610],[675,628]]
};
function via(a,b) {
  const direct=sections[a+"|"+b], ids=direct||sections[b+"|"+a];
  const pts=ids.flatMap(k=>Array.isArray(k)?[k]:k<0?track[-k].slice().reverse():track[k]);
  return direct?pts:pts.reverse();
}
function stopPoint(t,i) {
  const s=t.stops[i], sign=t.signs[i];
  if(s==="s_vcc" && ["MA","CEN"].includes(t.line))return point(ref(t.line==="MA"?4:30,"public-transport"));
  return pins[sign] || (estimates[sign]?point(ref(estimates[sign])):positions[s]);
}
for(const t of data.trips) {
  const road=!["rail","ferry"].includes(lines[t.line].mode);
  paths[t.id]=t.stops.slice(1).map((id,i)=>{
    const a=stopPoint(t,i),b=stopPoint(t,i+1);
    return road?simplify(route(a,b)):[a,...via(t.stops[i],id),b];
  });
}

console.log("Matched bus signs",new Set(Object.keys(pins).map(s=>s.split("@")[0])).size);
writeFileSync(new URL("../src/transit-paths.json",import.meta.url),JSON.stringify({positions,paths,pins})+"\n");
