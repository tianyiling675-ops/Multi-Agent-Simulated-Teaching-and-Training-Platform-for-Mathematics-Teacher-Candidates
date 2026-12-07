import {it,expect} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {PgTrainingStore,ensureTrainingSchema,type TrainingQueryable} from '@/lib/teacher-training/pg-store';
import {TrainingService} from '@/lib/teacher-training/service';
import {emptyMaterial} from '@/lib/teacher-training/contracts';
import {blankSlide} from '@/lib/teacher-training/slides';

it('updates one PostgreSQL classroom while retaining immutable materials, assets and other sessions',async()=>{
 const pg=new PGlite(); await ensureTrainingSchema(pg as TrainingQueryable);
 const store=new PgTrainingStore(pg as TrainingQueryable,(work)=>pg.transaction((tx)=>work(tx as TrainingQueryable)));
 try{
  await store.update('owner',(s)=>{
   s.materials.m={id:'m',content:{...emptyMaterial(),pages:[{id:'p',title:'Page',source:'uploaded',canvas:blankSlide('slide')}],sources:[{name:'original.pptx',format:'pptx',originalText:'',originalData:'data:application/octet-stream;base64,'+'A'.repeat(4096)}]}} as never;
   s.sessions.s={id:'s',status:'running',materialVersionId:'m',seq:0,revision:0,speakerEpoch:0} as never;
   s.sessions.other={id:'other',status:'ended'} as never;s.events.s=[];s.events.other=[];
  });
  const before=(await pg.query("SELECT kind,record_id,body FROM teacher_training_records WHERE kind IN ('materials','assets') ORDER BY kind,record_id")).rows;
  const service=new TrainingService(store,'owner');
  const body={type:'page_exposure',pageId:'p',step:0,displaySeq:1,expectedRevision:0,clientEventId:'display-storage-0001'};
  const saved=await service.submitEvent('s',body);
  expect(saved.classroom.display?.seq).toBe(1);
  expect((await service.submitEvent('s',body)).duplicate).toBe(true);
  const after=(await pg.query("SELECT kind,record_id,body FROM teacher_training_records WHERE kind IN ('materials','assets') ORDER BY kind,record_id")).rows;
  expect(after).toEqual(before);
  const state=await store.read('owner');
  expect(state.sessions.other.status).toBe('ended');expect(state.events.s).toHaveLength(1);
  expect(state.materials.m.content.sources[0].originalData?.length).toBeGreaterThan(4096);
 }finally{await pg.close();}
});

it('skips loading large material assets on readSession/updateSession when includeAssets is false while preserving assets and voice receipts',async()=>{
 const pg=new PGlite(); await ensureTrainingSchema(pg as TrainingQueryable);
 const queries:string[]=[];
 const tracked:TrainingQueryable={
  query(sql,params){queries.push(sql);return (pg as TrainingQueryable).query(sql,params);},
 };
 const store=new PgTrainingStore(tracked,(work)=>pg.transaction((tx)=>work({
  query(sql,params){queries.push(sql);return (tx as TrainingQueryable).query(sql,params);},
 })));
 try{
  await store.update('owner',(s)=>{
   s.materials.m={id:'m',content:{...emptyMaterial(),pages:[{id:'p',title:'Page',source:'uploaded',canvas:blankSlide('slide')}],sources:[{name:'original.pptx',format:'pptx',originalText:'',originalData:'data:application/octet-stream;base64,'+'B'.repeat(4096)}]}} as never;
   s.sessions.s={id:'s',status:'running',materialVersionId:'m',classConfigVersionId:'c',seq:0,revision:0,speakerEpoch:0} as never;
   s.classes.c={id:'c',students:[]} as never;
   s.classrooms ??= {};
   s.classrooms.s={board:blankSlide('board'),boardOpen:false,hands:[],turns:{},studentStates:{},voiceRoom:{id:'room-1',epoch:0,claimed:true,participation:'proactive',contentVersion:0,floorEpoch:0,students:{},outputs:{}}} as never;
   s.receipts['room-select:room-1:cmd-1']={fingerprint:'h1',result:{ok:true}};
   s.events.s=[];
  });
  queries.length=0;
  const slim=await store.readSession('owner','s',{includeAssets:false});
  expect(slim.sessions.s.id).toBe('s');
  expect(slim.receipts['room-select:room-1:cmd-1']?.fingerprint).toBe('h1');
  expect(slim.materials.m.content.sources[0].originalData).toBe('');
  expect(queries.some((sql)=>sql.includes("kind='assets'"))).toBe(false);
  expect(queries.some((sql)=>sql.includes('FOR UPDATE'))).toBe(false);

  queries.length=0;
  await store.updateSession('owner','s',(s)=>{
   s.sessions.s.revision++;
  },{includeAssets:false,includeMaterial:false});
  expect(queries.some((sql)=>sql.includes("kind='assets'"))).toBe(false);
  expect(queries.some((sql)=>sql.includes('UPDATE teacher_training_owners'))).toBe(false);

  const full=await store.read('owner');
  expect(full.sessions.s.revision).toBe(1);
  expect(full.materials.m.content.sources[0].originalData).toBe('data:application/octet-stream;base64,'+'B'.repeat(4096));
 }finally{await pg.close();}
});
