(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.ZebrolMapAddress=api;})(typeof window!=='undefined'?window:globalThis,function(){
'use strict';
const normalize=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const kinds={r:'Rua',rua:'Rua',travessa:'Travessa',trav:'Travessa',trv:'Travessa',tv:'Travessa',t:'Travessa',avenida:'Avenida',av:'Avenida',alameda:'Alameda',al:'Alameda',rodovia:'Rodovia',rod:'Rodovia',estrada:'Estrada',est:'Estrada'};
const expand=value=>String(value||'').trim().replace(/^(rua|r|travessa|trav|trv|tv|t|avenida|av|alameda|al|rodovia|rod|estrada|est)\.?\s+/i,(_,kind)=>kinds[kind.toLowerCase()]+' ');
const hoodKey=value=>normalize(value).replace(/^bairro\s+(?:do\s+|da\s+|de\s+)?/,'').replace(/^multirao$/,'mutirao');
const routeKey=value=>normalize(expand(value)).replace(/\b0+(\d+)\b/g,(_,n)=>String(Number(n)));
function parse(value){
 if(typeof value!=='string'||value.length>160||/[\n\r<>@]/.test(value))return null;
 const original=value,text=expand(value.trim().replace(/\s+/g,' '));
 // Keep hyphens inside BR-230; separators must not split the road identifier.
 const segments=text.split(/\s*[–—]\s*|\s+-\s*|\s*-\s+(?!\d)|(?<=\d)-(?=[A-Za-zÀ-ÿ])/);
 if(segments.length>2)return null;
 let street=segments[0].trim(),number=null,neighborhood=segments[1]?.trim()||null;
 const suffix=street.match(/^(.*?)(?:\s+|\s*-\s*)(Centro|Bras[ií]lia|Mu[lt]tir[aã]o|Mutir[aã]o)$/i);
 if(!neighborhood&&suffix){street=suffix[1].replace(/,$/,'').trim();neighborhood=suffix[2];}
 const labeled=street.match(/^(.*?)\s*,?\s*(?:\s(?:n[º°.]?|n[úu]mero)\s*[:.]?\s*|\s*#\s*)(\d+[a-z]?)(?:\s*,?\s+(.+))?$/i);
 const noNumber=street.match(/^(.*?)(?:\s*,\s*|\s+)(?:s\s*\/\s*n|sn|sem n[úu]mero)(?:\s*,?\s+(.+))?$/i);
 const comma=street.match(/^(.*?),\s*(\d+[a-z]?)(?:\s*,?\s+(.+))?$/i);
 const explicit=labeled||noNumber||comma;
 if(explicit){street=explicit[1].trim();number=noNumber===explicit?null:explicit[2];const tail=noNumber===explicit?explicit[2]:explicit[3];if(tail){if(neighborhood&&hoodKey(tail)!==hoodKey(neighborhood))return null;neighborhood=tail.trim();}}
 else{
  // A lone numeric street name is not a house number. Dates retain 'de Março', etc.
  const bare=street.match(/^(\S+\s+.+?)\s+(\d+[a-z]?)(?:\s+([^\d].*))?$/i);
  if(bare&&!/^(?:Rodovia|Estrada)\b/i.test(street)&&(!bare[3]||!/^de\s/i.test(bare[3]))){street=bare[1];number=bare[2];if(bare[3]){if(neighborhood)return null;neighborhood=bare[3];}}
  if(street.includes(',')){const parts=street.split(',').map(x=>x.trim());if(parts.length!==2||neighborhood||!parts[1]||/^\d/.test(parts[1]))return null;[street,neighborhood]=parts;}
 }
 if(!/^(Rua|Travessa|Avenida|Alameda|Estrada|Rodovia)\s+[\p{L}\d]/u.test(street)||/[,#]/.test(street))return null;
 if(neighborhood){if(!/[\p{L}]/u.test(neighborhood)||/[,#]/.test(neighborhood))return null;if(['multirao','mutirao'].includes(normalize(neighborhood)))neighborhood='Mutirão';}
 if(segments.length===2&&!neighborhood)return null;
 return {original,street,number,neighborhood,cacheKey:JSON.stringify([normalize(street),number?.toLowerCase()||null,normalize(neighborhood)]),query:street+(number?', '+number:'')+(neighborhood?' - '+neighborhood:'')};
}
function part(row,type){return (row.address_components||[]).find(p=>p.types?.includes(type));}
const values=p=>[p?.long_name,p?.short_name].filter(Boolean);
function municipal(row){return values(part(row,'administrative_area_level_2')).some(v=>normalize(v)==='altamira')&&normalize(part(row,'administrative_area_level_1')?.short_name)==='pa'&&normalize(part(row,'country')?.short_name)==='br'&&!!part(row,'route')&&row.types?.some(t=>['street_address','route','premise'].includes(t))&&!row.types?.some(t=>['establishment','point_of_interest'].includes(t));}
function quality(row,address){
 if(!municipal(row)||!address)return null;
 if(!values(part(row,'route')).some(v=>routeKey(v)===routeKey(address.street)))return null;
 const house=part(row,'street_number')?.long_name||part(row,'street_number')?.short_name;
 const houseMatch=!!address.number&&!!house&&normalize(address.number)===normalize(house);
 if(address.number&&house&&!houseMatch)return null;
 if(!address.number&&house)return null;
 const neighborhoods=(row.address_components||[]).filter(p=>p.types?.some(t=>['sublocality_level_1','sublocality','neighborhood'].includes(t)));
 const hoodMatch=!!address.neighborhood&&neighborhoods.some(p=>values(p).some(v=>hoodKey(v)===hoodKey(address.neighborhood)));
 const hoodConflict=!!address.neighborhood&&neighborhoods.length>0&&!hoodMatch;
 const rooftop=row.geometry?.location_type==='ROOFTOP';
 // Conflicting district requires an exact rooftop house; partial results need district evidence.
 if(hoodConflict&&!(houseMatch&&rooftop&&!row.partial_match&&row.types.includes('street_address')))return null;
 if(row.partial_match&&!(houseMatch&&hoodMatch&&['ROOFTOP','RANGE_INTERPOLATED'].includes(row.geometry?.location_type)))return null;
 return {approximate:!houseMatch||!rooftop||hoodConflict||!!row.partial_match,confidence:houseMatch?(hoodConflict?3:hoodMatch?6:5):hoodMatch?2:1};
}
function select(rows,address){
 const candidates=(rows||[]).map(row=>({row,q:quality(row,address)})).filter(x=>x.q);
 if(!candidates.length)return null;
 const best=Math.max(...candidates.map(x=>x.q.confidence)),top=candidates.filter(x=>x.q.confidence===best),unique=[];
 for(const item of top){const p=item.row.geometry?.location;if(!p||!Number.isFinite(p.lat)||!Number.isFinite(p.lng)||Math.abs(p.lat)>90||Math.abs(p.lng)>180)continue;
 if(!unique.some(x=>{const a=x.row.geometry.location;return a.lat===p.lat&&a.lng===p.lng&&(!x.row.place_id||!item.row.place_id||x.row.place_id===item.row.place_id);}))unique.push(item);}
 return unique.length===1?unique[0].row:null;
}
return {normalize,parse,municipal,quality,select};
});
