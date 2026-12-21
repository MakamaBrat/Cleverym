// Vercel Node function. No database credentials or user-selected paths go to the browser.
const {createHash,createHmac,timingSafeEqual}=require('node:crypto');
const bucket='cleverym-saves';
const maxBytes=1024*1024;
const digest=s=>createHash('sha256').update(s).digest('hex');
function reject(status){throw Object.assign(new Error('profile'),{status});}
function owner(auth){
  if(typeof auth?.telegram==='string'){
    const token=process.env.CLEVERYM_BOT_TOKEN;
    if(!token)reject(503);
    if(auth.telegram.length>12000)reject(401);
    const data=new URLSearchParams(auth.telegram);
    const hash=data.get('hash');
    if(!/^[0-9a-f]{64}$/i.test(hash)||new Set(data.keys()).size!==[...data].length)reject(401);
    data.delete('hash');
    const fields=[...data].map(([k,v])=>k+'='+v).sort().join('\n');
    const secret=createHmac('sha256','WebAppData').update(token).digest();
    const signature=createHmac('sha256',secret).update(fields).digest();
    const age=Date.now()/1000-Number(data.get('auth_date'));
    if(!timingSafeEqual(signature,Buffer.from(hash,'hex'))||!Number.isFinite(age)||age>86400||age< -60)reject(401);
    let user;
    try{user=JSON.parse(data.get('user'));}catch{reject(401)}
    if(!Number.isSafeInteger(user?.id)||user.id<=0)reject(401);
    return {folder:'tg/'+user.id,user};
  }
  if(typeof auth?.device!=='string'||!/^[0-9a-f]{64}$/.test(auth.device))reject(401);
  return {folder:'web/'+digest(auth.device)};
}
function validProfile(profile){
  if(!profile||typeof profile!=='object'||Array.isArray(profile))return false;
  return Object.entries(profile).every(([key,value])=>{
    if(typeof value!=='string'||key.length>80)return false;
    if(/^grades\d{4}-\d\d-\d\d$/.test(key))
      return value.length%8===0 && !value.match(/[^a-zA-Z0-9]/) &&
        (value.match(/.{8}/g)||[]).every(x=>/^(?:[0-9a-bM-Z][0-7]|[c-zA-L][0-3])(01|04|08|12){3}$/.test(x));
    if(/^vocab\.\d{1,2}$/.test(key))return /^[012]{100}$/.test(value);
    return /^(?:stars|total|wins|seconds|language|daily\.(?:brain|english|zh|ja)|praiseOff|assistant|englishMode|scale|musicOff|readOff|mute|still|(?:cheers|conversation)\.\d|(?:runs|hits|best|level)\d{1,2}|(?:n|visit\.|topics\.|wordsDone\.|wordRoute\.|route\.|englishRoute\.|zhRoute\.|jaRoute\.|quest\.|study\.)?\d{4}-\d\d-\d\d(?:\.(?:\d{1,2}|size))?)$/.test(key)&&/^-?\d{1,15}$/.test(value);
  });
}
async function supabase(path,method='GET',body,extra={}){
  const url=process.env.SUPABASE_URL?.replace(/\/$/,'');
  const key=process.env.SUPABASE_SERVICE_KEY;
  if(!key||!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(url))reject(503);
  const headers={apikey:key,'Content-Type':'application/json','Cache-Control':'no-store'};
  if(!key.startsWith('sb_secret_'))headers.Authorization='Bearer '+key;
  return fetch(url+path,{method,headers:{...headers,...extra},redirect:'error',
    body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(6000)});
}
const storage=(path,...args)=>supabase('/storage/v1/object/'+path,...args);

// Match Coopix hub.track and its solo-launch path. No client-supplied event fields.
const launches=new Map();
async function recordLaunch(user){
  const id=user.id;
  if(launches.has(id))return launches.get(id);
  const job=writeLaunch(user);
  launches.set(id,job);
  try{return await job}finally{launches.delete(id)}
}
async function avatar(id){
  const r=await supabase('/rest/v1/profiles?select=photo&tg_id=eq.'+id+'&limit=1');
  if(!r.ok)return '';
  const photo=(await r.json())[0]?.photo;
  return typeof photo==='string' && photo.length<=40000 &&
    /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(photo)?photo:'';
}
async function writeLaunch(user){
  const id=user.id,game='cleverym';
  const name=s=>typeof s==='string'?Array.from(s).slice(0,40).join(''):'';
  const touch=await supabase('/rest/v1/rpc/touch_user','POST',{
    p_id:id,p_first_name:name(user.first_name),p_username:name(user.username),p_bot:'cleverymbot'
  });
  if(!touch.ok)reject(502);
  const player=await touch.json();
  if(player.banned)return;
  const events='/rest/v1/events?user_id=eq.'+id;
  async function last(filter){
    const r=await supabase(events+'&select=ts&order=ts.desc&limit=1&'+filter);
    if(!r.ok)reject(502);
    const rows=await r.json();
    return rows.length?Date.parse(rows[0].ts):0;
  }
  const now=Date.now();
  const [visit,play,recent,photo]=await Promise.all([
    last('type=eq.visit&game_id=is.null'),
    last('type=eq.play&game_id=eq.'+game),
    supabase(events+'&select=ts&limit=1&ts=gte.'+new Date(now-3600000).toISOString(),'HEAD',undefined,{Prefer:'count=exact'}),
    avatar(id).catch(()=>'')
  ]);
  if(!recent.ok)reject(502);
  const count=Number(recent.headers.get('content-range')?.split('/')[1]);
  if(!Number.isFinite(count))reject(502);
  const rows=[];
  function add(type,game_id,weight,key=false){
    rows.push({user_id:id,type,game_id,weight,meta:key?{k:1}:{}});
  }
  if(player.created)add('register',null,0,true);
  if(count<300){
    if(now-visit>=1800000)add('visit',null,2);
    if(now-play>=3000)add('play',game,5,!play);
  }
  if(rows.length && !(await supabase('/rest/v1/events','POST',rows)).ok)reject(502);
  return photo;
}
async function latest(folder){
  const list=await storage('list/'+bucket,'POST',{prefix:folder+'/',sortBy:{column:'name',order:'desc'},limit:10});
  if(!list.ok)reject(502);
  const files=(await list.json()).map(f=>f.name).filter(n=>/^\d{12}\.json$/.test(n));
  return {files,revision:files.length?Number(files[0].slice(0,12)):0};
}
async function handler(req,res){
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Vercel-CDN-Cache-Control','no-store');
  try{
    if(req.method!=='POST')reject(405);
    if(!req.headers['content-type']?.startsWith('application/json'))reject(415);
    if(req.headers['sec-fetch-site']==='cross-site')reject(403);
    const {auth,profile,revision}=req.body||{};
    const {folder,user}=owner(auth);
    if(req.body.activity===true){
      if(!user)reject(403);
      const photo=await recordLaunch(user);
      return res.status(200).json({ok:true,photo});
    }
    if(profile!==undefined && (!Number.isSafeInteger(revision)||!validProfile(profile)))reject(400);
    const {files,revision:current}=await latest(folder);
    if(profile===undefined){
      if(!current)return res.status(200).json({revision:0,profile:{}});
      const download=await storage(bucket+'/'+folder+'/'+files[0]);
      if(!download.ok)reject(502);
      const data=await download.json();
      if(!validProfile(data))reject(502);
      return res.status(200).json({revision:current,profile:data});
    }
    if(current!==revision)reject(409);
    if(Buffer.byteLength(JSON.stringify(profile))>maxBytes)reject(413);
    // Create only. Two concurrent requests cannot overwrite the same revision.
    const next=revision+1;
    const path=folder+'/'+String(next).padStart(12,'0')+'.json';
    const upload=await storage(bucket+'/'+path,'POST',profile);
    if(!upload.ok){
      if(upload.status===409||/duplicate|already exists/i.test(await upload.text()))reject(409);
      reject(502);
    }
    // Retain the preceding snapshot for recovery. Only touch this player's files.
    if(files.length>1)await storage(bucket,'DELETE',{prefixes:files.slice(1).map(n=>folder+'/'+n)}).catch(()=>{});
    res.status(200).json({revision:next});
  }catch(err){res.status(err.status||502).json({error:'sync_unavailable'});}
}
module.exports=handler;

