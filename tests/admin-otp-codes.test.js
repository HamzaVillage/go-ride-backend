const test=require('node:test');const assert=require('node:assert/strict');
const {createAdminOtpCodes}=require('../services/adminOtpCodes');
const {screenKey}=require('../services/employeeAccess');
function fixture({view=true,code='17',inactive=false,root=false}={}){
 const state={queries:[],released:0};
 const conn={release(){state.released++;},async query(sql,args){
  state.queries.push({sql,args});
  if(sql.includes('FROM employee WHERE'))return [[{emp_id:1,account_type:root?'superadmin':'employee',is_active:inactive?0:1,is_deleted:0}]];
  if(sql.includes('SELECT DISTINCT f.function_code'))return [[{function_code:code,can_view:view?1:0,can_add:1,can_edit:1,can_delete:1}]];
  if(sql.includes('SELECT COUNT(*)'))return [[{total:2}]];
  if(sql.includes('FROM otp_verifications'))return [[{id:8,phone_number:'03001234567',otp_hash:'001234',purpose:'mobile_login',attempts:0,status:'active',created_at:'2026-11-28T08:00:00Z',expires_at:'2026-11-28T08:10:00Z',payload:'never-return'}, {id:7,phone_number:'03001234568',otp_hash:'$2b$12$hashed-value',purpose:'login',attempts:2,status:'expired'}]];
  throw new Error(sql);
 }};return {state,pool:{getConnection:async()=>conn},service:createAdminOtpCodes({getConnection:async()=>conn})};
}
test('OTP Code has its own named and numbered permission and only returns explicit support fields',async()=>{
 assert.equal(screenKey('17'),'otp_codes');assert.equal(screenKey('otp_codes'),'otp_codes');
 const f=fixture();const result=await f.service.list(1);
 assert.equal(result.rows[0].code,'001234');assert.equal(result.rows[1].code,null);
 assert.equal('otp_hash' in result.rows[0],false);assert.equal('payload' in result.rows[0],false);
 assert.equal(result.pagination.total,2);assert.equal(f.state.released,1);
 assert.match(f.state.queries.find(q=>q.sql.includes('FROM otp_verifications')).sql,/ORDER BY id DESC LIMIT \? OFFSET \?/);
});
test('other screen grants, missing view and inactive accounts never read OTP codes',async()=>{
 for(const options of [{code:'support'},{view:false},{inactive:true}]){
  const f=fixture(options);await assert.rejects(f.service.list(1),e=>[401,403].includes(e.status));
  assert.equal(f.state.queries.some(q=>q.sql.includes('FROM otp_verifications')),false);assert.equal(f.state.released,1);
 }
});
test('phone/status filters are parameterized and every page is bounded to 50',async()=>{
 const f=fixture();const result=await f.service.list(1,{q:'+92 300-1234567',status:'active',page:'2'});
 const list=f.state.queries.find(q=>q.sql.includes('FROM otp_verifications'));
 assert.ok(list.sql.includes('verified=0 AND expires_at>NOW()'));assert.equal(list.sql.includes('923001234567'),false);
 assert.deepEqual(list.args,['%923001234567%',50,50]);assert.equal(result.pagination.page,2);
});
test('invalid queries are rejected and expired/verified filters remain read-only',async()=>{
 for(const query of [{q:[]},{q:"' OR 1=1"},{status:'unknown'},{page:'-1'},{page:'1.5'},{page:'1000000'}])await assert.rejects(fixture().service.list(1,query),{status:400});
 for(const status of ['expired','verified']){
  const f=fixture();await f.service.list(1,{status});assert.ok(f.state.queries.every(q=>!/^\s*(INSERT|UPDATE|DELETE)/i.test(q.sql)));
 }
});
test('catalog migration is opt-in, idempotent and never grants roles',async()=>{
 const {configure}=require('../scripts/configureOtpCodeFunction');const sql=[];const pool={query:async q=>{sql.push(q);return [{}];}};
 assert.equal((await configure(pool)).read_only,true);assert.equal(sql.length,0);
 assert.equal((await configure(pool,{apply:true})).permissions_auto_granted,false);
 assert.match(sql[0],/SELECT '17','OTP Code'/);assert.match(sql[0],/WHERE NOT EXISTS/);assert.doesNotMatch(sql[0],/INSERT INTO assign_role/);
});

test('authenticated OTP API returns private no-store responses and no registration payload',async t=>{
 const oldSecret=process.env.JWT_SECRET,oldFlag=process.env.EMPLOYEE_ACCESS_ENABLED;
 process.env.JWT_SECRET='otp-http-test-only';process.env.EMPLOYEE_ACCESS_ENABLED='true';
 t.after(()=>{if(oldSecret===undefined)delete process.env.JWT_SECRET;else process.env.JWT_SECRET=oldSecret;if(oldFlag===undefined)delete process.env.EMPLOYEE_ACCESS_ENABLED;else process.env.EMPLOYEE_ACCESS_ENABLED=oldFlag;});
 const express=require('express'),jwt=require('jsonwebtoken'),{once}=require('node:events');
 const {createAdminRouter}=require('../routers/admin');const f=fixture();const app=express();app.use('/admin',createAdminRouter(f.pool));
 const server=app.listen(0,'127.0.0.1');t.after(()=>new Promise(resolve=>server.close(resolve)));await once(server,'listening');
 const url=`http://127.0.0.1:${server.address().port}/admin/otp-codes`;
 const anonymous=await fetch(url);assert.equal(anonymous.status,401);
 const token=jwt.sign({employeeId:1,auth_type:'staff',role:'employee'},process.env.JWT_SECRET,{expiresIn:'1h'});
 const response=await fetch(url,{headers:{Authorization:`Bearer ${token}`}});
 assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);
 const body=await response.json();assert.equal(body.data.rows[0].code,'001234');assert.equal(JSON.stringify(body).includes('never-return'),false);
});
