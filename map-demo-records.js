(function(root){
 'use strict';
 const attempts=new Map(); // short-lived in-memory pacing, no IndexedDB changes
 function watch({ids,subscribe,subscribeAll,request,requestBatch,parse,point,loadImage,onChange,onStatus,onError,signal}){
  ids=[...ids];const states=new Map(ids.map(id=>[id,{version:0,loading:true}])),queue=new Map(),pending=new Map(),renewals=new Map(),stops=[],waiting=new Set();let stopped=false,running=false,active,activeId,newLookups=0,blocked=false,lastError='',usage=null,renewalTries=0,renewalBlocked=false;const freshIds=new Set(),cacheIds=new Set();
  function status(){
   const c={total:ids.length,usable:0,unusable:0,located:0,pending:0,error:0,loading:0,removed:0,rejected:0,cacheValid:0,cacheNearExpiry:0,cacheExpired:0,renewalPending:0};const distinct=new Set();let remaining=0;
   for(const s of states.values()){
    if(s.loading){c.loading++;continue;}if(s.removed){c.removed++;continue;}if(!s.usable){c.unusable++;continue;}c.usable++;
    if(s.ready){c.cacheValid++;if(s.renewAt&&s.renewAt<=Date.now())c.cacheNearExpiry++;}if(s.expired&&!s.ready)c.cacheExpired++;if(s.renewPending)c.renewalPending++;if(s.rejected)c.rejected++;if(s.ready)c.located++;else if(s.error)c.error++;else c.pending++;
    if(!s.ready){distinct.add(s.key);remaining++;}
   }
   c.review=[...states.entries()].filter(([,s])=>!s.loading&&!s.removed&&s.usable&&!s.ready&&(s.error||s.rejected)).map(([id,s])=>({id,name:s.name,address:s.address}));
   c.cacheRecovered=cacheIds.size;c.foundNow=freshIds.size;c.usage=usage;
   c.remainingAddresses=distinct.size;c.repeatedAddresses=remaining-distinct.size;
   onStatus?.('Total '+c.total+' · Com endereço utilizável '+c.usable+' · Sem endereço utilizável '+c.unusable+' · Localizados '+c.located+' · Aguardando localização '+c.pending+' · Com erro '+c.error+
    ' · Recuperados do cache nesta abertura '+cacheIds.size+' · Encontrados agora '+freshIds.size+' · Endereços rejeitados '+c.rejected+
    (usage?' · Geocodificações do mapa hoje (UTC): usuário '+usage.userUsed+'/'+usage.userLimit+', global '+usage.globalUsed+'/'+usage.globalLimit+' · Restantes '+usage.remaining:' · Cota diária: aguardando consulta ao servidor.')+
    (c.loading?' · Aguardando dados '+c.loading:'')+(c.removed?' · Excluídos '+c.removed:'')+' · Endereços distintos restantes '+distinct.size+' (estimativa, não confirmação geográfica).'+
    (waiting.size||queue.size?' Verificando cache, sem Google.':blocked?' Novas consultas limitadas; cache preservado.':newLookups>=50?' Até 50 novas tentativas por abertura.':'')+(lastError?' '+lastError:''),c);
  }
  function remove(id,loading=false){const previous=states.get(id);clearTimeout(previous?.expiryTimer);clearTimeout(previous?.renewTimer);renewals.delete(id);states.set(id,{version:(previous?.version||0)+1,loading,removed:!loading});queue.delete(id);pending.delete(id);if(activeId===id)active?.abort();onChange(null,id);}
  const canRenew=()=>typeof document==='undefined'||document.visibilityState==='visible';
  function armRenewal(id,job,at){const state=states.get(id);clearTimeout(state.renewTimer);const enqueue=()=>{if(stopped||states.get(id)?.version!==job.version)return;state.renewPending=true;renewals.set(id,job);status();void pump();};if(at<=Date.now())enqueue();else state.renewTimer=setTimeout(enqueue,Math.min(2147483647,at-Date.now()));}
  function armExpiry(id,job,at){const state=states.get(id);clearTimeout(state.expiryTimer);state.expiryTimer=setTimeout(()=>{if(stopped||states.get(id)?.version!==job.version)return;if(Date.now()<at){armExpiry(id,job,at);return;}const {signature,name,address}=state;remove(id);const next=states.get(id);Object.assign(next,{signature,name,address,usable:true,removed:false,key:job.key,expired:true});queue.set(id,{item:job.item,key:job.key,version:next.version});status();void pump();},Math.max(1,Math.min(2147483647,at-Date.now())));}
  async function pump(){
   if(stopped||running)return;running=true;
   try{while(!stopped){
    const cachePhase=queue.size>0,renewPhase=!cachePhase&&!waiting.size&&renewals.size>0&&!renewalBlocked&&renewalTries<(usage?.renewalLimit??5)&&!blocked&&newLookups<50&&canRenew();
    if(!cachePhase&&!renewPhase&&(waiting.size||!pending.size||blocked||newLookups>=50))break;
    if(cachePhase&&requestBatch&&!Object.hasOwn(queue.values().next().value,'cacheData')){
     const jobs=[...queue.entries()].filter(([,job])=>!Object.hasOwn(job,'cacheData')).slice(0,30);
     activeId=null;active=new AbortController();
     try{
      const response=await requestBatch(jobs.map(([id])=>id),active.signal);if(stopped)break;if(response.usage)usage=response.usage;
      if(!Array.isArray(response.results))throw Error('Resposta do lote inválida.');
      const returned=new Map(response.results.map(result=>[result.id,result]));
      for(const [id,job] of jobs)if(states.get(id)?.version===job.version&&queue.get(id)===job){
       const data=returned.get(id);job.cacheData=data||{error:'Cadastro ausente na resposta do lote.'};
      }
     }catch(e){if(stopped)break;for(const [id,job] of jobs)if(states.get(id)?.version===job.version&&queue.get(id)===job)job.cacheData={error:e.message,status:e.status};}
     continue;
    }
    if(renewPhase){const sorted=[...renewals.entries()].sort((a,b)=>(states.get(a[0])?.expiresAt||0)-(states.get(b[0])?.expiresAt||0));renewals.clear();for(const [id,job]of sorted)renewals.set(id,job);}
    const tasks=cachePhase?queue:renewPhase?renewals:pending,[id,job]=tasks.entries().next().value;tasks.delete(id);activeId=id;active=new AbortController();
    const current=()=>!stopped&&states.get(id)?.version===job.version&&!active.signal.aborted;
    try{
     if(renewPhase){newLookups++;renewalTries++;}
     let data=renewPhase?await request({id,renew:true},active.signal):cachePhase&&Object.hasOwn(job,'cacheData')?job.cacheData:await request({id,cacheOnly:true},active.signal);if(!current())continue;
     delete job.cacheData;if(data.usage)usage=data.usage;
     if(data.renewalPending){if(data.usage?.remaining===0)blocked=true;if(data.renewalLimitReached)renewalBlocked=true;const state=states.get(id);state.renewPending=true;if(data.record?.expiresAt>Date.now()){armRenewal(id,job,data.record.renewalRetryAt||Date.now()+86400000);continue;}}
     if(data.expired)states.get(id).expired=true;
     if(job.cleanup)continue;
     if(data.error)throw Object.assign(Error(data.error),{status:data.status});
     if(data.removed){remove(id);continue;}
     if(data.unusable){states.get(id).usable=false;continue;}
     if(data.rejected){states.get(id).error=true;states.get(id).rejected=true;lastError='Endereço rejeitado anteriormente; nova tentativa após '+new Date(data.retryAt).toLocaleString('pt-BR')+'. Corrigir o endereço permite nova avaliação.';continue;}
     const attemptKey=job.key;
     if(data.needsLookup&&cachePhase){pending.set(id,job);continue;}
     if(data.needsLookup&&!blocked&&newLookups<50&&!(attempts.get(attemptKey)>Date.now())){
      newLookups++;attempts.set(attemptKey,Date.now()+600000);
      for(const [key,until] of attempts)if(until<=Date.now())attempts.delete(key);
      if(attempts.size>600)attempts.delete(attempts.keys().next().value);
      data=await request({id},active.signal);if(!current())continue;
     }
     if(data.usage)usage=data.usage;
     if(data.rejected){states.get(id).error=true;states.get(id).rejected=true;status();continue;}
     const result=data.record;if(!result){status();continue;}
     const coordinates=point(job.item),inputKey=JSON.stringify([id,parse(job.item.address).query,coordinates?{lat:coordinates.latitude,lng:coordinates.longitude}:null]);
     if(result.id!==id||result.inputKey!==inputKey)throw Error('Endereço alterado durante a consulta; posição descartada.');
     if(!point({latitude:result.point?.lat,longitude:result.point?.lng}))throw Error('Posição inválida descartada.');
     if(result.expiresAt!==undefined&&(!Number.isFinite(result.expiresAt)||result.expiresAt<=Date.now()))throw Error('Posição expirada descartada.');
     Object.assign(states.get(id),{ready:true,expired:false,renewPending:false,renewAt:result.renewAt,expiresAt:result.expiresAt});
     if(data.lookupAttempted&&!data.renewed)freshIds.add(id);else if(!data.lookupAttempted)cacheIds.add(id);
     if(result.expiresAt)armExpiry(id,job,result.expiresAt);
     if(result.renewAt)armRenewal(id,job,Math.max(result.renewAt,result.renewalRetryAt||0));
     onChange({id,name:job.item.name||'',vulgo:job.item.vulgo||'',latitude:result.point.lat,longitude:result.point.lng,
       note:result.note,precision:result.approximate?'aproximada':'localizada',testRecord:true,loadImage:()=>loadImage(job.item)},id);
     if(!cachePhase)for(const [other,task] of pending)if(task.key===job.key){pending.delete(other);queue.set(other,task);}
    }catch(e){if(current()&&e.name!=='AbortError'){if(e.usage)usage=e.usage;if(e.status===429)blocked=true;if(e.rejected)states.get(id).rejected=true;if(e.lookupAttempted)states.get(id).error=true;lastError=e.message;onError(e);}}
    finally{activeId=null;status();}
   }}finally{running=false;}
  }
  function snapshotFor(chunk,i,snapshot){
    if(stopped)return;
    if(snapshot.metadata.fromCache||snapshot.metadata.hasPendingWrites){waiting.add(i);for(const id of chunk)remove(id,true);status();return;}
    waiting.delete(i);const present=new Set();
    for(const doc of snapshot.docs){const item={...doc.data(),id:doc.id};if(!chunk.includes(item.id))continue;present.add(item.id);
     const signature=JSON.stringify([item.name,item.type,item.address,item.latitude,item.longitude,item.vulgo,item.photoVersion,item.hasPhoto]);
     if(states.get(item.id)?.signature===signature)continue;
     remove(item.id);const state=states.get(item.id);Object.assign(state,{signature,removed:false,name:item.name,address:item.address});
     if((item.type&&item.type!=='person')||item._pending||!parse(item.address)){queue.set(item.id,{item,cleanup:true,version:state.version});continue;}
     state.usable=true;state.key=JSON.stringify([parse(item.address).cacheKey||parse(item.address).query,point(item)||null]);queue.set(item.id,{item,key:state.key,version:state.version});
    }
    for(const id of chunk)if(!present.has(id)){remove(id);queue.set(id,{cleanup:true,version:states.get(id).version});}
    status();void Promise.resolve().then(pump);
  }
  function subscriptionError(chunk,i,e){if(stopped)return;waiting.delete(i);for(const id of chunk)remove(id,true);lastError=e.message;onError(e);status();void pump();}
  if(subscribeAll){waiting.add('all');stops.push(subscribeAll(snapshot=>{
    if(snapshot.docs.length>300){subscriptionError(ids,'all',Error('Mais de 300 cadastros; revisão do conjunto necessária.'));return;}
    for(const doc of snapshot.docs){const item=doc.data();if((!item.type||item.type==='person')&&!states.has(doc.id)){ids.push(doc.id);states.set(doc.id,{version:0,loading:true});}}
    snapshotFor(ids,'all',snapshot);
  },e=>subscriptionError(ids,'all',e)));}else{
   for(let i=0;i<ids.length;i+=10)waiting.add(i);
   for(let i=0;i<ids.length;i+=10){const chunk=ids.slice(i,i+10);stops.push(subscribe(chunk,snapshot=>snapshotFor(chunk,i,snapshot),e=>subscriptionError(chunk,i,e)));}
  }
  status();
  const stop=()=>{if(stopped)return;stopped=true;active?.abort();queue.clear();pending.clear();renewals.clear();for(const fn of stops)fn();for(const s of states.values()){clearTimeout(s.expiryTimer);clearTimeout(s.renewTimer);}states.clear();signal?.removeEventListener('abort',stop);if(typeof document!=='undefined')document.removeEventListener('visibilitychange',visible);};
  const visible=()=>{if(canRenew())void pump();};if(typeof document!=='undefined')document.addEventListener('visibilitychange',visible);
  signal?.addEventListener('abort',stop,{once:true});if(signal?.aborted)stop();return stop;
 }
 root.ZebrolMapDemoRecords={watch};
 if(typeof module==='object'&&module.exports)module.exports={watch};
})(typeof window!=='undefined'?window:globalThis);
