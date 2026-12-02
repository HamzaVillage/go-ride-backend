const test=require('node:test'),assert=require('node:assert/strict');
const {createAdminNotificationAudiences,validate}=require('../services/adminNotificationAudiences');
const message={target:'role',role:'rider',title:'City update',body:'Test announcement'};
function fixture({tokens=['token-a','token-b','token-a'],exists=true}={}){
 const state={queries:[],sent:[],released:0,active:0,maxActive:0};
 const query=async(sql,args=[])=>{state.queries.push({sql,args});if(sql.includes('FROM city WHERE'))return [exists?[{id:2,name:'Karachi'}]:[]];if(sql.includes('FROM city ORDER'))return [[{id:2,name:'Karachi'}]];return [tokens.map(fcm_token=>({fcm_token}))];};
 const pool={query,getConnection:async()=>({query,release(){state.released++;}})};
 return {state,service:createAdminNotificationAudiences(pool,{sendPush:async(token,title,body,data)=>{state.active++;state.maxActive=Math.max(state.active,state.maxActive);state.sent.push({token,title,body,data});await new Promise(r=>setImmediate(r));state.active--;}})};
}
test('city rider preview uses saved city and personal nondeleted users without sending',async()=>{
 const f=fixture();const result=await f.service.preview({...message,cityId:2});assert.equal(result.city.name,'Karachi');assert.equal(result.deviceCount,2);assert.equal(f.state.sent.length,0);
 const q=f.state.queries.at(-1);assert.match(q.sql,/LOWER\(TRIM\(u.City\)\)=LOWER\(TRIM\(\?\)\)/);assert.match(q.sql,/AccountDeleted/);assert.match(q.sql,/'rider','user','customer'/);assert.deepEqual(q.args,['Karachi']);assert.equal(f.state.released,1);
});
test('normal and city-to-city drivers use their own city fields and correct token owners',async()=>{
 for(const role of ['driver','city_to_city_driver']){
  const f=fixture();await f.service.preview({...message,role,cityId:2});const q=f.state.queries.at(-1);
  if(role==='driver'){assert.match(q.sql,/LOWER\(TRIM\(d.city\)\)/);assert.deepEqual(q.args,['Karachi']);}
  else{assert.match(q.sql,/c.home_city_id=\?/);assert.match(q.sql,/u.User_ID_Pk=c.user_id/);assert.match(q.sql,/d.id=c.source_driver_id/);assert.match(q.sql,/COALESCE\(NULLIF\(TRIM\(u.fcm_token\)/);assert.deepEqual(q.args,[2]);}
 }
});
test('everyone combines all three audiences within the city and sends each device once',async()=>{
 const f=fixture();const result=await f.service.send({...message,target:'all',cityId:2,data:{event:'city_update',count:2}});
 assert.equal(result.deviceCount,2);assert.equal(f.state.sent.length,2);assert.deepEqual(f.state.sent[0].data,{event:'city_update',count:'2'});
 const q=f.state.queries.at(-1);assert.match(q.sql,/UNION ALL/);assert.deepEqual(q.args,['Karachi','Karachi',2]);assert.match(q.sql,/SELECT DISTINCT/);
});
test('all-city and specific-recipient requests preserve the existing contract',async()=>{
 const f=fixture();await f.service.send({...message,target:'specific',userId:42,isDriver:true});const q=f.state.queries.at(-1);assert.match(q.sql,/d.id=\?/);assert.deepEqual(q.args,[42]);
 const all=fixture();await all.service.preview({...message,role:'city_to_city_driver'});assert.equal(all.state.queries.length,1);assert.deepEqual(all.state.queries[0].args,[]);assert.doesNotMatch(all.state.queries[0].sql,/home_city_id=\?/);
});
test('invalid cities, contradictory scope and invalid messages fail before any send',async()=>{
 for(const patch of [{target:'unknown'},{role:'staff'},{cityId:0},{cityId:'2 OR 1=1'},{cityId:2,target:'specific',userId:42},{title:''},{body:'x'.repeat(501)},{isDriver:'false'},{data:{x:{}}},{data:{x:'x'.repeat(4000)}}])assert.throws(()=>validate({...message,...patch}),{status:400});
 const missing=fixture({exists:false});await assert.rejects(missing.service.send({...message,cityId:2}),{status:400});assert.equal(missing.state.sent.length,0);assert.equal(missing.state.released,1);
});
test('zero devices is harmless and delivery concurrency is bounded',async()=>{
 const empty=fixture({tokens:[]});assert.equal((await empty.service.send(message)).deviceCount,0);assert.equal(empty.state.sent.length,0);
 const many=fixture({tokens:Array.from({length:73},(_,i)=>'token-'+i)});await many.service.send(message);assert.equal(many.state.sent.length,73);assert.ok(many.state.maxActive<=20);
});
