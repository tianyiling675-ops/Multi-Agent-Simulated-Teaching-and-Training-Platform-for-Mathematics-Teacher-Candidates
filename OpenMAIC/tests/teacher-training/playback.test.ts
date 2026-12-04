import { describe,it,expect } from 'vitest';
import { emptyState,emptyMaterial, type ClassroomEvent } from '@/lib/teacher-training/contracts';
import { blankSlide } from '@/lib/teacher-training/slides';
import { projectSlide,validatePlayback,type PlaybackSlide } from '@/lib/teacher-training/playback';
import { studentVisibleContext, visibleImages } from '@/lib/teacher-training/student-context';
import { prepareVisualAssets } from '@/lib/teacher-training/visual-assets';
import { evidenceScene } from '@/lib/teacher-training/review-model';
import sharp from 'sharp';
import { TrainingService } from '@/lib/teacher-training/service';
import { SqliteTrainingStore } from '@/lib/teacher-training/sqlite-store';

const effect = (elementId:string, paragraphs?:[number,number]) => ({elementId,paragraphs,action:'show' as const,filter:'fade',delayMs:0,durationMs:100});
const slide: PlaybackSlide = { ...blankSlide('slide'), elements: [
  { id:'question',type:'text',left:0,top:0,width:200,height:100,rotate:0,content:'<p>QUESTION</p><p>PARAGRAPH_SECRET_5831</p>',defaultFontName:'Arial',defaultColor:'#000' },
  { id:'answer',type:'text',left:0,top:200,width:200,height:100,rotate:0,content:'<p>ANSWER_SECRET_9147</p>',defaultFontName:'Arial',defaultColor:'#000' },
], pptxPlayback:{version:1,initial:[],steps:[[effect('question',[1,1])],[effect('answer')]],warnings:[]} };
function fixture(steps: (number|undefined)[]) {
  const state=emptyState();
  state.sessions.s={id:'s',materialVersionId:'m',classConfigVersionId:'c'} as never;
  state.materials.m={content:{...emptyMaterial(), notes:'TEACHER_PRIVATE', pages:[{id:'p',title:'Courseware',canvas:slide,source:'uploaded',teacherNotes:'PRIVATE_NOTES'}]}} as never;
  state.classes.c={students:[{id:'lin',name:'小林',misconceptions:[]}]} as never;
  state.events.s=steps.map((step,i)=>({id:'e'+i,seq:i+1,type:'page_exposure',payload:{pageId:'p',...(step===undefined?{}:{step})}})) as ClassroomEvent[];
  return state;
}
describe('public animation visibility',()=>{
  it('saves display sequence independently of concurrent voice revisions, deduplicates lost acknowledgements and rejects invalid steps',async()=>{
    const store=new SqliteTrainingStore(':memory:');
    try {
      const state=fixture([]);
      Object.assign(state.sessions.s,{status:'running',revision:9,seq:0,speakerEpoch:0});
      await store.update('display-test',(target)=>Object.assign(target,state));
      const service=new TrainingService(store,'display-test');
      const body={type:'page_exposure',pageId:'p',step:1,displaySeq:1,expectedRevision:0,clientEventId:'display-event-0001'};
      const first=await service.submitEvent('s',body);
      expect(first.classroom.display?.step).toBe(1);
      const retried=await service.submitEvent('s',body);
      expect(retried.duplicate).toBe(true); expect(retried.events).toHaveLength(1);
      await expect(service.submitEvent('s',{...body,clientEventId:'display-event-0002',displaySeq:3})).rejects.toMatchObject({code:'DISPLAY_ORDER_CONFLICT'});
      await expect(service.submitEvent('s',{...body,clientEventId:'display-event-0003',displaySeq:2,step:30})).rejects.toMatchObject({code:'DISPLAY_STEP_INVALID'});
      const second=await service.submitEvent('s',{...body,clientEventId:'display-event-0004',displaySeq:2,step:0});
      expect(second.classroom.display?.seq).toBe(2); expect(second.events).toHaveLength(2);
    } finally {store.close();}
  });
  it('excludes hidden whole objects and individual paragraphs from every serialized student field',()=>{
    const state=fixture([0]);
    const context=studentVisibleContext(state,'s',{cutoff:1,studentId:'lin'} as never);
    const out=JSON.stringify(context);
    expect(out).toContain('QUESTION'); expect(out).not.toContain('PARAGRAPH_SECRET'); expect(out).not.toContain('ANSWER_SECRET'); expect(out).not.toContain('PRIVATE');
    expect(out).not.toContain('pptxPlayback');
  });
  it('withholds automatic entrance content until the browser confirms the initial frame',()=>{
    const state=fixture([0]);
    const canvas=state.materials.m.content.pages![0].canvas as PlaybackSlide;
    state.materials.m.content.pages![0].canvas={...canvas,pptxPlayback:{...canvas.pptxPlayback!,initial:[effect('answer')],steps:[[effect('question',[1,1])]]}} as PlaybackSlide;
    expect(JSON.stringify(studentVisibleContext(state,'s',{cutoff:1} as never))).not.toContain('ANSWER_SECRET');
    state.events.s[0].payload.displaySeq=1;
    expect(JSON.stringify(studentVisibleContext(state,'s',{cutoff:1} as never))).toContain('ANSWER_SECRET');
  });
  it('reveals only the intended paragraph at step one',()=>{
    const text=JSON.stringify(projectSlide(slide,{step:1}));
    // Only the projected elements are public; metadata is never sent to a model.
    expect(JSON.stringify(projectSlide(slide,{step:1}).elements)).toContain('PARAGRAPH_SECRET');
    expect(JSON.stringify(projectSlide(slide,{step:1}).elements)).not.toContain('ANSWER_SECRET');
    expect(text).toContain('question');
  });
  it('keeps previously public answers in memory after a backward step, but removes them from currentDisplay',()=>{
    const state=fixture([0,2,0]);
    const context=studentVisibleContext(state,'s',{cutoff:3,studentId:'lin'} as never);
    expect(JSON.stringify(context.pages)).toContain('ANSWER_SECRET');
    expect(JSON.stringify(context.currentDisplay)).not.toContain('ANSWER_SECRET');
  });
  it('does not read future exposure events and preserves legacy full-page history',()=>{
    const state=fixture([0,2]);
    expect(JSON.stringify(studentVisibleContext(state,'s',{cutoff:1} as never))).not.toContain('ANSWER_SECRET');
    expect(JSON.stringify(studentVisibleContext(fixture([undefined]),'s',{cutoff:1} as never))).toContain('ANSWER_SECRET');
  });
  it('replays the exact recorded step instead of the entire slide',()=>{
    const state=fixture([0,1]);
    const scene=evidenceScene({material:state.materials.m,events:state.events.s},1);
    expect(JSON.stringify(scene.page?.canvas.elements)).not.toContain('ANSWER_SECRET');
    expect(JSON.stringify(scene.page?.canvas.elements)).toContain('visibility:hidden');
  });
  it('rejects invalid or missing animation targets and out-of-range paragraph indices',()=>{
    expect(validatePlayback(slide)).toBe(true);
    expect(validatePlayback({...slide,pptxPlayback:{...slide.pptxPlayback!,steps:[[effect('absent')]]}} as PlaybackSlide)).toBe(false);
    expect(validatePlayback({...slide,pptxPlayback:{...slide.pptxPlayback!,steps:[[effect('question',[0,10000])]]}} as PlaybackSlide)).toBe(false);
  });
  it('rasterizes SVG formulas and strips pixels outside a crop before provider input',async()=>{
    const img=await sharp({create:{width:100,height:20,channels:3,background:'red'}}).composite([{input:await sharp({create:{width:50,height:20,channels:3,background:'blue'}}).png().toBuffer(),left:50,top:0}]).png().toBuffer();
    const source='data:image/png;base64,'+img.toString('base64');
    const images=visibleImages([{...blankSlide('image'),elements:[{id:'image',type:'image',src:source,left:0,top:0,width:100,height:20,rotate:0,fixedRatio:true,clip:{range:[[50,0],[100,100]],shape:'rect'}}]}]);
    const prepared=await prepareVisualAssets(images);
    expect(prepared).toHaveLength(1); expect(prepared[0]).not.toContain(source);
    const {data,info}=await sharp(Buffer.from(prepared[0].split(',')[1],'base64')).removeAlpha().raw().toBuffer({resolveWithObject:true});
    const pixel=(Math.floor(info.height/2)*info.width+Math.floor(info.width/2))*info.channels;
    expect(data[pixel]).toBeLessThan(30); expect(data[pixel+2]).toBeGreaterThan(220);
  });
});
