import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { SolutionRestartController } from '../solutions/v1/restart.mjs';
import { olderProjectChoices, savedSolutionSummary } from '../solutions/v1/start-room-picker.mjs';
import { MoveSequencePlayer, parseMoveSequence } from '../ui/move-sequence.mjs';

function fixture() {
  const projects=new Map([['HxI',{routes:[1,2]}],['JxK',{routes:[3,4]}]]),events=[];
  let active='HxI';
  const controller=new SolutionRestartController({
    stop:()=>events.push('stop verification'),
    remove:async room=>{events.push(`delete ${room}`);projects.delete(room);},
    select:async room=>{events.push(`select ${room}`);active=room;},
    reload:()=>events.push('reload')
  });
  return {controller,projects,events,get active(){return active;}};
}

test('restart stops verification immediately and removes the selected starting room only',async()=>{
  const f=fixture();
  const restart=f.controller.restart('JxK');
  assert.deepEqual(f.events,['stop verification']);
  assert.equal(f.controller.stopped,true);
  await restart;
  assert.deepEqual(f.events,['stop verification','delete JxK','select JxK','reload']);
  assert.equal(f.active,'JxK');assert.equal(f.projects.has('JxK'),false);
  assert.deepEqual(f.projects.get('HxI'),{routes:[1,2]});
});

test('in-flight saves settle before deletion and late replies cannot recreate removed routes',async()=>{
  const f=fixture();let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const save=f.controller.save(async()=>{await gate;f.events.push('save old routes');f.projects.set('JxK',{routes:[1,2,3,4]});});
  const restart=f.controller.restart('JxK');
  await Promise.resolve();
  assert.deepEqual(f.events,['stop verification']);
  await f.controller.save(()=>{throw new Error('A late reply must never save.');});
  release();await save;await restart;
  assert.deepEqual(f.events,['stop verification','save old routes','delete JxK','select JxK','reload']);
  assert.equal(f.projects.has('JxK'),false);
});

test('a failed old save does not prevent deletion or change the chosen starting room',async()=>{
  const f=fixture();let reject;
  const gate=new Promise((_,fail)=>{reject=fail;});
  const save=f.controller.save(()=>gate);
  const rejected=assert.rejects(save,/storage failed/);
  const restart=f.controller.restart('JxK');
  reject(new Error('storage failed'));
  await rejected;await restart;
  assert.equal(f.active,'JxK');assert.equal(f.projects.has('JxK'),false);
  assert.equal(f.events.at(-1),'reload');
});

test('restart can be retried after storage failure and never reloads before deletion succeeds',async()=>{
  const f=fixture(),remove=f.controller.remove;
  f.controller.remove=async()=>{throw new Error('delete failed');};
  await assert.rejects(f.controller.restart('JxK'),/delete failed/);
  assert.equal(f.controller.restarting,false);assert.equal(f.controller.stopped,true);
  assert.equal(f.projects.has('JxK'),true);assert.equal(f.events.includes('reload'),false);
  f.controller.remove=remove;
  await f.controller.restart('JxK');
  assert.equal(f.projects.has('JxK'),false);assert.equal(f.events.at(-1),'reload');
});

test('repeated clicks cannot launch a second deletion while a restart is pending',async()=>{
  const f=fixture();let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const save=f.controller.save(()=>gate);
  const restart=f.controller.restart('JxK');
  await f.controller.restart('HxI');
  release();await save;await restart;
  assert.equal(f.projects.has('HxI'),true);assert.equal(f.projects.has('JxK'),false);
  assert.equal(f.events.filter(event=>event==='reload').length,1);
});

async function pageDuringVerification(){
  const rooms=[['a.json',['H','I']],['b.json',['J','K']]].map(([fileName,position],i)=>({fileName,position,rowIndex:i,columnIndex:i,width:4,height:3,objects:[{blockId:'player',x:1,y:1,z:0}]}));
  const world={rooms,blocks:[{id:'player',roleId:'player'}]};
  const snapshot={startRoom:'a.json',room:'a.json',state:rooms[0],position:{x:1,y:1,z:0},canUndo:false,pending:[],routes:[],spots:[],visitedRooms:['a.json'],collectedGems:[],roomCount:2,gemCount:0,roomProgress:rooms.map(room=>({room:room.fileName,total:0,collected:0,remaining:0,visited:room.fileName==='a.json'}))};
  const projects=new Map([['worldhash',{routes:['other solution']}],['active:worldhash','b.json'],['worldhash:b.json',{startRoom:'b.json',routes:Array(244).fill({})}]]);
  const legacyKey='d'.repeat(64);
  const legacy={format:'mazebench-solutions-v1',fingerprint:legacyKey,startRoom:'a.json',routes:[{actions:['left','down']}]};
  projects.set(legacyKey,legacy);
  const elements=new Map();
  const element=()=>({value:'',textContent:'',disabled:true,hidden:false,open:false,showModal(){this.open=true;},close(){this.open=false;},classList:{toggle(){},add(){}},addEventListener(){},setAttribute(){},replaceChildren(){},append(){}});
  const $=id=>{if(!elements.has(id))elements.set(id,element());return elements.get(id);};
  $('older-saves').hidden=$('start-older-saves').hidden=true;
  $('older-key').replaceChildren=(first)=>{$('older-key').value=first?.value||'';};
  let worker,verificationStarted,oldReply,reloads=0;
  const verifying=new Promise(resolve=>{verificationStarted=resolve;});
  class Worker {
    constructor(){worker=this;}
    postMessage(data){
      if(data.type==='init')queueMicrotask(()=>this.onmessage({data:{id:data.id,type:'complete',value:{fingerprint:'worldhash',snapshot}}}));
      if(data.type==='import'){
        assert.deepEqual(JSON.parse(data.payload.json),legacy);
        assert.equal(data.payload.allowWorldChange,false);
        this.onmessage({data:{id:data.id,type:'error',code:'WORLD_MISMATCH',error:'Older world.'}});
      }
      if(data.type==='restore'){
        assert.equal(data.payload.saved.startRoom,'b.json');
        oldReply=this.onmessage;
        this.onmessage({data:{id:data.id,type:'progress',value:{restoring:true,done:140,total:244}}});
        verificationStarted();
      }
    }
    terminate(){this.terminated=true;}
  }
  class Renderer {constructor(canvas,world){this.world=world;}setWorld(world){this.world=world;}selectCell(){}resize(){}}
  const source=(await readFile(new URL('../solutions/v1/main.mjs',import.meta.url),'utf8')).replace(/^import .*;\n/gm,'').replaceAll('import.meta.url',JSON.stringify('http://localhost:8080/solutions/v1/main.mjs'));
  const context={console,URL,Worker,MoveSequencePlayer,parseMoveSequence,SolutionRestartController,olderProjectChoices,savedSolutionSummary,
    document:{getElementById:$,querySelectorAll:()=>[],createElement:element,createTextNode:text=>text},window:{addEventListener(){}},
    location:{reload:()=>{reloads++;}},ResizeObserver:class{observe(){}},
    loadBrowserWorld:async()=>world,NumberedMazeRenderer:Renderer,installTruncateControls(){},bindCameraHold(){},roomContextWorld:w=>w,roomFromEngineStateV1:(state,room)=>room,
    readProjectKeys:async()=>[...projects.keys()],readProject:async key=>projects.get(key),saveProject:async(key,value)=>projects.set(key,value),deleteProject:async key=>projects.delete(key)
  };
  // Run the page's actual initialization and handlers with its browser services stubbed.
  const page=vm.runInNewContext(`(async()=>{${source}\n})()`,context);
  await verifying;
  return {$,worker,projects,oldReply,page,snapshot,legacyKey,reloads:()=>reloads};
}

test('canceling an earlier save recheck preserves both projects and the correct restart target',async()=>{
  const {$,projects,oldReply,page,snapshot,legacyKey}=await pageDuringVerification();
  const original=structuredClone(projects);
  await oldReply({data:{id:2,type:'complete',value:{snapshot:{...snapshot,startRoom:'b.json'}}}});
  await page;
  assert.equal($('older-saves').hidden,false);
  assert.equal($('start-older-saves').hidden,false);
  await $('older-saves').onclick();
  assert.equal($('older-key').value,legacyKey);
  assert.equal($('older-summary').textContent,'1 saved run · 2 moves');
  await $('older-recheck').onclick();
  assert.equal($('import-replace-dialog').open,true);
  await $('confirm-import-replace').onclick();
  assert.equal($('import-world-dialog').open,true);
  $('cancel-import-world').onclick();
  $('restart-solution').onclick();
  assert.match($('restart-description').textContent,/starting in J×K/);
  assert.deepEqual(projects,original);
});

test('Solutions requires confirmation to restart at 140 / 244 during verification of a non-default room',async()=>{
  const {$,worker,projects,oldReply,page,snapshot,reloads}=await pageDuringVerification();
  assert.equal($('status').textContent,'Verifying saved routes · 140 / 244');
  assert.equal($('restart-solution').disabled,false);
  await $('restart-solution').onclick();
  assert.equal($('restart-dialog').open,true);
  assert.match($('restart-description').textContent,/starting in J×K/);
  assert.equal(worker.terminated,undefined);assert.equal(reloads(),0);
  assert.equal(projects.has('worldhash:b.json'),true);
  $('cancel-restart').onclick();
  assert.equal($('restart-dialog').open,false);
  await $('confirm-restart').onclick();
  assert.equal(worker.terminated,undefined);assert.equal(reloads(),0);
  assert.equal(projects.has('worldhash:b.json'),true);
  $('restart-solution').onclick();
  await $('confirm-restart').onclick();
  assert.equal($('restart-dialog').open,false);
  assert.equal(worker.terminated,true);assert.equal(reloads(),1);
  assert.equal(projects.has('worldhash:b.json'),false);
  assert.deepEqual(projects.get('worldhash'),{routes:['other solution']});
  assert.equal(projects.get('active:worldhash'),'b.json');
  await oldReply({data:{id:2,type:'complete',saved:{startRoom:'b.json',routes:['stale']},value:{snapshot}}});
  assert.equal(projects.has('worldhash:b.json'),false);
  // Termination deliberately leaves the old page's restore awaiting its discarded worker.
  void page;
});
