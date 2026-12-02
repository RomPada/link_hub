import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

const ORIGIN = 'https://linkhub.example';
const key = (last) => `11111111-1111-4111-8111-${String(last).padStart(12,'0')}`;
function setup() {
  const sql = new DatabaseSync(':memory:');
  for (const name of ['0001_init','0002_public_identity','0003_button_icons','0004_profile_header','0005_notifications','0006_featured_and_view_dedup']) {
    sql.exec(readFileSync(new URL(`../migrations/${name}.sql`,import.meta.url),'utf8'));
  }
  function statement(query,args=[]) {
    const s=sql.prepare(query);
    return {
      first:async()=>s.get(...args)??null,
      all:async()=>({results:s.all(...args)}),
      run:async()=>({meta:{changes:Number(s.run(...args).changes)}}),
    };
  }
  const DB={prepare(query){return {bind(...args){return statement(query,args);},...statement(query)}}};
  const env={DB,ADMIN_PASSWORD:'test-admin-password-123',SESSION_SECRET:'test-session-secret-with-at-least-thirty-two-characters',
    ASSETS:{fetch:async()=>new Response('<html><body>Page</body></html>',{headers:{'Content-Type':'text/html'}})}};
  function ctx(){const jobs=[];return {waitUntil(p){jobs.push(p)},async settle(){await Promise.all(jobs)}};}
  function req(path,{method='GET',body,cookie='',origin=ORIGIN,ua='Mozilla/5.0 Chrome'}={}){
    return new Request(ORIGIN+path,{method,headers:{'User-Agent':ua,...(cookie?{Cookie:cookie}:{}),...(method==='POST'||method==='PUT'||method==='DELETE'?{Origin:origin,'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  }
  return {sql,env,ctx,req};
}
async function visit(h,path,visitor,eventId) {
  const task=h.ctx();const response=await worker.fetch(h.req('/api/visit',{method:'POST',body:{path,event_id:eventId},cookie:`lh_visitor=${visitor}`}),h.env,task);
  await task.settle();return response;
}

test('HTML GET, HEAD and bot prefetch do not create any page-view events',async()=>{
  const h=setup();
  for (const path of ['/','/source-one','/admn']) {
    const task=h.ctx(); const response=await worker.fetch(h.req(path),h.env,task);await task.settle();assert.equal(response.status,200);
  }
  const bot=h.ctx();await worker.fetch(h.req('/source-one',{ua:'TelegramBot'}),h.env,bot);await bot.settle();
  assert.equal(h.sql.prepare('SELECT COUNT(*) AS n FROM events').get().n,0);
});

test('same page event ID is idempotent; rapid repeat from same browser/source is suppressed',async()=>{
  const h=setup();const visitor='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  assert.equal((await visit(h,'/source-one',visitor,key(1))).status,200);
  assert.equal((await visit(h,'/source-one',visitor,key(1))).status,200);
  assert.equal((await visit(h,'/source-one',visitor,key(2))).status,200);
  assert.equal(h.sql.prepare("SELECT COUNT(*) n FROM events WHERE kind='view'").get().n,1);
  const row=h.sql.prepare("SELECT event_key,source_name,visitor_id FROM events WHERE kind='view'").get();
  assert.equal(row.event_key,key(1));assert.equal(row.source_name,'Source One');assert.equal(row.visitor_id,visitor);
  assert.equal((await visit(h,'/source-two',visitor,key(3))).status,200,'other source is a separate visit');
  assert.equal(h.sql.prepare("SELECT COUNT(*) n FROM events WHERE kind='view'").get().n,2);
  // Legitimate same-source return after the 8s window is still counted.
  h.sql.prepare("UPDATE events SET occurred_at=occurred_at-9000 WHERE event_key=?").run(key(1));
  assert.equal((await visit(h,'/source-one',visitor,key(4))).status,200);
  assert.equal(h.sql.prepare("SELECT COUNT(*) n FROM events WHERE kind='view'").get().n,3);
});

test('different visitors are counted independently, without IP-based cross-user deduplication',async()=>{
  const h=setup();
  const a='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const b='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await visit(h,'/source-one',a,key(1));await visit(h,'/source-one',b,key(2));
  assert.equal(h.sql.prepare("SELECT COUNT(*) n FROM events WHERE kind='view'").get().n,2);
});

test('anonymous visit endpoint rejects cross-origin, malformed and unknown routes',async()=>{
  const h=setup();
  const unsafe=await worker.fetch(h.req('/api/visit',{method:'POST',origin:'https://attacker.example',body:{path:'/',event_id:key(1)}}),h.env,h.ctx());
  assert.equal(unsafe.status,403);
  const bad=await worker.fetch(h.req('/api/visit',{method:'POST',body:{path:'/',event_id:'invalid'}}),h.env,h.ctx());
  assert.equal(bad.status,400);
  const unknown=await worker.fetch(h.req('/api/visit',{method:'POST',body:{path:'/unknown-source',event_id:key(2)}}),h.env,h.ctx());
  assert.equal(unknown.status,404);
  const bot=await worker.fetch(h.req('/api/visit',{method:'POST',body:{path:'/',event_id:key(3)},ua:'TelegramBot'}),h.env,h.ctx());
  assert.equal(bot.status,200);
  assert.equal(h.sql.prepare('SELECT COUNT(*) AS n FROM events').get().n,0);
});

test('feature flag persists in profile and leaves button order/URLs unchanged',async()=>{
  const h=setup();
  const before=h.sql.prepare('SELECT id,url,sort_order FROM buttons ORDER BY sort_order,id').all();
  assert.equal(h.sql.prepare('SELECT feature_first_link FROM settings').get().feature_first_link,1,'Featured first link is enabled on upgrade');
  const login=await worker.fetch(h.req('/api/admin/login',{method:'POST',body:{password:h.env.ADMIN_PASSWORD}}),h.env,h.ctx());
  const session=login.headers.get('set-cookie').split(';')[0];
  const task=h.ctx();
  const response=await worker.fetch(h.req('/api/admin/profile',{method:'PUT',cookie:session,body:{
    display_name:'Sample',headline:'Welcome',bio:'Hello',avatar_url:'',cover_image_url:'',accent_color:'#4267e9',avatar_text:'S',avatar_background:'#142849',avatar_shape:'circle',favicon_data:'',avatar_data:'',cover_image_data:'',feature_first_link:true,
  }}),h.env,task);
  await task.settle();assert.equal(response.status,200,await response.text());
  assert.equal(h.sql.prepare('SELECT feature_first_link FROM settings').get().feature_first_link,1);
  const data=await (await worker.fetch(h.req('/api/public'),h.env,h.ctx())).json();
  assert.equal(data.profile.feature_first_link,1);
  assert.deepEqual(h.sql.prepare('SELECT id,url,sort_order FROM buttons ORDER BY sort_order,id').all(),before);
  assert.equal(data.links[0].title,'Example Resource One');
});

test('recent activity deletion uses the existing protected event API with confirmation',()=>{
  const code=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(code,/Recent activity[\s\S]*data-delete-event/);
  assert.match(code,/confirmEventDeletion\(Number\(el\.dataset\.deleteEvent\)\)/);
  assert.match(code,/Delete permanently/);
  assert.match(code,/else closeModal\(\)/);
});

test('Android badge has transparent background and the notification uses independent assets',()=>{
  const sw=readFileSync(new URL('../public/sw.js',import.meta.url),'utf8');
  assert.match(sw,/badge: '\/icons\/notification-badge-96\.png\?v=1'/);
  assert.match(sw,/icon: '\/icons\/notification-icon-192\.png\?v=1'/);
  const badge=new Uint8Array(readFileSync(new URL('../public/icons/notification-badge-96.png',import.meta.url)));
  assert.equal(badge[25],6,'RGBA PNG must support transparency');
  assert.ok(statSync(new URL('../public/icons/notification-icon-192.png',import.meta.url)).size>1000);
});
