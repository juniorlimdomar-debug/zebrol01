'use strict';
const crypto=require('node:crypto'),addresses=require('./map-address');
const DAY=86400,TTL=28*DAY,RENEW_AFTER=21*DAY;
const failure=()=>Object.assign(new Error('Não foi possível consultar o cache seguro.'),{status:503});
const validPlace=v=>typeof v==='string'&&v.length>0&&v.length<=512&&/^[A-Za-z0-9_-]+$/.test(v);
function access(json){
 const url=process.env.KV_REST_API_URL,secret=process.env.KV_REST_API_TOKEN;if(!url?.startsWith('https://')||!secret)throw failure();
 return {hash:s=>crypto.createHmac('sha256',secret).update(s).digest('hex'),command:async args=>{const {data}=await json(url,{method:'POST',headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},body:JSON.stringify(args)});if(data.error||!Object.hasOwn(data,'result'))throw failure();return data.result;}};
}
function parse(raw){try{return JSON.parse(raw)}catch{return null}}
function create(json,row){
 const {hash,command}=access(json),legacyKey='zebrol:test-map:location:v1:'+hash(row.id),legacyFingerprint=hash(row.inputKey);
 const oldFingerprint=hash(JSON.stringify([row.address,row.point])),oldKey='zebrol:test-map:location:v2:'+oldFingerprint;
 const fingerprint=hash(JSON.stringify([addresses.parse(row.address)?.cacheKey||row.address,row.point])),key='zebrol:test-map:location:v3:'+fingerprint;
 const metaKey='zebrol:test-map:association:v1:'+hash(row.id),renewKey=key+':renew-retry',lockKey=key+':lock',owner=crypto.randomUUID();
 const keys=[key,oldKey,legacyKey,key+':retry',oldKey+':retry',metaKey,renewKey];
 const meta=async()=>{const e=parse(await command(['GET',metaKey]));return e?.fingerprint===fingerprint?e:null;};
 return {keys,
  async invalidateAssociation(){const raw=await command(['GET',metaKey]);const e=parse(raw);if(raw!==null&&e?.fingerprint!==fingerprint)await command(['EVAL',"if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",1,metaKey,raw]);},
  async read(){
   for(const [candidate,expected]of [[key,fingerprint],[oldKey,oldFingerprint],[legacyKey,legacyFingerprint]]){
    const entry=parse(await command(['GET',candidate])),now=Date.now();if(!entry||entry.fingerprint!==expected||!Number.isFinite(entry.expiresAt)||entry.expiresAt<=now||!Number.isFinite(entry.lat)||!Number.isFinite(entry.lng)||Math.abs(entry.lat)>90||Math.abs(entry.lng)>180)continue;
    const modern=Number.isFinite(entry.obtainedAt);
    if(modern?(entry.obtainedAt>now||entry.expiresAt>entry.obtainedAt+TTL*1000||entry.expiresAt<=entry.obtainedAt):entry.expiresAt>now+7*DAY*1000)continue;
    const renewAt=modern?entry.obtainedAt+RENEW_AFTER*1000:null,near=renewAt!==null&&now>=renewAt,retry=Number(await command(['GET',renewKey]))||0;
    return {id:row.id,inputKey:row.inputKey,point:{lat:entry.lat,lng:entry.lng},source:entry.source||(row.point?'existing':'google'),approximate:entry.approximate!==false,
     obtainedAt:modern?entry.obtainedAt:null,expiresAt:entry.expiresAt,renewAt,renewalRetryAt:retry>now?retry:null,cacheState:near?'nearExpiry':'valid',note:'Localização reutilizada temporariamente; confira a posição no mapa.'};
   }return null;
  },
  async readExpired(){const e=await meta();return !!e&&Number.isFinite(e.expiresAt)&&e.expiresAt<=Date.now();},
  async readPlace(){const e=await meta();return validPlace(e?.placeId)?e.placeId:null;},
  async discardPlace(){const e=await meta();if(!e)return;delete e.placeId;const seconds=Math.ceil((e.metadataUntil-Date.now())/1000);if(seconds>0)await command(['SET',metaKey,JSON.stringify(e),'EX',seconds]);},
  async deferRenewal(){const until=Date.now()+DAY*1000;await command(['SET',renewKey,String(until),'EX',DAY]);return until;},
  async readRejected(){for(const k of [key+':retry',oldKey+':retry']){const until=Number(await command(['GET',k]));if(Number.isFinite(until)&&until>Date.now()&&until<=Date.now()+DAY*1000)return until;}return null;},
  async writeRejected(){const until=Date.now()+DAY*1000;if(await command(['SET',key+':retry',String(until),'EX',DAY])!=='OK')throw failure();return until;},
  async lock(){return await command(['SET',lockKey,owner,'NX','EX',45])==='OK';},
  async release(){await command(['EVAL',"if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0",1,lockKey,owner]);},
  async write(result){
   const obtainedAt=Date.now(),expiresAt=obtainedAt+TTL*1000;
   const entry={fingerprint,lat:result.point.lat,lng:result.point.lng,obtainedAt,expiresAt,source:result.source||'google',approximate:result.approximate!==false};
   const metadataUntil=obtainedAt+90*DAY*1000,association={fingerprint,obtainedAt,expiresAt,metadataUntil};if(validPlace(result.placeId))association.placeId=result.placeId;
   if(await command(['SET',key,JSON.stringify(entry),'EX',TTL])!=='OK')throw failure();
   if(await command(['SET',metaKey,JSON.stringify(association),'EX',90*DAY])!=='OK')throw failure();
   await command(['DEL',renewKey,key+':retry']);const {placeId,...publicResult}=result;
   return {...publicResult,obtainedAt,expiresAt,renewAt:obtainedAt+RENEW_AFTER*1000,cacheState:'valid'};
  }
 };
}
async function forget(json,id){const {hash,command}=access(json);await command(['DEL','zebrol:test-map:association:v1:'+hash(id)]);}
async function readMany(json,rows){
 if(!rows.length)return [];if(rows.length>30)throw failure();
 const contexts=rows.map(row=>create(json,row)),keys=[...new Set(contexts.flatMap(x=>x.keys))],{command}=access(json),values=await command(['MGET',...keys]);
 if(!Array.isArray(values)||values.length!==keys.length)throw failure();const map=new Map(keys.map((k,i)=>[k,values[i]]));
 const local=async(_url,options)=>{const args=JSON.parse(options.body);if(args[0]==='EVAL')return {data:{result:await command(args)}};if(args[0]!=='GET'||!map.has(args[1]))throw failure();return {data:{result:map.get(args[1])}};};
 return Promise.all(rows.map(async row=>{const cache=create(local,row);await cache.invalidateAssociation();const record=await cache.read();if(record)return {id:row.id,record};const retryAt=await cache.readRejected();return retryAt?{id:row.id,record:null,rejected:true,retryAt}:{id:row.id,record:null,needsLookup:true,expired:await cache.readExpired()};}));
}
module.exports={create,readMany,forget,TTL,RENEW_AFTER,validPlace};
