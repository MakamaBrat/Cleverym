(() => {
  // Only Cleverym progress fields belong in the profile. Never upload unrelated storage.
  const progressKey=/^(?:stars|total|wins|seconds|language|daily\.(?:brain|english|zh|ja)|praiseOff|assistant|englishMode|scale|musicOff|readOff|mute|still|(?:cheers|conversation)\.\d|(?:runs|hits|best|level)\d{1,2}|vocab\.\d{1,2}|(?:grades|n|visit\.|topics\.|wordsDone\.|wordRoute\.|route\.|englishRoute\.|zhRoute\.|jaRoute\.|quest\.|study\.)?\d{4}-\d\d-\d\d(?:\.(?:\d{1,2}|size))?)$/;
  function merge(base,local,remote,conflict=false){
    const result={...remote};
    for(const [key,value] of Object.entries(local)){
      const before=base[key],other=remote[key];
      // A rejected revision proves that the other writer committed independently.
      if(conflict&&other!==undefined&&value!==before){
        if(/^(total|wins|stars|seconds|hits|runs|n\d|cheers\.)/.test(key)){
          result[key]=String(+other+Math.max(0,+value-Number(before||0)));continue;
        }
        if(key.startsWith('grades')&&value.startsWith(before||'')&&other.startsWith(before||'')){
          result[key]=other+value.slice((before||'').length);continue;
        }
      }
      if(value===other||(value===before&&other!==undefined))continue;
      if(other===undefined||other===before){result[key]=value;continue}
      if(/^(study\.|topics\.|\d{4}-)/.test(key)){
        result[key]=String(Number(value)|Number(other));
      }else if(key.startsWith('grades')){
        const common=before||'';
        if(value.startsWith(other))result[key]=value;
        else if(!other.startsWith(value))result[key]=other+value.slice(value.startsWith(common)?common.length:0);
      }else if(key.startsWith('vocab.')){
        result[key]=Array.from(value,(v,i)=>v==='0'||v===before?.[i]?other[i]:v).join('');
      }else if(/^(total|wins|stars|seconds|hits|runs|n\d|cheers\.)/.test(key)){
        result[key]=String(before===undefined?Math.max(+value,+other):+other+Math.max(0,+value-Number(before)));
      }else if(key.startsWith('best')||key.startsWith('quest.'))result[key]=String(Math.max(+value,+other));
      else if(before!==undefined)result[key]=value;
    }
    return result;
  }
  if(typeof module!=='undefined'&&module.exports){module.exports={merge};return}
  let status='local',auth,cache,base={},remote,revision,timer,running=false,backoff=5000;
  const read=k=>{
    const saved=JSON.parse(localStorage.getItem(k)||'{}');
    return Object.fromEntries(Object.entries(saved||{}).filter(([key])=>progressKey.test(key)).map(([key,v])=>[key,String(v)]));
  };
  const write=(k,data)=>localStorage.setItem(k,JSON.stringify(data));
  const same=(x,y)=>Object.keys(x).length===Object.keys(y).length&&Object.keys(x).every(k=>x[k]===y[k]);
  const api=async(payload={},boot=false)=>{
    const body=JSON.stringify({auth,...payload});
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),boot?4500:15000);
    try{
      const r=await fetch('/api/profile',{method:'POST',headers:{'Content-Type':'application/json'},
        credentials:'omit',cache:'no-store',redirect:'error',signal:controller.signal,
        keepalive:body.length<60000,body});
      if(!r.ok)throw Object.assign(new Error('sync'),{status:r.status});
      const data=await r.json();
      if(payload.activity===true && data.ok===true)return data;
      if(!Number.isSafeInteger(data.revision))throw Error('missing revision');
      return data;
    }finally{clearTimeout(timeout)}
  };
  let player={name:'Гость',photo:''},showPlayer;
  window.watchPlayer=fn=>{showPlayer=fn;fn(player.name,player.photo)};
  async function sendLaunch(){
    const data=await api({activity:true});
    if(data.photo){
      player.photo=data.photo;
      showPlayer?.(player.name,player.photo);
    }
  }
  async function reportLaunch(){
    try{await sendLaunch()}
    catch(e){
      if(e.status && e.status<500)return;
      const retry=()=>sendLaunch().catch(()=>{});
      if(navigator.onLine)setTimeout(retry,5000);
      else window.addEventListener('online',retry,{once:true});
    }
  }
  function schedule(delay=800){
    if(!auth||running)return;
    clearTimeout(timer);
    timer=setTimeout(flush,delay);
  }
  function saveLocal(){
    try{write(cache,profile)}catch{warn()}
  }
  function remember(local){
    base=local;
    write(cache+'.synced',base);
  }
  function syncError(e){
    if(e.status===503)return 'unconfigured';
    if(e.status===401&&auth?.telegram)return 'launch';
    return 'offline';
  }
  let conflict=false;
  async function flush(){
    if(!auth||running)return;
    running=true;
    const local={...profile};
    try{
      if(!remote)({profile:remote,revision}=await api());
      const merged=merge(base,local,remote,conflict);
      conflict=false;
      if(!same(merged,remote)){
        const saved=await api({profile:merged,revision});
        revision=saved.revision;
        remote=merged;
      }
      remember(local);
      backoff=5000;
      status=same(local,remote)?'saved':'reload';
      running=false;
      if(!same(local,profile))schedule();
    }catch(e){
      running=false;
      if(e.status===409)conflict=true;
      remote=null;
      status=syncError(e);
      if([400,401,403,404,413,503].includes(e.status))return;
      schedule(e.status===409?400:backoff);
      backoff=Math.min(120000,backoff*2);
    }
  }
  window.cloudStatus=()=>status;
  window.cacheProgress=()=>{saveLocal();if(!same(profile,base))schedule()};
  window.connectProfile=async()=>{
    if(portable)return;
    cache='cleverym';
    try{
      const launch=new URLSearchParams(location.hash.slice(1)).get('tgWebAppData');
      const telegram=launch||window.Telegram?.WebApp?.initData||sessionStorage.getItem('cleverym.launch');
      if(telegram){
          const user=JSON.parse(new URLSearchParams(telegram).get('user'));
          const uid=user?.id;
        if(!Number.isSafeInteger(uid)||uid<=0)throw Error('invalid launch');
        cache='cleverym.tg.'+uid;
        auth={telegram};
          player.name=/^[a-z0-9_]{1,32}$/i.test(user.username||'')?'@'+user.username:
            String(user.first_name||'Игрок').trim().slice(0,48)||'Игрок';
          if(/^https:\/\/(?:t\.me|[a-z0-9.-]+\.telegram\.org)\//i.test(user.photo_url))
            player.photo=user.photo_url;
          void reportLaunch();
        sessionStorage.setItem('cleverym.launch',telegram);
      }else{
        let device=localStorage.getItem('cleverym.device');
        if(!device){
          device=Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('');
          localStorage.setItem('cleverym.device',device);
        }
        auth={device};
      }
      profile=read(cache);
      if(!telegram){
        if(localStorage.getItem('cleverym.legacyOwner')) {
          cache='cleverym.web';
          profile=read(cache);
        }
        for(let i=0;i<localStorage.length;i++){
          const k=localStorage.key(i);
          if(progressKey.test(k))profile[k]??=localStorage.getItem(k);
        }
      }
      base=read(cache+'.synced');
      status='offline';
      ({profile:remote,revision}=await api({},true));
      if(telegram){
        // Claim the original unscoped profile only once, after a verified Telegram launch.
        if(!localStorage.getItem('cleverym.legacyOwner')&&!localStorage.getItem('cleverym.device')){
          profile={...read('cleverym'),...profile};
          localStorage.setItem('cleverym.legacyOwner',cache);
        }
      }
      profile=merge(base,profile,remote);
      saveLocal();
      remember(remote);
      status=same(profile,remote)?'saved':'pending';
      if(!same(profile,remote))schedule(100);
    }catch(e){
      if(!auth){
        cache='cleverym.offline';
        try{profile=read(cache)}catch{warn()}
      }
      if(e.status===401)sessionStorage.removeItem('cleverym.launch');
      status=syncError(e);
    }
    window.addEventListener('online',()=>schedule(0));
    window.addEventListener('pagehide',()=>{if(!same(profile,base))flush()});
    document.addEventListener('visibilitychange',()=>{if(document.hidden&&!same(profile,base))flush()});
  };
})();

