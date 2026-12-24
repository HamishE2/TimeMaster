import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {capacityFor,frontloadLimit,isVisible,migrateBackup,monthlyAllowance,monthlyLogged,monthlyPlan,parseHours,projectMetrics,shiftWeek,weekKeyFor,weeklyPlan,weeklyResourcedHours} from '../src/lib/utils.js';
import {addablePhasesFor,taskLinesFor} from '../src/lib/taskLines.js';
import { hasPhases, isGeneralTask, phasesOf } from '../src/lib/tasks.js';
import { categoriseProjects } from '../src/lib/projectGrouping.js';
import {detectFormat,parseCSV,parseCSVLine,parseHoursMins} from '../src/lib/csvParser.js';
import {createProjectRecord,editProjectRecord,pinTaskLineRecord,removeTaskLineRecord,restoreProjectRecord,validateManagedProject,validateProjectDraft} from '../src/lib/projectOperations.js';
import {buildTimesheetCsv} from '../src/lib/csvExport.js';
import {entryNote,setEntryNoteRecord} from '../src/lib/entryNotes.js';
import {setEntryRecord,setTaskEntryRecord} from '../src/lib/projectOperations.js';
import {writeSessionRecord} from '../src/lib/idb.js';
import {FILE_UNRESPONSIVE_CODE,backupPayload,readHandle,workspaceSignature,writeHandle} from '../src/lib/backupService.js';

const test=(name,fn)=>{try{fn();console.log(`✓ ${name}`)}catch(error){console.error(`✗ ${name}`);throw error}};
const asyncTest=async(name,fn)=>{try{await fn();console.log(`✓ ${name}`)}catch(error){console.error(`✗ ${name}`);throw error}};
const baseProject={id:'p1',name:'Boundary project',isBillable:true,resourcedHours:8,monthlyResourcedHours:null,entries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[]};

test('strict time parsing accepts decimal and H:MM',()=>{assert.equal(parseHours('1:30').value,1.5);assert.equal(parseHours('7.6').value,7.6);assert.ok(parseHours('1:75').error);assert.ok(parseHours('-1').error)});
test('time parsing clears blanks and rejects more than a day',()=>{assert.equal(parseHours('  ').value,null);assert.ok(parseHours('24:01').error);assert.ok(parseHours('25').error);assert.equal(parseHours('0:15').value,.25)});
test('week shifting crosses year boundaries',()=>{assert.equal(shiftWeek('2025-12-29',1),'2026-01-05');assert.equal(weekKeyFor(new Date('2026-01-01T12:00:00')),'2025-12-29')});
test('monthly usage follows each actual entry date',()=>{const p={...baseProject,entries:{'2026-06-29':{0:2,2:3,4:1}}};assert.equal(monthlyLogged(p,'2026-06',{}),2);assert.equal(monthlyLogged(p,'2026-07',{}),4)});
test('monthly adjustments and remaining allowance are applied once',()=>{const p={...baseProject,monthlyResourcedHours:20,historicalMonthlyMonth:'2026-07',historicalMonthlyHours:3,entries:{'2026-07-13':{0:2,1:1}}};assert.equal(monthlyLogged(p,'2026-07',{}),6);assert.equal(monthlyAllowance(p,'2026-07-13',{}),17)});
test('leave reduces capacity and excludes logged time',()=>{const settings={visibleDays:[0,1,2],capacityByDay:[7.6,4,7.6,0,0,0,0],leaveWeeks:{'2026-07-13':[1]}};assert.equal(capacityFor('2026-07-13',settings),15.2);const p={...baseProject,entries:{'2026-07-13':{0:2,1:4}}};assert.equal(projectMetrics(p,'2026-07-13',settings.leaveWeeks).logged,2)});
test('weekly overrides and unlimited plans are deterministic',()=>{const p={...baseProject,weeklyOverrides:{'2026-07-13':3}};assert.equal(projectMetrics(p,'2026-07-13',{}).plan,3);assert.equal(projectMetrics({...p,resourcedHours:null,weeklyOverrides:{}},'2026-07-20',{}).status,'unlimited')});
test('allocation statuses cover under, at, over, and unlimited',()=>{assert.equal(projectMetrics({...baseProject,entries:{'2026-07-13':{0:2}}},'2026-07-13',{}).status,'under');assert.equal(projectMetrics({...baseProject,entries:{'2026-07-13':{0:8}}},'2026-07-13',{}).status,'at');assert.equal(projectMetrics({...baseProject,entries:{'2026-07-13':{0:9}}},'2026-07-13',{}).status,'over');assert.equal(projectMetrics({...baseProject,resourcedHours:null},'2026-07-13',{}).status,'unlimited')});
test('frontloading raises the receiving week and reduces the source week',()=>{const p={...baseProject,resourcedHours:5,frontloads:{'2026-07-13':3},entries:{'2026-07-13':{0:8}}},receiving=projectMetrics(p,'2026-07-13',{}),source=projectMetrics(p,'2026-07-20',{});assert.equal(receiving.frontloadedIn,3);assert.equal(receiving.weeklyAllowance,8);assert.equal(receiving.status,'at');assert.equal(source.frontloadedOut,3);assert.equal(source.weeklyAllowance,2)});
test('frontloading chains use each week’s net allowance',()=>{const p={...baseProject,resourcedHours:5,frontloads:{'2026-07-13':3,'2026-07-20':2}};assert.equal(projectMetrics(p,'2026-07-13',{}).weeklyAllowance,8);assert.equal(projectMetrics(p,'2026-07-20',{}).weeklyAllowance,4);assert.equal(projectMetrics(p,'2026-07-27',{}).weeklyAllowance,3);assert.equal(frontloadLimit(p,'2026-07-13'),7)});
test('weekly resourced hours use the net allowance after frontloading',()=>{const p={...baseProject,resourcedHours:12,frontloads:{'2026-07-06':4}};assert.equal(weeklyResourcedHours([p],'2026-07-13',{}),8)});
test('monthly allowance remains based on actual logged hours after frontloading',()=>{const p={...baseProject,resourcedHours:5,monthlyResourcedHours:6,frontloads:{'2026-07-13':3},entries:{'2026-07-13':{0:8}}},metrics=projectMetrics(p,'2026-07-13',{});assert.equal(monthlyLogged(p,'2026-07',{}),8);assert.equal(metrics.weeklyAllowance,8);assert.equal(metrics.effective,6);assert.equal(metrics.remaining,-2)});
test('frontload debt remains visible after a source plan is reduced',()=>{const p={...baseProject,resourcedHours:3,frontloads:{'2026-07-06':4}},metrics=projectMetrics(p,'2026-07-13',{});assert.equal(metrics.weeklyAllowance,-1);assert.equal(metrics.weeklyAvailable,0);assert.equal(metrics.status,'over');assert.equal(metrics.overDueToFrontloading,true)});
test('project scheduling and restoration rules are respected',()=>{assert.equal(isVisible({...baseProject,visibleOnwardsFrom:'2026-07-20'},'2026-07-13'),false);assert.equal(isVisible({...baseProject,hiddenWeeks:['2026-07-13']},'2026-07-13'),false);assert.equal(isVisible({...baseProject,archived:true},'2026-07-13'),false)});
test('legacy backups migrate without losing billability or entries',()=>{const migrated=migrateBackup({projects:[{name:'Legacy',isBillable:false,resourcedHours:4,entries:{'2026-06-08':{1:2}}}],settings:{visibleDays:[1,2,4]}});assert.equal(migrated.schemaVersion,3);assert.equal(migrated.projects[0].isBillable,false);assert.equal(migrated.projects[0].entries['2026-06-08'][1],2);assert.deepEqual(migrated.projects[0].frontloads,{});assert.deepEqual(migrated.settings.visibleDays,[1,2,4])});
test('original flat legacy task backups migrate entries and pinned rows',()=>{const migrated=migrateBackup({version:2,projects:[{id:'legacy-p',name:'Legacy Tasks',weeklyAllocation:6,tasks:[{id:'g',name:'General'},{id:'t1',name:'Discovery'}]}],entries:[{projectId:'legacy-p',taskId:'g',date:'2026-07-13',hours:1},{projectId:'legacy-p',taskId:'t1',date:'2026-07-14',hours:2.5}],weekRows:{'2026-07-13':['legacy-p::t1']}});const project=migrated.projects[0];assert.equal(project.resourcedHours,6);assert.equal(project.entries['2026-07-13'][0],1);assert.equal(project.taskEntries.t1['2026-07-13'][1],2.5);assert.deepEqual(project.taskRows['2026-07-13'],['t1']);assert.equal(projectMetrics(project,'2026-07-13',{}).logged,3.5)});
test('backup migration normalizes missing and malformed project fields',()=>{const migrated=migrateBackup({projects:[{name:undefined,entries:null,weeklyOverrides:[],frontloads:{'2026-07-13':2.555,'bad':4,'2026-07-14':3,'2026-07-20':-1},hiddenWeeks:'bad'}]});assert.equal(migrated.projects[0].name,'Untitled project 1');assert.deepEqual(migrated.projects[0].entries,{});assert.deepEqual(migrated.projects[0].weeklyOverrides,{});assert.deepEqual(migrated.projects[0].frontloads,{'2026-07-13':2.56});assert.deepEqual(migrated.projects[0].hiddenWeeks,[])});
const legacyBackupUrl=new URL('../Backups/TimeMaster.json',import.meta.url);
if(existsSync(legacyBackupUrl))test('provided legacy backup migrates every project',()=>{const raw=JSON.parse(readFileSync(legacyBackupUrl,'utf8'));const migrated=migrateBackup(raw);assert.equal(migrated.projects.length,10);assert.ok(migrated.projects.every(project=>project.id&&project.name&&project.entries));assert.ok(migrated.projects.some(project=>Object.keys(project.entries).length>0))});
test('backup payload carries schema, projects, settings, and timestamp',()=>{const payload=backupPayload([baseProject],{theme:'dark'});assert.equal(payload.schemaVersion,3);assert.equal(payload.projects[0].id,'p1');assert.equal(payload.settings.theme,'dark');assert.ok(!Number.isNaN(Date.parse(payload.exportedAt)))});
test('workspace signatures ignore export timestamps but retain data changes',()=>{const first=backupPayload([baseProject],{theme:'dark'}),second={...first,exportedAt:'2099-01-01T00:00:00.000Z'};assert.equal(workspaceSignature(first),workspaceSignature(second));assert.notEqual(workspaceSignature(first),workspaceSignature({...second,settings:{theme:'light'}}))});
test('project creation scopes set deterministic visibility',()=>{const fields={name:'New',hours:5,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'};const weekOnly=createProjectRecord(fields,'week','2026-07-13','new','now');assert.equal(weekOnly.weeklyOverrides['2026-07-13'],5);assert.equal(weekOnly.hiddenOnwardsFrom,'2026-07-20');const next=createProjectRecord(fields,'next-onwards','2026-07-13','new2','now');assert.equal(next.visibleOnwardsFrom,'2026-07-20')});
test('one-time projects are limited to their temporary weeks and may be unlimited',()=>{const fields={name:'Temporary',hours:null,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000',projectType:'one-time',durationWeeks:0,durationDays:1,remainderLimit:null};const project=createProjectRecord(fields,'onwards','2026-07-13','temp','now');assert.equal(project.projectType,'one-time');assert.equal(project.weeklyOverrides['2026-07-13'],null);assert.equal(project.hiddenOnwardsFrom,'2026-07-20');assert.equal(isVisible(project,'2026-07-13'),true);assert.equal(isVisible(project,'2026-07-20'),false);assert.equal(projectMetrics(project,'2026-07-13',{}).status,'unlimited')});
test('converting to temporary starts now and preserves past allocation history',()=>{const p={...baseProject,visibleOnwardsFrom:'2026-06-01',weeklyOverrides:{'2026-07-06':6,'2026-07-20':10}};const fields={name:p.name,hours:4,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000',projectType:'one-time',durationWeeks:1,durationDays:0,remainderLimit:null};const changed=editProjectRecord(p,fields,'onwards','2026-07-13');assert.equal(changed.visibleOnwardsFrom,'2026-07-13');assert.equal(changed.hiddenOnwardsFrom,'2026-07-20');assert.deepEqual(changed.weeklyOverrides,{'2026-07-06':6,'2026-07-13':4})});
test('converting a temporary project to standard clears its expiry and generated overrides',()=>{const p={...baseProject,projectType:'one-time',visibleOnwardsFrom:'2026-07-13',hiddenOnwardsFrom:'2026-07-20',resourcedHours:null,weeklyOverrides:{'2026-07-13':4}};const fields={name:p.name,hours:6,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000',projectType:'standard'};const changed=editProjectRecord(p,fields,'onwards','2026-07-13');assert.equal(changed.hiddenOnwardsFrom,null);assert.equal(changed.resourcedHours,6);assert.deepEqual(changed.weeklyOverrides,{});assert.equal(isVisible(changed,'2026-07-20'),true)});
test('this-week edits preserve base and other overrides',()=>{const p={...baseProject,weeklyOverrides:{'2026-07-06':6,'2026-07-20':10}};const changed=editProjectRecord(p,{name:p.name,hours:3,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'},'week','2026-07-13');assert.equal(changed.resourcedHours,8);assert.deepEqual(changed.weeklyOverrides,{'2026-07-06':6,'2026-07-13':3,'2026-07-20':10})});
test('onwards edits preserve known past plans and replace future plans',()=>{const p={...baseProject,entries:{'2026-07-06':{0:1},'2026-07-20':{0:1}},weeklyOverrides:{'2026-07-20':10}};const changed=editProjectRecord(p,{name:p.name,hours:4,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'},'onwards','2026-07-13');assert.equal(changed.resourcedHours,4);assert.equal(changed.weeklyOverrides['2026-07-06'],8);assert.equal(changed.weeklyOverrides['2026-07-20'],undefined);assert.equal(weeklyPlan(changed,'2026-07-20'),4)});
test('monthly allocation respects the selected edit timeframe',()=>{const p={...baseProject,monthlyResourcedHours:10,entries:{'2026-07-06':{0:1},'2026-07-20':{0:1}}},fields={name:p.name,hours:8,isBillable:true,monthly:15.6,historical:0,client:'',code:'',status:'active',color:'#000'};const onwards=editProjectRecord(p,fields,'onwards','2026-07-13');assert.equal(monthlyPlan(onwards,'2026-07-06'),10);assert.equal(monthlyPlan(onwards,'2026-07-13'),15.6);assert.equal(monthlyPlan(onwards,'2026-07-20'),15.6);const oneWeek=editProjectRecord(p,fields,'week','2026-07-13');assert.equal(monthlyPlan(oneWeek,'2026-07-06'),10);assert.equal(monthlyPlan(oneWeek,'2026-07-13'),15.6);assert.equal(monthlyPlan(oneWeek,'2026-07-20'),10)});
test('onwards edits preserve task-only historical weeks',()=>{const p={...baseProject,taskEntries:{t1:{'2026-07-06':{0:2}}}};const changed=editProjectRecord(p,{name:p.name,hours:4,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'},'onwards','2026-07-13');assert.equal(changed.weeklyOverrides['2026-07-06'],8)});
test('onwards edits retain frontloads and preserve their historical plans',()=>{const p={...baseProject,frontloads:{'2026-07-06':3}};const changed=editProjectRecord(p,{name:p.name,hours:4,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'},'onwards','2026-07-13');assert.equal(changed.frontloads['2026-07-06'],3);assert.equal(weeklyPlan(changed,'2026-07-06'),8)});
test('retrospective edits change only known prior weeks',()=>{const p={...baseProject,entries:{'2026-07-06':{0:1},'2026-07-13':{0:1}},weeklyOverrides:{'2026-07-20':10}};const changed=editProjectRecord(p,{name:p.name,hours:2,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'},'retro','2026-07-13');assert.equal(changed.weeklyOverrides['2026-07-06'],2);assert.equal(changed.weeklyOverrides['2026-07-20'],10);assert.equal(changed.resourcedHours,8)});
test('entire-project edits clear week-specific allocation overrides',()=>{const p={...baseProject,weeklyOverrides:{'2026-07-13':3}};const changed=editProjectRecord(p,{name:p.name,hours:6,isBillable:false,monthly:20,historical:1,client:'Client',code:'C1',status:'on-hold',color:'#123'},'project','2026-07-13');assert.equal(changed.resourcedHours,6);assert.deepEqual(changed.weeklyOverrides,{});assert.equal(changed.isBillable,false);assert.equal(changed.status,'on-hold')});
test('existing archived projects restore without duplication',()=>{const p={...baseProject,archived:true,hiddenOnwardsFrom:'2026-07-06',hiddenWeeks:['2026-07-13']};const fields={name:p.name,hours:7,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000'};const restored=restoreProjectRecord(p,fields,'onwards','2026-07-13');assert.equal(restored.archived,false);assert.equal(restored.hiddenOnwardsFrom,null);assert.equal(restored.visibleOnwardsFrom,'2026-07-13');assert.equal(restored.resourcedHours,7)});
test('managed project validation rejects blank, negative, and duplicate values',()=>{const projects=[baseProject,{...baseProject,id:'p2',name:'Other'}];assert.ok(validateManagedProject(projects,'p1','  ',4).error);assert.ok(validateManagedProject(projects,'p1','Valid',-1).error);assert.ok(validateManagedProject(projects,'p1','other',4).error);assert.deepEqual(validateManagedProject(projects,'p1',' Renamed ','6.5'),{name:'Renamed',hours:6.5})});
test('full project validation accepts zero and unlimited allocations',()=>{assert.deepEqual(validateProjectDraft({name:'Zero',unlimited:false,hours:'0',monthlyHours:'0',historicalMonthly:'0'}),{});assert.deepEqual(validateProjectDraft({name:'Unlimited',unlimited:true,hours:'',monthlyHours:'',historicalMonthly:''}),{});assert.ok(validateProjectDraft({name:'Bad',unlimited:false,hours:'-1',monthlyHours:'',historicalMonthly:''}).hours)});
test('one-time project validation requires whole, valid duration values',()=>{assert.ok(validateProjectDraft({name:'Bad',unlimited:true,hours:'',monthlyHours:'',historicalMonthly:'',projectType:'one-time',durationWeeks:-1,durationDays:1}).duration);assert.ok(validateProjectDraft({name:'Bad',unlimited:true,hours:'',monthlyHours:'',historicalMonthly:'',projectType:'one-time',durationWeeks:1.5,durationDays:0}).duration);assert.ok(validateProjectDraft({name:'Bad',unlimited:true,hours:'',monthlyHours:'',historicalMonthly:'',projectType:'one-time',durationWeeks:1,durationDays:7}).duration);assert.deepEqual(validateProjectDraft({name:'Good',unlimited:true,hours:'',monthlyHours:'',historicalMonthly:'',projectType:'one-time',durationWeeks:0,durationDays:1}),{})});
test('CSV helpers parse quoting, hour-minute values, and format markers',()=>{assert.deepEqual(parseCSVLine('"A, B","He said ""yes""",3'),['A, B','He said "yes"','3']);assert.equal(parseHoursMins('1:30'),1.5);assert.equal(detectFormat('\ufeffTimeCode,Mon 13 Jan,Total Logged Hours'),'timesheet');assert.equal(detectFormat('Project Name,Resourced Hours'),'resourcing')});
test('timesheet CSV export is chronological, quoted, and task-compatible',()=>{const csv=buildTimesheetCsv([{...baseProject,name:'Alpha, Project',client:'Client "A"',code:'A1',entries:{'2026-07-13':{2:1.5,0:2}},tasks:[{id:'general',name:'General'},{id:'t1',name:'Discovery'}],taskEntries:{t1:{'2026-07-13':{1:3}}}}]);const lines=csv.split('\r\n');assert.equal(lines[0],'Date,Day,Project,Client,Code,Task,Hours,Notes');assert.equal(lines[1],'2026-07-13,Mon,"Alpha, Project","Client ""A""",A1,General,2,');assert.equal(lines[2],'2026-07-14,Tue,"Alpha, Project","Client ""A""",A1,Discovery,3,');assert.equal(lines[3],'2026-07-15,Wed,"Alpha, Project","Client ""A""",A1,General,1.5,')});
test('task time contributes to weekly and monthly totals',()=>{const project={...baseProject,entries:{'2026-07-13':{0:1}},tasks:[{id:'general',name:'General'},{id:'t1',name:'Delivery'}],taskEntries:{t1:{'2026-07-13':{1:2,2:3}}}};assert.equal(projectMetrics(project,'2026-07-13',{}).logged,6);assert.equal(monthlyLogged(project,'2026-07',{}),6)});
test('orphaned task time is not added to visible timesheet totals',()=>{const project={...baseProject,entries:{'2026-07-13':{0:.25}},tasks:[{id:'general',name:'General'}],taskEntries:{deletedTask:{'2026-07-13':{0:6}}}};assert.equal(projectMetrics(project,'2026-07-13',{}).logged,.25);assert.equal(monthlyLogged(project,'2026-07',{}),.25)});
test('removing a project task prunes its time and pinned rows',()=>{const project={...baseProject,tasks:[{id:'general',name:'General'},{id:'t1',name:'Old task'}],taskEntries:{t1:{'2026-07-13':{0:2}}},taskRows:{'2026-07-13':['t1']}};const fields={name:project.name,hours:8,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000',tasks:[{id:'general',name:'General'}]};const changed=editProjectRecord(project,fields,'project','2026-07-13');assert.deepEqual(changed.taskEntries,{});assert.deepEqual(changed.taskRows['2026-07-13'],[])});
test('task lines pin once and remove only the selected week',()=>{const project={...baseProject,taskRows:{'2026-07-13':['t1']},taskEntries:{t1:{'2026-07-13':{0:2},'2026-07-20':{0:3}}}};const pinned=pinTaskLineRecord(project,'t1','2026-07-13');assert.deepEqual(pinned.taskRows['2026-07-13'],['t1']);const removed=removeTaskLineRecord(pinned,'t1','2026-07-13');assert.deepEqual(removed.taskRows['2026-07-13'],[]);assert.equal(removed.taskEntries.t1['2026-07-13'],undefined);assert.equal(removed.taskEntries.t1['2026-07-20'][0],3)});
test('phase lines and addable phases hide phases already on the week',()=>{const project={...baseProject,tasks:[{id:'general',name:'General'},{id:'t2',name:'Build'},{id:'t1',name:'Design'},{id:'t3',name:'general'}],taskRows:{'2026-07-13':['t2']},taskEntries:{}};assert.deepEqual(taskLinesFor(project,'2026-07-13').map(task=>task.id),['t2']);assert.deepEqual(addablePhasesFor(project,'2026-07-13').map(task=>task.id),['t1']);assert.deepEqual(addablePhasesFor({...project,taskRows:{'2026-07-13':['t2','t1']}},'2026-07-13'),[]);assert.deepEqual(addablePhasesFor(project,'2026-07-20').map(task=>task.id),['t2','t1']);assert.deepEqual(taskLinesFor({...project,taskRows:{},taskEntries:{t1:{'2026-07-13':{0:1}}}},'2026-07-13').map(task=>task.id),['t1'])});
test('General is recognized by reserved ID or case-insensitive name', () => {
  const byId = { id: 'general', name: 'Unassigned' };
  const byName = { id: 'legacy-general', name: 'gEnErAl' };
  const design = { id: 'design', name: 'Design' };
  const build = { id: 'build', name: 'Build' };
  const project = { tasks: [byId, design, byName, build] };
  assert.equal(isGeneralTask(byId), true);
  assert.equal(isGeneralTask(byName), true);
  assert.equal(isGeneralTask(design), false);
  assert.deepEqual(phasesOf(project), [design, build]);
  assert.equal(hasPhases(project), true);
  assert.equal(hasPhases({ tasks: [byId, byName] }), false);
  assert.equal(hasPhases({}), false);
  assert.deepEqual(phasesOf({}), []);
});

test('phase lines combine pinned and logged tasks in phase order for the selected week', () => {
  const week = '2026-07-13';
  const project = {
    tasks: [
      { id: 'design', name: 'Design' },
      { id: 'build', name: 'Build' },
      { id: 'review', name: 'Review' },
      { id: 'general', name: 'General' },
      { id: 'legacy-general', name: 'GENERAL' },
    ],
    taskRows: { [week]: ['design', 'design', 'general', 'missing'] },
    taskEntries: {
      build: { [week]: { 0: 2 } },
      review: { [week]: { 0: 0 }, '2026-07-20': { 1: 1 } },
      'legacy-general': { [week]: { 0: 3 } },
      missing: { [week]: { 0: 4 } },
    },
  };
  assert.deepEqual(taskLinesFor(project, week).map(({ id }) => id), ['design', 'build']);
  assert.deepEqual(taskLinesFor(project, '2026-07-20').map(({ id }) => id), ['review']);
  assert.deepEqual(taskLinesFor({}, week), []);
});

test('project groups preserve project order and sort status, client and billability groups', () => {
  const projects = [
    { id: 'closed', status: 'closed', client: ' Beta ', isBillable: false },
    { id: 'default', client: 'alpha' },
    { id: 'held', status: 'on-hold', client: 'BETA', isBillable: false },
    { id: 'active', status: 'active', isBillable: true },
  ];
  const grouped = (category) => categoriseProjects(projects, category).map(
    ({ label, projects: members }) => [label, members.map(({ id }) => id)],
  );
  assert.deepEqual(grouped('none'), [['All projects', projects.map(({ id }) => id)]]);
  assert.deepEqual(grouped('status'), [
    ['Active', ['default', 'active']],
    ['On hold', ['held']],
    ['Closed', ['closed']],
  ]);
  assert.deepEqual(grouped('client'), [
    ['alpha', ['default']],
    ['Beta', ['closed', 'held']],
    ['No client', ['active']],
  ]);
  assert.deepEqual(grouped('billability'), [
    ['Billable', ['default', 'active']],
    ['Non-billable', ['closed', 'held']],
  ]);
});

test('usage groups follow the selected week and leave', () => {
  const week = '2026-07-13';
  const projects = [
    { ...baseProject, id: 'unlimited', resourcedHours: null },
    { ...baseProject, id: 'under', entries: { [week]: { 0: 4 } } },
    { ...baseProject, id: 'at', entries: { [week]: { 1: 8 } } },
    { ...baseProject, id: 'over', entries: { [week]: { 0: 10 } } },
  ];
  const groups = (leaveWeeks) => categoriseProjects(projects, 'usage', week, leaveWeeks)
    .map(({ key, label, projects: members }) => [key, label, members.map(({ id }) => id)]);
  assert.deepEqual(groups({}), [
    ['over', 'Over allocation', ['over']],
    ['at', 'At allocation', ['at']],
    ['under', 'Allowance left', ['under']],
    ['unlimited', 'Unlimited', ['unlimited']],
  ]);
  assert.deepEqual(groups({ [week]: [0] }), [
    ['at', 'At allocation', ['at']],
    ['under', 'Allowance left', ['under', 'over']],
    ['unlimited', 'Unlimited', ['unlimited']],
  ]);
});

test('representative resourcing CSV parses allocations and dates',()=>{const text='Project Name,13 Jul M,14 Jul T,15 Jul W,16 Jul T,17 Jul F\n123 Project Alpha,2,3,0,1,0';const parsed=parseCSV(text);assert.equal(parsed.format,'resourcing');assert.ok(parsed.weekKey);assert.equal(parsed.projects[0].resourcedHours,6);assert.ok(Object.keys(parsed.projects[0].dailyHours).length>0)});
test('representative timesheet copy parses daily logged entries',()=>{const text='TimeCode,Task,M13 Jul,T14 Jul,W15 Jul,T16 Jul,F17 Jul,Total Logged Hours\nProject Alpha,,,,,,,\n,Delivery,1:00,2:00,,,,3:00';const parsed=parseCSV(text);assert.equal(parsed.format,'timesheet');assert.ok(parsed.weekKey);assert.ok(parsed.projects.length>0);assert.ok(Object.keys(parsed.projects[0].dailyHours).length>0)});
await asyncTest('file writes fail instead of hanging when the browser never answers',async()=>{const never=()=>new Promise(()=>{});const handle={name:'TimeMaster.json',queryPermission:never,requestPermission:never,getFile:never,createWritable:never};await assert.rejects(writeHandle(handle,backupPayload([],{}),{timeoutMs:20,permissionTimeoutMs:20}),error=>error.code===FILE_UNRESPONSIVE_CODE&&error.message.includes('TimeMaster.json'));await assert.rejects(readHandle(handle,20),error=>error.code===FILE_UNRESPONSIVE_CODE)});
await asyncTest('a stalled write is aborted and reported',async()=>{let aborted=false;const handle={name:'TimeMaster.json',queryPermission:async()=>'granted',getFile:async()=>({lastModified:1,size:2,text:async()=>'{}'}),createWritable:async()=>({write:()=>new Promise(()=>{}),close:async()=>{},abort:async()=>{aborted=true}})};await assert.rejects(writeHandle(handle,backupPayload([],{}),{timeoutMs:20}),error=>error.code===FILE_UNRESPONSIVE_CODE);await new Promise(r=>setTimeout(r,0));assert.equal(aborted,true)});
await asyncTest('browser copy is kept when a stale file handle cannot be stored',async()=>{const handle={name:'TimeMaster.json'},writes=[];const put=async record=>{writes.push(record);if(record.fileHandle)throw new DOMException('Failed to write blobs','DataError')};const result=await writeSessionRecord(put,{fileHandle:handle,weekKey:'2026-07-13',data:{projects:[]}});assert.equal(result.handleStored,false);assert.equal(writes.length,2);assert.equal(writes[1].fileHandle,null);assert.deepEqual(writes[1].data,{projects:[]});assert.equal((await writeSessionRecord(async()=>{},{fileHandle:handle})).handleStored,true);await assert.rejects(writeSessionRecord(async()=>{throw new Error('quota')},{fileHandle:null}),/quota/)});
test('final HTML is bundled and offline',()=>{const html=readFileSync(new URL('../timemaster-redesigned.html',import.meta.url),'utf8');assert.ok(html.includes('createRoot'));assert.ok(!html.includes('/src/main.jsx'));assert.ok(!html.includes('fonts.googleapis.com'))});

test('entry notes are stored per slot, trimmed, and cleared with their hours',()=>{const w='2026-07-13';let p=setEntryNoteRecord({...baseProject},null,w,0,'  Client call  ');assert.equal(entryNote(p,null,w,0),'Client call');assert.equal(entryNote(p,'general',w,0),'Client call');p=setEntryNoteRecord(p,'t1',w,1,'Wireframes');assert.equal(entryNote(p,'t1',w,1),'Wireframes');assert.equal(entryNote(p,'t1',w,0),'');p=setEntryRecord({...p,entries:{[w]:{0:2}}},w,0,null);assert.equal(entryNote(p,null,w,0),'');p=setTaskEntryRecord({...p,taskEntries:{t1:{[w]:{1:3}}}},'t1',w,1,null);assert.deepEqual(p.notes,{});const kept=setEntryRecord(setEntryNoteRecord(p,null,w,2,'Keep'),w,2,4);assert.equal(entryNote(kept,null,w,2),'Keep')});
test('removing a task line or phase drops its notes',()=>{const w='2026-07-13';const project={...baseProject,tasks:[{id:'general',name:'General'},{id:'t1',name:'Old'}],taskRows:{[w]:['t1']},taskEntries:{t1:{[w]:{0:2}}},notes:{t1:{[w]:{0:'gone'},'2026-07-20':{0:'stays'}},general:{[w]:{1:'kept'}}}};const removed=removeTaskLineRecord(project,'t1',w);assert.equal(entryNote(removed,'t1',w,0),'');assert.equal(entryNote(removed,'t1','2026-07-20',0),'stays');const edited=editProjectRecord(project,{name:project.name,hours:8,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000',tasks:[{id:'general',name:'General'}]},'project',w);assert.deepEqual(Object.keys(edited.notes),['general'])});
test('timesheet CSV export includes entry notes',()=>{const csv=buildTimesheetCsv([{...baseProject,entries:{'2026-07-13':{0:2}},tasks:[{id:'general',name:'General'}],notes:{general:{'2026-07-13':{0:'Fixed "login", deployed'}}}}]);assert.equal(csv.split('\r\n')[1],'2026-07-13,Mon,Boundary project,,,General,2,"Fixed ""login"", deployed"')});

console.log('All regression tests passed.');
{
const {parseQuickEntry,quickEntryExamples,resolveQuickEntry}=await import('../src/lib/quickEntry.js');
const qWeek='2026-11-23';
const qProjects=[{id:'acme',name:'Acme Rollout',client:'Acme',entries:{[qWeek]:{0:2}}},{id:'audit',name:'Audit',entries:{}},{id:'docs',name:'Docs',tasks:[{id:'general',name:'General'},{id:'qrg',name:'Quick Reference Guides'},{id:'trn',name:'Training'}],taskEntries:{},taskRows:{}}];
const qCtx={projects:qProjects,week:qWeek,days:[0,1,2,3,4],leave:[],todayIndex:1,capacityByDay:[7.6,7.6,7.6,7.6,7.6,0,0]};
test('quick entry parses amounts, days, notes and verbs',()=>{const a=parseQuickEntry('3h QRGs tue');assert.equal(a.hours,3);assert.deepEqual(a.days,[1]);assert.deepEqual(a.terms,['qrgs']);assert.equal(a.kind,'add');const b=parseQuickEntry('=1:30 acme mon-wed "kickoff prep"');assert.equal(b.kind,'set');assert.equal(b.hours,1.5);assert.deepEqual(b.days,[0,1,2]);assert.equal(b.note,'kickoff prep');assert.equal(parseQuickEntry('45m audit').hours,.75);assert.equal(parseQuickEntry('fill rest of today on acme').kind,'fill');assert.equal(parseQuickEntry('fill rest of today on acme').days,'today');assert.ok(parseQuickEntry('acme tue').error);assert.ok(parseQuickEntry('3h').error);assert.ok(parseQuickEntry('').empty)});
test('quick entry resolves phases by initials and adds to existing hours',()=>{const r=resolveQuickEntry(parseQuickEntry('3h QRGs tue'),qCtx);assert.equal(r.ops.length,1);assert.deepEqual([r.ops[0].projectId,r.ops[0].taskId,r.ops[0].day,r.ops[0].value],['docs','qrg',1,3]);const add=resolveQuickEntry(parseQuickEntry('1.5 acme mon'),qCtx);assert.equal(add.ops[0].value,3.5);const set=resolveQuickEntry(parseQuickEntry('=1 acme mon'),qCtx);assert.equal(set.ops[0].value,1)});
test('quick entry fill tops a day up to capacity and defaults to today',()=>{const f=resolveQuickEntry(parseQuickEntry('fill audit mon'),qCtx);assert.equal(f.ops[0].value,5.6);const t=resolveQuickEntry(parseQuickEntry('fill audit'),qCtx);assert.equal(t.ops[0].day,1);assert.equal(t.ops[0].value,7.6);const full={...qCtx,projects:[{...qProjects[0],entries:{[qWeek]:{0:7.6}}},qProjects[1]]};assert.ok(resolveQuickEntry(parseQuickEntry('fill audit mon'),full).error)});
test('quick entry reports ambiguity, leave and unknown names',()=>{assert.match(resolveQuickEntry(parseQuickEntry('2h docs'),qCtx).error,/phases/);assert.match(resolveQuickEntry(parseQuickEntry('2h zebra'),qCtx).error,/No project/);assert.match(resolveQuickEntry(parseQuickEntry('2h acme mon'),{...qCtx,leave:[0]}).error,/leave/);assert.match(resolveQuickEntry(parseQuickEntry('2h acme sat'),qCtx).error,/not shown/);const two={...qCtx,projects:[{id:'a',name:'Alpha One'},{id:'b',name:'Alpha Two'}]};assert.match(resolveQuickEntry(parseQuickEntry('2h alpha'),two).error,/matches/)});
test('quick entry clear removes hours',()=>{const c=resolveQuickEntry(parseQuickEntry('clear acme mon'),qCtx);assert.equal(c.ops[0].value,null)});
test('quick entry rejects backwards day ranges with a clear message',()=>{assert.match(parseQuickEntry('2h acme wed-mon').error,/forwards/);assert.deepEqual(parseQuickEntry('2h acme mon-wed').days,[0,1,2])});
test('quick entry examples name real, unambiguous projects and phases',()=>{const ex=quickEntryExamples(qCtx);assert.ok(ex.length>=2);for(const text of ex){const r=resolveQuickEntry(parseQuickEntry(text),{...qCtx,todayIndex:null});assert.ok(!/matches|No project|phases/.test(r.error||''),`${text}: ${r.error}`)}assert.deepEqual(quickEntryExamples({...qCtx,projects:[]}),[]);const onLeave=quickEntryExamples({...qCtx,leave:[2]});assert.ok(onLeave.some((t)=>t.includes('mon,tue,thu')));for(const text of onLeave)assert.ok(!/leave/.test(resolveQuickEntry(parseQuickEntry(text),{...qCtx,leave:[2],todayIndex:null}).error||''),text)});
}
{
const {weekIsComplete}=await import('../src/lib/weekGoal.js');
test('week goal needs full capacity and 80% billable',()=>{assert.equal(weekIsComplete({capacity:38,logged:38,billable:30.4}),true);assert.equal(weekIsComplete({capacity:38,logged:37,billable:37}),false);assert.equal(weekIsComplete({capacity:38,logged:38,billable:30}),false);assert.equal(weekIsComplete({capacity:0,logged:0,billable:0}),false)});
}
{
const B=await import('../src/lib/budget.js');
const N=await import('../src/lib/entryNotes.js');
const ops=await import('../src/lib/projectOperations.js');
const W='2026-07-13',W2='2026-07-20',W3='2026-07-27';
const fin=(extra={})=>({id:'f1',name:'Finance',resourcedHours:10,monthlyResourcedHours:null,entries:{},taskEntries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[],tasks:[{id:'general',name:'General'},{id:'t1',name:'Training'},{id:'t2',name:'Build'}],hiddenOnwardsFrom:W3,...extra});
const rate=(r)=>({hourlyRate:r,leaveWeeks:{}});
const freeze=(o)=>{Object.freeze(o);for(const v of Object.values(o))if(v&&typeof v==='object'&&!Object.isFrozen(v))freeze(v);return o};
test('money parsing accepts dollars, commas and cents and rejects bad input',()=>{assert.deepEqual(B.parseMoney(''),{value:null});assert.deepEqual(B.parseMoney('  '),{value:null});assert.equal(B.parseMoney('$4,000').value,4000);assert.equal(B.parseMoney('A$ 1,250.5').value,1250.5);assert.equal(B.parseMoney('.75').value,.75);assert.equal(B.parseMoney('0').value,0);assert.match(B.parseMoney('-5').error,/negative/);assert.ok(B.parseMoney('abc').error);assert.ok(B.parseMoney('1.234').error);assert.ok(B.parseMoney('1e5').error);assert.ok(B.parseMoney('NaN').error);assert.ok(B.parseMoney(Number.NaN).error);assert.ok(B.parseMoney('2000000000').error);assert.equal(B.parseMoney(12.345).value,12.35)});
test('hourly rate validation allows blank and zero but not negatives, and a zero rate means no rate',()=>{assert.equal(B.parseRate('').value,null);assert.equal(B.parseRate('0').value,0);assert.equal(B.parseRate('185.50').value,185.5);assert.match(B.parseRate('-1').error,/Hourly rate/);assert.ok(B.parseRate('150/h').error);assert.ok(B.parseRate('200000').error);assert.equal(B.hourlyRateOf({hourlyRate:'abc'}),null);assert.equal(B.hourlyRateOf({}),null);assert.equal(B.hourlyRateOf({hourlyRate:0}),null);assert.equal(B.projectRateOf({hourlyRate:0},{hourlyRate:150}),150)});
test('money formats as AUD and rounds to cents without float drift',()=>{assert.equal(B.formatMoney(4000),'$4,000');assert.equal(B.formatMoney(4000.5),'$4,000.50');assert.equal(B.formatMoney(-12.5),'−$12.50');assert.equal(B.formatMoney(null),'—');assert.equal(B.toCents(0.1+0.2),30);assert.equal(B.toCents(1.005),101);const p=fin({entries:{[W]:{0:0.1,1:0.2,2:0.1}}});assert.equal(B.projectFinance(p,rate(33.33),W).spent,13.33)});
test('cost is hours times rate across General and phases, ignoring orphaned phase time',()=>{const p=fin({budget:10000,entries:{[W]:{0:2}},taskEntries:{t1:{[W]:{1:3}},gone:{[W]:{2:9}}}});const f=B.projectFinance(p,rate(150),W);assert.equal(f.hours,5);assert.equal(f.spent,750);assert.equal(f.remaining,9250);assert.equal(f.pct,.075)});
test('no rate, zero rate, no budget and zero budget are handled',()=>{const p=fin({budget:1000,entries:{[W]:{0:2}}});const noRate=B.projectFinance(p,{},W);assert.equal(noRate.spent,0);assert.equal(noRate.status.level,'none');assert.equal(noRate.status.label,'No rate');const zeroRate=B.projectFinance(p,rate(0),W);assert.equal(zeroRate.spent,0);assert.equal(zeroRate.hasRate,false);assert.equal(zeroRate.status.label,'No rate');const noBudget=B.projectFinance({...p,budget:null},rate(100),W);assert.equal(noBudget.status.label,'No budget');assert.equal(noBudget.remaining,null);assert.equal(noBudget.pct,null);assert.equal(B.projectFinance({...p,budget:0,entries:{}},rate(100),W).status.level,'near');const zeroSpent=B.projectFinance({...p,budget:0},rate(100),W);assert.equal(zeroSpent.status.level,'over');assert.equal(zeroSpent.remaining,-200)});
test('status scale runs green, amber, red at and over budget',()=>{const s=(spent,budget=1000)=>B.budgetStatus({hasRate:true,budgetCents:budget*100,spentCents:spent*100});assert.equal(s(100).tone,'green');assert.equal(s(799).level,'under');assert.equal(s(800).level,'near');assert.equal(s(800).tone,'amber');assert.equal(s(1000).level,'at');assert.equal(s(1000).tone,'red');assert.equal(s(1000.01).level,'over');assert.match(s(1200).message,/\$200 over/)});
test('resourcing over the budget is yellow, never outranking logged overspend',()=>{const plan=B.budgetStatus({hasRate:true,budgetCents:100000,spentCents:10000,forecastCents:150000});assert.equal(plan.level,'resourcing');assert.equal(plan.tone,'yellow');assert.equal(plan.message,'Plan goes $500 over budget.');const over=B.budgetStatus({hasRate:true,budgetCents:100000,spentCents:110000,forecastCents:150000});assert.equal(over.tone,'red');assert.equal(over.flags.resourcingOver,true);const near=B.budgetStatus({hasRate:true,budgetCents:100000,spentCents:80000,forecastCents:150000});assert.equal(near.level,'near');assert.equal(near.flags.resourcingOver,true)});
test('high burn warns and a burn that exhausts the budget this week is red',()=>{const soon=B.budgetStatus({hasRate:true,budgetCents:100000,spentCents:50000,burnCents:60000});assert.equal(soon.level,'soon');assert.equal(soon.tone,'red');const hot=B.budgetStatus({hasRate:true,budgetCents:1000000,spentCents:100000,burnCents:30000,planWeekCents:20000});assert.equal(hot.flags.highBurn,true);assert.equal(hot.tone,'green');const p=fin({budget:20000,resourcedHours:5,entries:{[W]:{0:8,1:8,2:8}}});assert.match(B.projectFinance(p,rate(100),W).warning,/faster than planned/)});
test('forecast uses the resourced plan for the remaining weeks',()=>{const p=fin({budget:5000,entries:{[W]:{0:4}}});const f=B.projectFinance(p,rate(100),W);assert.equal(f.forecast.weeks,2);assert.equal(f.forecast.hours,16);assert.equal(f.forecast.remainingCost,1600);assert.equal(f.forecast.total,2000);assert.equal(f.forecast.overBy,0);const tight=B.projectFinance({...p,budget:1500},rate(100),W);assert.equal(tight.forecast.overBy,500);assert.equal(tight.status.level,'resourcing')});
test('frontloaded hours are logged once and not double counted in the forecast',()=>{const p=fin({budget:5000,resourcedHours:5,frontloads:{[W]:3},entries:{[W]:{0:8}}});const f=B.projectFinance(p,rate(100),W);assert.equal(f.hours,8);assert.equal(f.spent,800);assert.equal(f.forecast.hours,2);assert.equal(f.forecast.total,1000)});
test('leave days are excluded from cost but reported',()=>{const p=fin({budget:1000,entries:{[W]:{0:2,1:3}}});const f=B.projectFinance(p,{hourlyRate:100,leaveWeeks:{[W]:[1]}},W);assert.equal(f.spent,200);assert.equal(f.leaveHours,3);const rows=B.weekCostRows(p,{hourlyRate:100,leaveWeeks:{[W]:[1]}},W);assert.equal(rows[0].cost,200);assert.equal(rows[0].days[1].onLeave,true);assert.equal(rows[0].days[1].cost,0)});
test('archived, closed and hidden weeks drop out of the forecast but keep their spend',()=>{const p=fin({budget:1000,entries:{[W]:{0:2}}});assert.equal(B.projectFinance({...p,archived:true},rate(100),W).forecast.hours,0);assert.equal(B.projectFinance({...p,archived:true},rate(100),W).spent,200);assert.equal(B.projectFinance({...p,status:'closed'},rate(100),W).forecast.hours,0);assert.equal(B.projectFinance({...p,hiddenWeeks:[W2]},rate(100),W).forecast.hours,8);const o=B.financialsOverview([p,{...p,id:'f2',archived:true}],rate(100),W);assert.equal(o.projects.length,1);assert.equal(B.financialsOverview([p,{...p,id:'f2',archived:true}],rate(100),W,{includeArchived:true}).projects.length,2)});
test('open-ended projects forecast over a rolling horizon',()=>{const f=B.projectFinance(fin({hiddenOnwardsFrom:null,budget:100000}),rate(100),W);assert.equal(f.forecast.openEnded,true);assert.equal(f.forecast.weeks,B.FORECAST_HORIZON_WEEKS);const unlimited=B.projectFinance(fin({resourcedHours:null,budget:1000}),rate(100),W);assert.equal(unlimited.forecast.planKnown,false);assert.equal(unlimited.forecast.overBy,null)});
test('a project budget needs a look when your usage is 80%+ of it, used up or the plan goes over',()=>{assert.equal(B.BUDGET_NEAR,0.8);assert.equal(B.committedWorkLeft,undefined);const costed=B.projectFinance(fin({budget:100000,activities:[{id:'a',name:'Report',amount:90000}],entries:{[W]:{0:10}}}),rate(100),W);assert.equal(B.budgetLow(costed),null);const near=B.budgetLow(B.projectFinance(fin({budget:1000,entries:{[W]:{0:8}}}),rate(100),W));assert.equal(near.reason,'near');assert.equal(near.tone,'amber');assert.equal(near.left,200);assert.notEqual(B.budgetLow(B.projectFinance(fin({resourcedHours:null,budget:1000,entries:{[W]:{0:7.9}}}),rate(100),W))?.reason,'near');assert.equal(B.budgetLow(B.projectFinance(fin({budget:1000,entries:{[W]:{0:11}}}),rate(100),W)).reason,'over');assert.equal(B.budgetLow(B.projectFinance(fin({budget:1500,entries:{[W]:{0:1}}}),rate(100),W)).reason,'plan');assert.equal(B.budgetLow(B.projectFinance(fin({budget:100000,entries:{[W]:{0:1}}}),rate(100),W)),null);assert.equal(B.budgetLow(B.projectFinance(fin({budget:1000,entries:{[W]:{0:9}}}),{},W)),null);assert.equal(B.budgetLow(B.projectFinance(fin({entries:{[W]:{0:9}}}),rate(100),W)),null)});
test('days come from cost at the project rate, so dollar history counts too',()=>{const p=fin({budget:100000,phaseBudgets:{t1:5000},activities:[{id:'a',name:'Report',amount:9000}],entries:{[W]:{0:7.5}},notes:{general:{[W]:{0:'report'}}},taskEntries:{t1:{[W]:{1:15}}},historicalUsage:[{id:'h',unit:'money',total:1500,phases:{t1:1500},activities:{a:1500}}]});const s={hourlyRate:100,leaveWeeks:{},capacityByDay:[7.5,7.5,7.5,7.5,7.5,0,0]};const f=B.projectFinance(p,s,W);assert.equal(f.perDay,7.5);assert.equal(f.hours,22.5);assert.equal(f.days,5);assert.equal(f.phases.find(x=>x.id==='t1').days,4);assert.equal(f.phases.find(x=>x.id==='general').days,1);assert.equal(f.activities[0].days,3);const g=B.projectFinance(p,{hourlyRate:100,leaveWeeks:{}},W);assert.equal(g.perDay,B.DEFAULT_HOURS_PER_DAY);assert.equal(g.days,Math.round(3750/100/7.6*100)/100);const norate=B.projectFinance(p,{leaveWeeks:{},capacityByDay:[7.5,7.5,7.5,7.5,7.5]},W);assert.equal(norate.days,3)});
test('days read to one decimal and costing overages match the card',()=>{assert.equal(B.formatDays(1),'1 day');assert.equal(B.formatDays(15.789),'15.8 days');assert.equal(B.formatDays(0),'0 days');assert.equal(B.formatDays(2.04),'2 days');const p=fin({budget:100000,activities:[{id:'a',name:'Report',amount:500},{id:'b',name:'Deck',amount:5000}],entries:{[W]:{0:6,1:1}},activityTags:{general:{[W]:{0:'a',1:'b'}}}});assert.deepEqual(B.costingOverages(p,rate(100),W),{a:100});assert.deepEqual(B.costingOverages(p,{},W),{});assert.equal(B.projectFinance(p,rate(100),W).activities[0].remaining,-100)});
test('attention lists near and over costings, phases and a low budget, worst first',()=>{const p=fin({budget:100000,phaseBudgets:{t1:200,t2:5000},activities:[{id:'a',name:'Report',amount:1000,aliases:['report']},{id:'b',name:'Deck',amount:5000}],taskEntries:{t1:{[W]:{0:3}}},entries:{[W]:{1:8.5}},notes:{general:{[W]:{1:'report'}}}});const f=B.projectFinance(p,rate(100),W);const items=B.attentionItems(f);assert.deepEqual(items.map((i)=>[i.kind,i.id,i.tone,i.left]),[['phase','t1','red',-100],['costing','a','amber',150]]);assert.deepEqual(B.attentionItems(B.projectFinance(p,{},W)),[]);const lone=B.projectFinance(fin({budget:1000,entries:{[W]:{0:12}}}),rate(100),W);assert.deepEqual(B.attentionItems(lone).map((i)=>[i.kind,i.tone,i.left]),[['budget','red',-200]])});
test('phase buckets draw separately and General uses the unallocated rest',()=>{const p=fin({budget:10000,phaseBudgets:{t1:2000},entries:{[W]:{0:10}},taskEntries:{t1:{[W]:{1:5}},t2:{[W]:{2:4}}}});const f=B.projectFinance(p,rate(100),W);const [general,training]=f.phases;assert.equal(general.budget,8000);assert.equal(general.spent,1400);assert.equal(training.budget,2000);assert.equal(training.spent,500);assert.equal(f.bucketsExceedBudget,false);const over=B.projectFinance({...p,phaseBudgets:{t1:7000,t2:6000}},rate(100),W);assert.equal(over.bucketsExceedBudget,true);assert.equal(over.phases[0].budget,0);assert.equal(over.phases[0].status.level,'over')});
test('finance draft validation flags errors and buckets over the total',()=>{const tasks=[{id:'general',name:'General'},{id:'t1',name:'Training'}];const ok=B.validateFinanceDraft({budget:'5,000',phaseBudgets:{t1:'6000',general:'5',gone:'3'},activities:[{id:'a',name:' QRGs ',amount:'4000'},{id:'b',name:'',amount:''}]},tasks);assert.deepEqual(ok.errors,{});assert.equal(ok.value.budget,5000);assert.deepEqual(ok.value.phaseBudgets,{t1:6000});assert.equal(ok.value.activities.length,1);assert.equal(ok.value.activities[0].name,'QRGs');assert.equal(ok.warnings.length,1);const bad=B.validateFinanceDraft({budget:'-1',phaseBudgets:{t1:'x'},activities:[{id:'a',name:'',amount:'5'},{id:'b',name:'Deck',amount:'-2'},{id:'c',name:'deck',amount:'1'}]},tasks);assert.ok(bad.errors.budget);assert.ok(bad.errors['phase:t1']);assert.ok(bad.errors['activity:a']);assert.ok(bad.errors['activity:b']);assert.ok(bad.errors['activity:c'])});
test('activities cost tagged and matched entries; vague notes go to review',()=>{const p=fin({budget:20000,activities:[{id:'qrg',name:'Quick reference guides (QRGs)',amount:4000},{id:'deck',name:'Training deck',amount:1000}],entries:{[W]:{0:2,1:3,2:1,3:4}},notes:{general:{[W]:{0:'Drafted QRGs for finance',1:'deliverables',2:'admin work',3:'misc'}}},activityTags:{general:{[W]:{2:'deck',3:N.NO_ACTIVITY_TAG}}}});const f=B.projectFinance(p,rate(100),W);const [qrg,deck]=f.activities;assert.equal(qrg.spent,200);assert.equal(qrg.status.level,'under');assert.equal(deck.spent,100);assert.equal(f.unlinked.hours,7);assert.deepEqual(f.review.map(r=>[r.day,r.status]),[[1,'vague']]);assert.equal(B.projectFinance({...p,activityTags:{general:{[W]:{1:'qrg',2:'deck',3:'none'}}}},rate(100),W).activities[0].spent,500)});
test('activity status turns amber at 80% of its costing and red at or over',()=>{const s=(spent)=>B.activityStatus({hasRate:true,amountCents:100000,spentCents:spent*100}).level;assert.equal(s(790),'under');assert.equal(s(800),'near');assert.equal(s(1000),'at');assert.equal(s(1001),'over');assert.equal(B.activityStatus({hasRate:true,amountCents:null,spentCents:5}).level,'none')});
test('activity tags clear with their hours, note or week line',()=>{let p=fin({entries:{[W]:{0:2}},taskEntries:{t1:{[W]:{1:3}}},taskRows:{[W]:['t1']}});p=N.setEntryNoteRecord(p,null,W,0,'admin');p=N.setActivityTagRecord(p,null,W,0,'qrg');p=N.setActivityTagRecord(p,'t1',W,1,'deck');assert.equal(N.entryActivityTag(p,'general',W,0),'qrg');assert.equal(N.entryActivityTag(ops.setEntryRecord(p,W,0,null),null,W,0),null);assert.equal(N.entryNote(ops.setEntryRecord(p,W,0,null),null,W,0),'');assert.equal(N.entryActivityTag(N.setEntryNoteRecord(p,null,W,0,''),null,W,0),null);assert.equal(N.entryActivityTag(N.setEntryNoteRecord(p,null,W,0,'admin edited'),null,W,0),'qrg');assert.equal(N.entryActivityTag(ops.setTaskEntryRecord(p,'t1',W,1,null),'t1',W,1),null);assert.equal(N.entryActivityTag(ops.removeTaskLineRecord(p,'t1',W),'t1',W,1),null);assert.equal(N.setActivityTagRecord(fin(),null,W,0,null).activityTags,undefined)});
test('removing a phase or activity prunes its budget bucket and tags',()=>{const p=fin({budget:5000,phaseBudgets:{t1:1000,t2:500},activities:[{id:'a',name:'QRG',amount:100},{id:'b',name:'Deck',amount:100}],taskEntries:{t1:{[W]:{0:2}},t2:{[W]:{1:1}}},activityTags:{t1:{[W]:{0:'a'}},t2:{[W]:{1:'b'}}}});const fields={name:p.name,hours:10,isBillable:true,monthly:null,historical:0,client:'',code:'',status:'active',color:'#000',tasks:[{id:'general',name:'General'},{id:'t1',name:'Training renamed'}]};const edited=B.applyProjectFinance(ops.editProjectRecord(p,fields,'project',W),{budget:5000,phaseBudgets:{t1:1000,t2:500},activities:[{id:'b',name:'Deck',amount:100}]});assert.deepEqual(edited.phaseBudgets,{t1:1000});assert.deepEqual(edited.activityTags,{});assert.equal(edited.activities.length,1);const kept=B.applyProjectFinance(p,{budget:5000,phaseBudgets:p.phaseBudgets,activities:p.activities});assert.deepEqual(kept.activityTags,p.activityTags)});
test('migration validates finance fields and leaves old workspaces untouched',()=>{const old=migrateBackup({projects:[{id:'o',name:'Old',entries:{}}],settings:{}});assert.equal('budget' in old.projects[0],false);assert.equal('activities' in old.projects[0],false);assert.equal('hourlyRate' in old.settings,false);const m=migrateBackup({projects:[{id:'n',name:'New',budget:'abc',phaseBudgets:{general:5,ghost:3},activities:[{id:'x',name:'QRG',amount:'4,000',aliases:'cheat sheet, job aid'},{name:''},'junk'],activityTags:{general:{[W]:{0:'x',1:'deleted',9:'x'}},ghost:{[W]:{0:'x'}}},entries:{[W]:{0:1,1:1}}}],settings:{hourlyRate:'-4'}});const p=m.projects[0];assert.equal(p.budget,null);assert.deepEqual(p.phaseBudgets,{});assert.deepEqual(p.activities,[{id:'x',name:'QRG',amount:4000,aliases:['cheat sheet','job aid']}]);assert.deepEqual(p.activityTags,{general:{[W]:{0:'x'}}});assert.equal(m.settings.hourlyRate,null);assert.equal(migrateBackup({projects:[],settings:{hourlyRate:'185.5'}}).settings.hourlyRate,185.5)});
test('week cost rows split each day by phase or activity and add up',()=>{const p=fin({activities:[{id:'qrg',name:'QRGs',amount:1000}],entries:{[W]:{0:2,1:1}},taskEntries:{t1:{[W]:{0:1.5}}},notes:{general:{[W]:{0:'qrg drafting'}}}});const rows=B.weekCostRows(p,rate(120),W);assert.deepEqual(rows.map(r=>[r.id,r.cost]),[['general',360],['t1',180]]);assert.equal(rows[0].days[0].cost,240);const byActivity=B.weekCostRows(p,rate(120),W,{by:'activity'});assert.deepEqual(byActivity.map(r=>[r.id,r.cost]),[['qrg',240],['none',300]])});
test('financial calculations never mutate the workspace, so undo just works',()=>{const p=freeze(fin({budget:900,phaseBudgets:{t1:100},activities:[{id:'a',name:'QRG',amount:10}],entries:{[W]:{0:2}},notes:{general:{[W]:{0:'QRG'}}}}));const s=freeze(rate(100));B.projectFinance(p,s,W);B.weekCostRows(p,s,W,{by:'activity'});B.financialsOverview([p],s,W);B.normaliseProjectFinance(p);B.applyProjectFinance(p,{budget:1})});
}
{
const B=await import('../src/lib/budget.js');
const W='2026-07-13';
test('hours per day averages non-zero working capacity and falls back to 7.6',()=>{assert.equal(B.hoursPerDay({}),7.6);assert.equal(B.hoursPerDay({visibleDays:[0,1,2,3,4],capacityByDay:[8,8,8,8,4,0,0]}),7.2);assert.equal(B.hoursPerDay({visibleDays:[0,1],capacityByDay:[0,0,8,8,8,0,0]}),7.6);assert.equal(B.hoursPerDay({visibleDays:[0,5],capacityByDay:[7.6,0,0,0,0,0,0]}),7.6)});
test('dollars convert to consultant days and hours at a rate',()=>{assert.equal(B.formatEffort(4000,375),'≈1.4 days · 10.7h');assert.equal(B.formatEffort(1140,150),'≈1 day · 7.6h');assert.equal(B.formatEffort(-1140,150),'≈−1 day · −7.6h');assert.equal(B.formatEffort(4000,null),'');assert.equal(B.formatEffort(4000,0),'');assert.equal(B.effortFor(1500,150,7.5).days,4/3);assert.equal(B.daysToMoney(2,150),2280);assert.equal(B.daysToMoney(1.5,185.5,7.6),2114.7);assert.equal(B.daysToMoney(1,null),null)});
test('a project rate overrides the workspace rate',()=>{const p={id:'r',name:'R',hourlyRate:200,budget:1000,tasks:[{id:'general',name:'General'}],entries:{[W]:{0:2}},weeklyOverrides:{},frontloads:{},hiddenWeeks:[]};assert.equal(B.projectRateOf(p,{hourlyRate:150}),200);assert.equal(B.projectRateOf({...p,hourlyRate:null},{hourlyRate:150}),150);assert.equal(B.projectRateOf({...p,hourlyRate:'bad'},{}),null);assert.equal(B.projectFinance(p,{hourlyRate:150},W).spent,400);assert.equal(B.projectFinance(p,{},W).hasRate,true);assert.equal(B.weekCostRows(p,{},W)[0].cost,400);const o=B.financialsOverview([p,{...p,id:'s',hourlyRate:null}],{hourlyRate:150},W);assert.equal(o.mixedRates,true);assert.equal(o.hasRate,true)});
test('costings typed in days are stored as dollars and need a rate',()=>{const draft={budget:'',hourlyRate:'',phaseBudgets:{},activities:[{id:'a',name:'QRGs',amount:'2',unit:'days'},{id:'b',name:'Deck',amount:'500',unit:'$'}]};const ok=B.validateFinanceDraft(draft,[],{settingsRate:150,perDay:7.6});assert.deepEqual(ok.value.activities.map(a=>[a.name,a.amount,a.unit]),[['QRGs',2280,undefined],['Deck',500,undefined]]);const own=B.validateFinanceDraft({...draft,hourlyRate:'200'},[],{settingsRate:150,perDay:7.5});assert.equal(own.value.activities[0].amount,3000);assert.equal(own.value.hourlyRate,200);const none=B.validateFinanceDraft(draft,[],{});assert.match(none.errors['activity:a'],/rate/);assert.ok(B.validateFinanceDraft({...draft,hourlyRate:'-3'},[]).errors.hourlyRate)});
test('migration keeps a valid project rate and clears an invalid one',()=>{assert.equal(migrateBackup({projects:[{name:'A',hourlyRate:'185'}]}).projects[0].hourlyRate,185);assert.equal(migrateBackup({projects:[{name:'A',hourlyRate:-1}]}).projects[0].hourlyRate,null)});
}
{
const B=await import('../src/lib/budget.js');
const N=await import('../src/lib/entryNotes.js');
const ops=await import('../src/lib/projectOperations.js');
const W='2026-07-13';
const acts=[{id:'qrg',name:'Quick reference guides (QRGs)',amount:4000},{id:'ug',name:'User guide',amount:3000}];
const sp=(extra={})=>({id:'s1',name:'Split',budget:20000,resourcedHours:10,tasks:[{id:'general',name:'General'},{id:'t1',name:'Docs'}],entries:{},taskEntries:{t1:{[W]:{0:5}}},weeklyOverrides:{},frontloads:{},hiddenWeeks:[],hiddenOnwardsFrom:'2026-07-27',activities:acts,...extra});
test('a split tag costs each share and keeps project totals single-counted',()=>{const p=sp({activityTags:{t1:{[W]:{0:{qrg:3,ug:2}}}}});const f=B.projectFinance(p,{hourlyRate:150},W);assert.equal(f.spent,750);assert.equal(f.activities[0].spent,450);assert.equal(f.activities[1].spent,300);assert.equal(f.activities[0].hours,3);assert.equal(f.unlinked.hours,0);assert.equal(f.review.length,0);const rows=B.weekCostRows(p,{hourlyRate:150},W,{by:'activity'});assert.deepEqual(rows.map(r=>[r.id,r.cost]),[['qrg',450],['ug',300]]);assert.equal(B.weekCostRows(p,{hourlyRate:150},W)[1].cost,750)});
test('a note naming several activities is split automatically',()=>{const p=sp({notes:{t1:{[W]:{0:'3 QRGs and a user guide'}}}});const f=B.projectFinance(p,{hourlyRate:100},W);assert.equal(f.activities[0].hours+f.activities[1].hours,5);assert.ok(f.activities[0].hours>f.activities[1].hours);assert.equal(f.activities[0].spent+f.activities[1].spent,500)});
test('editing the hours rescales a stored split proportionally',()=>{const p=ops.setTaskEntryRecord(sp({activityTags:{t1:{[W]:{0:{qrg:3,ug:2}}}}}),'t1',W,0,10);const f=B.projectFinance(p,{hourlyRate:100},W);assert.equal(f.activities[0].hours,6);assert.equal(f.activities[1].hours,4);assert.equal(f.spent,1000);const norm=B.normaliseProjectFinance(p);assert.deepEqual(norm.activityTags.t1[W][0],{qrg:6,ug:4});assert.equal(N.entryActivityTag(ops.setTaskEntryRecord(p,'t1',W,0,null),'t1',W,0),null)});
test('deleting an activity moves its share to the General bucket',()=>{const p=sp({activityTags:{t1:{[W]:{0:{qrg:3,ug:2}}}}});const edited=B.applyProjectFinance(p,{budget:20000,phaseBudgets:{},activities:[acts[0]]});assert.deepEqual(edited.activityTags.t1[W][0],{qrg:3,none:2});const f=B.projectFinance(edited,{hourlyRate:100},W);assert.equal(f.activities[0].spent,300);assert.equal(f.unlinked.hours,2);assert.equal(f.unlinked.spent,200);assert.equal(f.generalCosting.spent,200);assert.equal(f.review.length,0);const whole=B.applyProjectFinance(sp({activityTags:{t1:{[W]:{0:'ug'}}}}),{budget:1,activities:[acts[0]]});assert.equal(whole.activityTags.t1?.[W]?.[0],undefined);assert.deepEqual(B.activityTagCounts(sp({activityTags:{t1:{[W]:{0:'qrg',1:{qrg:3,ug:1}}}}})),{qrg:2,ug:1})});
test('split shares are rounded to the cent and add up to the entry',()=>{const p=sp({taskEntries:{t1:{[W]:{0:1}}},activityTags:{t1:{[W]:{0:{qrg:0.33,ug:0.67}}}}});const f=B.projectFinance(p,{hourlyRate:33.33},W);assert.equal(f.spent,33.33);assert.equal(Math.round((f.activities[0].spent+f.activities[1].spent)*100),3333);assert.equal(f.activities[0].spent,11)});
test('split tags store as objects and undo restores the previous tag',()=>{const before=sp({activityTags:{t1:{[W]:{0:'qrg'}}}});const after=N.setActivityTagRecord(before,'t1',W,0,{qrg:4,ug:1});assert.deepEqual(N.entryActivityTag(after,'t1',W,0),{qrg:4,ug:1});assert.equal(N.entryActivityTag(before,'t1',W,0),'qrg');assert.equal(B.projectFinance(before,{hourlyRate:100},W).activities[0].spent,500);assert.equal(B.projectFinance(after,{hourlyRate:100},W).activities[0].spent,400);assert.equal(N.setActivityTagRecord(after,'t1',W,0,{}).activityTags.t1,undefined)});
}
{
const B=await import('../src/lib/budget.js');
const N=await import('../src/lib/entryNotes.js');
const M=await import('../src/lib/activityMatch.js');
const W='2026-07-13';
const acts=[{id:'col',name:'Collateral development',amount:5000},{id:'qrg',name:'Quick reference guides (QRGs)',amount:4000}];
const gp=(extra={})=>({id:'g1',name:'Gen',budget:12000,resourcedHours:10,tasks:[{id:'general',name:'General'}],entries:{[W]:{0:5}},taskEntries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[],hiddenOnwardsFrom:'2026-07-27',activities:acts,...extra});
test('unmatched or vague time is costed to the General bucket and flagged gently',()=>{const p=gp({notes:{general:{[W]:{0:'meeting'}}}});const f=B.projectFinance(p,{hourlyRate:100},W);assert.equal(f.generalCosting.hours,5);assert.equal(f.generalCosting.spent,500);assert.equal(f.generalCosting.amount,3000);assert.equal(f.generalCosting.bySource.default,5);assert.equal(f.review.length,1);assert.equal(f.review[0].check,true);const none=B.projectFinance(gp(),{hourlyRate:100},W);assert.equal(none.review[0].status,'no-note');assert.equal(none.review[0].check,false)});
test('a manual pick wins over the note and is badged as picked',()=>{const p=N.setActivityTagRecord(gp({notes:{general:{[W]:{0:'int call'}}}}),null,W,0,'col');const f=B.projectFinance(p,{hourlyRate:100},W);assert.equal(f.activities[0].spent,500);assert.deepEqual(f.activities[0].bySource,{picked:5,auto:0,default:0,history:0});assert.equal(f.review.length,0);const matched=B.projectFinance(gp({notes:{general:{[W]:{0:'QRGs drafted'}}}}),{hourlyRate:100},W);assert.equal(matched.activities[1].bySource.auto,5)});
test('split editor starts from the note or from the likeliest costing plus an empty row',()=>{const auto=M.resolveEntryActivities('3 QRGs and collateral development',acts,null,4);const rows=B.splitEditorRows(auto,acts,4);assert.ok(rows.length>=2);assert.ok(rows.every(r=>r.key));const vague=M.resolveEntryActivities('meeting',acts,null,5);assert.deepEqual(B.splitEditorRows(vague,acts,5),[{key:'col',hours:'5'},{key:'',hours:''}])});
test('the split editor opens H:MM time ready to save',()=>{for(const time of ['1:20','0:40','1:50','0:05','2:50']){const total=parseHours(time).value;for(const [note,tag] of [['',null],['','col'],['3 QRGs and collateral development',null],['',{col:0.5,qrg:0.3}]]){const saved=B.commitSplitRows(B.splitEditorRows(M.resolveEntryActivities(note,acts,tag,total),acts,total),total);assert.equal(saved.error,undefined,`${time} ${note} ${JSON.stringify(tag)}`)}}});
test('a manual split with a vague note costs each share and the remainder goes to General',()=>{const c=B.commitSplitRows([{key:'col',hours:'3'},{key:'qrg',hours:'1.5'},{key:'',hours:''}],5);assert.deepEqual(c.split,{col:3,qrg:1.5,none:0.5});assert.equal(c.remainder,0.5);const p=N.setActivityTagRecord(gp({notes:{general:{[W]:{0:'meeting'}}}}),null,W,0,c.split);const f=B.projectFinance(p,{hourlyRate:100},W);assert.equal(f.activities[0].spent,300);assert.equal(f.activities[1].spent,150);assert.equal(f.generalCosting.spent,50);assert.equal(f.spent,500);assert.equal(f.review.length,0)});
test('a split may include General explicitly and repeated rows merge',()=>{assert.deepEqual(B.commitSplitRows([{key:'col',hours:'2'},{key:'none',hours:'1'},{key:'col',hours:'1'}],5).split,{col:3,none:2});assert.deepEqual(B.commitSplitRows([{key:'none',hours:'5'}],5).split,{none:5})});
test('over-allocated or invalid splits are refused and nothing is saved',()=>{const over=B.commitSplitRows([{key:'col',hours:'4'},{key:'qrg',hours:'2'}],5);assert.equal(over.split,undefined);assert.equal(over.over,1);assert.match(over.error,/1h more/);assert.ok(B.commitSplitRows([{key:'col',hours:'-1'}],5).error);assert.ok(B.commitSplitRows([{key:'col',hours:'abc'}],5).error);assert.match(B.commitSplitRows([{key:'',hours:'2'}],5).error,/Choose/)});
test('undoing a manual split restores the earlier costing',()=>{const before=gp({notes:{general:{[W]:{0:'meeting'}}}});const after=N.setActivityTagRecord(before,null,W,0,B.commitSplitRows([{key:'col',hours:'5'}],5).split);assert.equal(B.projectFinance(after,{hourlyRate:100},W).activities[0].spent,500);assert.equal(B.projectFinance(before,{hourlyRate:100},W).activities[0].spent,0);assert.equal(N.entryActivityTag(before,null,W,0),null)});
}
{
const B=await import('../src/lib/budget.js');
test('switching a costing to days and saving it unchanged keeps the exact dollars',()=>{const r=B.validateFinanceDraft({budget:'',phaseBudgets:{},activities:[{id:'a',name:'QRGs',amount:'2.84',unit:'days',fromDollars:'4000',daysText:'2.84'}]},[],{settingsRate:185,perDay:7.6});assert.equal(r.value.activities[0].amount,4000);assert.equal('fromDollars' in r.value.activities[0],false);const edited=B.validateFinanceDraft({budget:'',phaseBudgets:{},activities:[{id:'a',name:'QRGs',amount:'3',unit:'days',fromDollars:'4000',daysText:'2.84'}]},[],{settingsRate:185,perDay:7.6});assert.equal(edited.value.activities[0].amount,4218)});
}
{
const {dailyFlexStatus}=await import('../src/lib/timesheet.js');
const D=[0,1,2,3,4],C=[7.6,7.6,7.6,7.6,7.6,0,0];
const flagged=(logged,leave)=>Object.fromEntries(Object.entries(dailyFlexStatus(D,logged,C,leave)).filter(([,v])=>v.over||v.flex).map(([d,v])=>[d,v.over?v.overBy:'flex']));
test('a long day that makes up for a shorter day is flex, not over',()=>{assert.deepEqual(flagged([6,9.2]),{1:'flex'});assert.deepEqual(flagged([6,7.6,7.6,7.6,9.2]),{4:'flex'});assert.deepEqual(flagged([6.8,6.8,9.2]),{2:'flex'})});
test('a long day balanced by a later shorter day is flex once the short day is logged',()=>{assert.deepEqual(flagged([9.2]),{0:1.6});assert.deepEqual(flagged([9.2,6]),{0:'flex'})});
test('only the surplus beyond the week so far is flagged over',()=>{assert.deepEqual(flagged([6,10]),{1:0.8});assert.deepEqual(flagged([8,7.6]),{0:0.4});assert.deepEqual(flagged([10,5.2,9]),{0:'flex',2:1.4});assert.deepEqual(flagged([7.6,7.6,7.6,7.6,7.6]),{})});
test('leave days are not short days that bank flex',()=>{assert.deepEqual(flagged([0,9.2],[0]),{1:1.6})});
}
{
const B=await import('../src/lib/budget.js');
const M=await import('../src/lib/activityMatch.js');
const U=await import('../src/lib/utils.js');
const W0='2026-11-02',W3='2026-11-23';
const weeks=['2026-11-02','2026-11-09','2026-11-16','2026-11-23'];
const fp=()=>({id:'f',name:'F',budget:7000,resourcedHours:10,tasks:[{id:'general',name:'General'}],entries:Object.fromEntries(weeks.map(w=>[w,{0:10}])),taskEntries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[],hiddenOnwardsFrom:'2026-12-07'});
test('the forecast does not count logged weeks twice from an earlier reference week',()=>{for(const ref of [W0,W3]){const f=B.projectFinance(fp(),{hourlyRate:100},ref);assert.equal(f.forecast.total,5000);assert.equal(f.status.label,'On track')}});
const acts=[{id:'comms',name:'Comms'},{id:'plan',name:'Plan'},{id:'art',name:'Art'},{id:'test',name:'Testing'}];
test('activity words do not match longer note words that merely start with them',()=>{for(const note of ['committee','commute to site','commission','planet','article','artefacts'])assert.equal(M.matchActivity(note,acts).activityId,null,note);assert.equal(M.matchActivity('planning',acts).activityId,'plan');assert.equal(M.matchActivity('tested',acts).activityId,'test')});
const docs=[{id:'qrg',name:'Quick reference guides (QRGs)'},{id:'ug',name:'User guide'},{id:'ws',name:'Workshop'},{id:'faq',name:'FAQ'},{id:'cp',name:'Comms plan'}];
test('hours named in a note are used as given and counts of people are not quantities',()=>{assert.deepEqual(M.resolveEntryActivities('2h QRGs, 3h user guide',docs,null,5).split,{qrg:2,ug:3});assert.deepEqual(M.resolveEntryActivities('30 min workshop and QRG',docs,null,4).split,{ws:0.5,qrg:3.5});assert.deepEqual(M.resolveEntryActivities('Workshop for 20 people and a QRG',docs,null,4).split,{ws:2,qrg:2});assert.equal(M.partQuantity('page 10 of guide'),1);assert.equal(M.partQuantity('3 QRGs'),3);assert.equal(M.partHours('1:30 build'),1.5)});
test('auto splits keep every activity and add up to the entry exactly',()=>{const s=M.resolveEntryActivities('QRG, user guide, workshop, FAQ, comms plan',docs,null,1.88).split;assert.deepEqual(Object.keys(s).sort(),['cp','faq','qrg','ug','ws']);assert.ok(Object.values(s).every(v=>v>0));assert.equal(Math.round(Object.values(s).reduce((a,b)=>a+b,0)*100),188);const tiny=M.suggestSplit(0.25,['a','b','c','d','e','f','g','h','i','j'].map(id=>({activityId:id,quantity:1})));assert.equal(Math.round(Object.values(tiny).reduce((a,b)=>a+b,0)*100),25)});
test('rescaled stored splits never go negative or NaN',()=>{const ids=['a','b','c','d'].map(id=>({id,name:id}));const down=M.normaliseSplit({a:1,b:1,c:1,d:1},0.02,ids);assert.ok(Object.values(down).every(v=>v>0));assert.equal(Math.round(Object.values(down).reduce((a,b)=>a+b,0)*100),2);assert.equal(M.normaliseSplit({a:0.001,b:0.004},1,ids),null)});
test('costing hours equal project hours for H:MM entries',()=>{const p={id:'h',name:'H',budget:5000,resourcedHours:null,tasks:[{id:'general',name:'General'}],taskEntries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[],activities:[{id:'ug',name:'User guide',amount:4000}],entries:{[W3]:{0:1/3,1:1/3,2:1/3}},activityTags:{general:{[W3]:{0:'ug',1:'ug',2:'ug'}}}};const f=B.projectFinance(p,{hourlyRate:150},W3);assert.ok(Math.abs(f.activities[0].hours-1)<1e-9);assert.equal(f.activities[0].spent,150);assert.ok(Math.abs(f.unlinked.hours)<1e-9)});
test('percentages never round across a status line and whole dollars add up',()=>{assert.equal(B.formatPercent(0.746),'74%');assert.equal(B.formatPercent(0.996),'99%');assert.equal(B.formatPercent(1.001),'101%');assert.equal(B.formatPercent(0.75),'75%');assert.equal(B.formatMoney(-1.5,{whole:true}),'−$2');assert.equal(B.formatMoney(-0.004,{whole:true}),'$0');assert.equal(B.wholeRemaining(12000,9352.5),2647)});
test('stored amounts with extra decimals are rounded, not wiped, and odd types are ignored',()=>{assert.equal(B.normaliseMoney('12,345.678'),12345.68);assert.equal(B.normaliseMoney('212.505'),212.51);assert.equal(B.normaliseMoney(true),null);assert.equal(B.normaliseMoney([1]),null)});
test('split hours reject hex and exponents, accept H:MM, and days take any decimals',()=>{assert.ok(B.commitSplitRows([{key:'a',hours:'0x1'}],5).error);assert.ok(B.commitSplitRows([{key:'a',hours:'1e1'}],5).error);assert.match(B.commitSplitRows([{key:'a',hours:'0.333'}],5).error,/two decimals/);assert.deepEqual(B.commitSplitRows([{key:'a',hours:'1:30'}],5).split,{a:1.5,none:3.5});const r=B.validateFinanceDraft({budget:'',phaseBudgets:{},activities:[{id:'a',name:'Q',amount:'1.234',unit:'days'}]},[],{settingsRate:100,perDay:7.6});assert.deepEqual(r.errors,{});assert.equal(r.value.activities[0].amount,937.84)});
const hp=()=>({id:'hp',name:'H',budget:20000,resourcedHours:null,tasks:[{id:'general',name:'General'},{id:'d',name:'Discovery'},{id:'b',name:'Build'}],phaseBudgets:{d:5000},activities:[{id:'qrg',name:'QRG',amount:3000}],entries:{[W3]:{0:4}},taskEntries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[]});
test('historical usage drafts validate, leave the rest to General and refuse breakdowns over the total',()=>{const ok=B.validateHistoricalDraft({id:'h1',label:' ',asOf:'2026-10-31',unit:'hours',total:'20',phases:{d:'12'},activities:{qrg:'5'}},hp(),{today:'2026-11-24'});assert.deepEqual(ok.errors,{});assert.deepEqual(ok.record,{id:'h1',label:'Before TimeMaster',asOf:'2026-10-31',unit:'hours',total:20,phases:{d:12,general:8},activities:{qrg:5,none:15}});const bad=B.validateHistoricalDraft({unit:'hours',total:'10',asOf:'2027-01-01',phases:{d:'8',b:'3'},activities:{qrg:'x'}},hp(),{today:'2026-11-24'});assert.ok(bad.errors.asOf);assert.match(bad.errors.phases,/1h more/);assert.ok(bad.errors['activity:qrg']);assert.equal(bad.record,null);assert.ok(B.validateHistoricalDraft({unit:'money',total:''},hp()).errors.total);assert.equal(B.parseUsageAmount('7:30','hours').value,7.5);assert.equal(B.parseUsageAmount('4,000.50','money').value,4000.5)});
test('historical usage counts towards spend, phase buckets and costings but not burn or the week',()=>{const p=B.setHistoricalUsageRecord(hp(),{id:'h1',asOf:'2026-10-31',unit:'hours',total:20,phases:{d:12},activities:{qrg:5}});const f=B.projectFinance(p,{hourlyRate:150},W3);assert.equal(f.spent,3600);assert.equal(f.hours,24);assert.equal(f.history.spent,3000);assert.equal(f.phases.find(x=>x.id==='d').spent,1800);assert.equal(f.phases.find(x=>x.id==='general').spent,1800);assert.equal(f.activities[0].spent,750);assert.equal(f.activities[0].entries,0);assert.equal(f.activities[0].bySource.history,5);assert.equal(f.burn.weekly,150);assert.equal(f.series.at(-1).weekSpent,600);assert.equal(f.series[0].spent,0);assert.equal(f.series.at(-2).spent,3000);assert.equal(f.review.length,1)});
test('dollar history is taken as given and hours cost nothing without a rate',()=>{const p=B.setHistoricalUsageRecord(hp(),{id:'m',unit:'money',total:1234.56,phases:{b:1000}});const f=B.projectFinance(p,{hourlyRate:100},W3);assert.equal(f.history.spent,1234.56);assert.equal(f.history.hours,0);assert.equal(f.spent,1634.56);assert.equal(f.series[0].spent,1234.56);const noRate=B.projectFinance(B.setHistoricalUsageRecord(hp(),{id:'h',unit:'hours',total:10}),{},W3);assert.equal(noRate.history.spent,0);assert.equal(noRate.history.hours,10)});
test('history follows removed phases and costings and drops bad records on migration',()=>{const raw={...hp(),historicalUsage:[{id:'a',unit:'hours',total:10,phases:{gone:4,d:2},activities:{gone:3,qrg:2}},{id:'a',unit:'money',total:-5},{unit:'weird',total:'6',activities:{qrg:9}},'junk']};const m=U.migrateBackup({projects:[raw]}).projects[0];assert.equal(m.historicalUsage.length,2);assert.deepEqual(m.historicalUsage[0].phases,{general:8,d:2});assert.deepEqual(m.historicalUsage[0].activities,{none:8,qrg:2});assert.equal(m.historicalUsage[1].unit,'hours');assert.deepEqual(m.historicalUsage[1].activities,{none:6});assert.equal(m.historicalUsage[1].id,'history-3');const edited=B.applyProjectFinance({...m,tasks:[{id:'general',name:'General'}]},{budget:20000,activities:[]});assert.deepEqual(edited.historicalUsage[0].phases,{general:10});assert.deepEqual(edited.historicalUsage[0].activities,{none:10});assert.equal(B.removeHistoricalUsageRecord(edited,'a').historicalUsage.length,1);assert.equal('historicalUsage' in U.migrateBackup({projects:[hp()]}).projects[0],false)});
test('a malformed notes value is dropped on migration',()=>{assert.equal(U.migrateBackup({projects:[{id:'a',name:'A',notes:'oops'}]}).projects[0].notes,undefined)});
}
{
const Q=await import('../src/lib/quickEntry.js');
const W='2026-11-23',P=[{id:'a',name:'Acme Website',code:'ACM-101',entries:{},tasks:[{id:'general',name:'General'}]},{id:'b',name:'Acme Health',code:'AH-7',entries:{},taskEntries:{},tasks:[{id:'general',name:'General'},{id:'t',name:'Build'}]}];
const ctx={projects:P,week:W,days:[0,1,2,3,4],leave:[],capacityByDay:[7.6,7.6,7.6,7.6,7.6]};
const run=(t)=>Q.resolveQuickEntry(Q.parseQuickEntry(t),ctx);
test('quick entry asks when a name matches two projects, phased or not',()=>{assert.match(run('2h acme tue').error,/Acme Website, Acme Health/)});
test('quick entry finds projects by hyphenated codes',()=>{assert.equal(run('2h ACM-101 tue').ops[0].projectId,'a');assert.equal(run('2h AH-7 tue').ops[0].projectId,'b')});
}
{
const B=await import('../src/lib/budget.js');
const ops=await import('../src/lib/projectOperations.js');
const F=await import('../src/lib/frontloading.js');
const tasks=[{id:'general',name:'General'},{id:'d',name:'Discovery'},{id:'b',name:'Build'}];
test('the stepped project editor requires a budget for every phase and leaves the rest to General',()=>{const opts={settingsRate:100,requirePhaseBudgets:true};const missing=B.validateFinanceDraft({budget:'10000',phaseBudgets:{d:'4000'},activities:[]},tasks,opts);assert.match(missing.errors['phase:b'],/Build/);assert.equal(missing.errors['phase:d'],undefined);const zero=B.validateFinanceDraft({budget:'10000',phaseBudgets:{d:'4000',b:'0'},activities:[]},tasks,opts);assert.deepEqual(zero.errors,{});assert.deepEqual(zero.value.phaseBudgets,{d:4000,b:0});const over=B.validateFinanceDraft({budget:'5000',phaseBudgets:{d:'4000',b:'2000'},activities:[]},tasks,opts);assert.match(over.errors.phases,/more than/);const noBudget=B.validateFinanceDraft({budget:'',phaseBudgets:{},activities:[]},tasks,opts);assert.deepEqual(noBudget.errors,{});const legacy=B.validateFinanceDraft({budget:'5000',phaseBudgets:{d:'6000'},activities:[]},tasks,{settingsRate:100});assert.deepEqual(legacy.errors,{});assert.equal(legacy.warnings.length,1)});
test('the leftover bucket is plain General once every phase has a budget',()=>{const p={id:'p',name:'P',budget:10000,tasks,entries:{},taskEntries:{},phaseBudgets:{d:4000,b:3000}};assert.equal(B.projectFinance(p,{hourlyRate:100},'2026-11-23').phases[0].name,'General');assert.equal(B.projectFinance({...p,phaseBudgets:{d:4000}},{hourlyRate:100},'2026-11-23').phases[0].name,'General & unbudgeted phases');assert.equal(B.projectFinance({...p,phaseBudgets:{d:4000,b:3000}},{hourlyRate:100},'2026-11-23').phases[0].budget,3000)});
test('a new phase from Add a line is added once, pinned to the week and never called General',()=>{const p={id:'p',name:'Acme',tasks,taskRows:{}};const added=ops.addPhaseLineRecord(p,'  Hypercare ','2026-11-23','h1');assert.equal(added.taskId,'h1');assert.deepEqual(added.project.tasks.at(-1),{id:'h1',name:'Hypercare'});assert.deepEqual(added.project.taskRows['2026-11-23'],['h1']);assert.match(ops.addPhaseLineRecord(p,'build','2026-11-23','x').error,/already/);assert.match(ops.addPhaseLineRecord(p,'General','2026-11-23','x').error,/already/);assert.match(ops.addPhaseLineRecord(p,' ','2026-11-23','x').error,/Name/);assert.deepEqual(ops.addPhaseLineRecord({id:'q',name:'Q'},'Design','w','z').project.tasks,[{id:'general',name:'General'},{id:'z',name:'Design'}])});
test('frontload quick amounts are distinct, within the limit and end with None and Other',()=>{const opts=F.frontloadChoices({maximum:6,suggested:0,overage:0,existing:0});assert.deepEqual(opts.map(o=>o.label),['2h','4h','6h','Other amount']);assert.equal(opts[2].sub,'All of next week');const withOverage=F.frontloadChoices({maximum:6,suggested:1.5,overage:1.5,existing:3});assert.deepEqual(withOverage.map(o=>o.label),['1.5h','2h','4h','6h','None','Other amount']);assert.equal(withOverage[0].sub,'Suggested');assert.ok(F.frontloadChoices({maximum:6,suggested:9,overage:0,existing:0}).every(o=>o.hours==null||o.hours<=6));assert.deepEqual(F.frontloadChoices({maximum:0,suggested:0,overage:0,existing:0}).map(o=>o.label),['Other amount'])});
}
{
const B=await import('../src/lib/budget.js');
const U=await import('../src/lib/utils.js');
const W='2026-11-23';
const base=()=>({id:'p',name:'P',budget:70000,phaseBudgets:{d:10000},resourcedHours:null,tasks:[{id:'general',name:'General'},{id:'d',name:'Discovery'}],activities:[{id:'ws',name:'Workshops',amount:18000,levelId:'cert'}],entries:{[W]:{0:2}},taskEntries:{},weeklyOverrides:{},frontloads:{},hiddenWeeks:[]});
const settings={hourlyRate:100,rateLevels:[{id:'cert',name:'Certified',rate:200},{id:'assoc',name:'Associate',rate:150}],roleLevelId:'cert'};
test('rate levels normalise, start empty and drop a role that no longer exists',()=>{assert.deepEqual(B.normaliseRateLevels([{id:'a',name:' Lead ',rate:'250'},{name:''},{id:'a',name:'Dup',rate:0},'x']),[{id:'a',name:'Lead',rate:250},{id:'a-3',name:'Dup',rate:null}]);assert.deepEqual(B.rateLevelsOf({}),[]);const s=U.migrateBackup({projects:[],settings:{rateLevels:[{id:'x',name:'X',rate:90}],roleLevelId:'gone'}}).settings;assert.equal(s.roleLevelId,null);assert.equal(s.rateLevels[0].rate,90);assert.equal('rateLevels' in U.migrateBackup({projects:[],settings:{}}).settings,false);assert.equal(B.levelOf(settings,'assoc').name,'Associate');assert.equal(B.levelOf(settings,'nope'),null)});
test('costings keep their level label and projects keep a valid Projectworks link',()=>{assert.equal(B.normaliseActivities([{id:'a',name:'A',amount:1,levelId:'cert'}])[0].levelId,'cert');assert.equal('levelId' in B.normaliseActivities([{id:'a',name:'A',amount:1,levelId:''}])[0],false);assert.equal(B.parseProjectworksUrl(' https://acme.projectworks.io/projects/1 ').value,'https://acme.projectworks.io/projects/1');assert.ok(B.parseProjectworksUrl('acme.projectworks.io').error);assert.ok(B.parseProjectworksUrl('javascript:alert(1)').error);assert.equal(B.parseProjectworksUrl('').value,null);const m=U.migrateBackup({projects:[{id:'a',name:'A',projectworksUrl:'nope'},{id:'b',name:'B',projectworksUrl:'https://x.io/p'},{id:'c',name:'C'}]}).projects;assert.equal(m[0].projectworksUrl,null);assert.equal(m[1].projectworksUrl,'https://x.io/p');assert.equal('projectworksUrl' in m[2],false);assert.equal(B.applyProjectFinance(base(),{budget:1,activities:[],projectworksUrl:'https://x.io/q'}).projectworksUrl,'https://x.io/q');assert.equal('projectworksUrl' in B.applyProjectFinance(base(),{budget:1,activities:[]}),false)});
test('other people’s history is dropped: it never lands in spend, General or any phase',()=>{const others={id:'o',label:'Team',unit:'hours',who:'others',levelId:'assoc',total:50,phases:{d:10},activities:{ws:20}};const mine={id:'m',unit:'hours',total:30,phases:{d:30}};const p={...base(),historicalUsage:[others,mine]};const f=B.projectFinance(p,settings,W);assert.deepEqual(f.history.records.map(r=>r.id),['m']);assert.equal(f.history.spent,3000);assert.equal(f.spent,3200);assert.equal(f.phases.find(x=>x.id==='d').spent,3000);assert.equal(f.phases.find(x=>x.id==='general').spent,200);assert.equal(f.activities.find(a=>a.id==='ws').spent,0);assert.equal('mine' in f.history,false);const n=B.normaliseProjectFinance(p);assert.deepEqual(n.historicalUsage.map(r=>r.id),['m']);assert.equal('who' in n.historicalUsage[0],false);const w=U.migrateBackup({projects:[p],settings:{}});assert.deepEqual(w.projects[0].historicalUsage.map(r=>r.id),['m']);const draft=B.validateHistoricalDraft({unit:'hours',who:'others',levelId:'assoc',total:'5'},base());assert.equal('who' in draft.record,false);assert.equal('levelId' in draft.record,false);assert.equal('who' in B.historicalDraftOf(others),false)});
}
{
const ops=await import('../src/lib/projectOperations.js');
const {importProjects}=await import('../src/lib/projectImport.js');
const T=await import('../src/lib/timesheet.js');
const W='2026-07-13',PREV='2026-07-06',NEXT='2026-07-20',LATER='2026-08-24';
const fields=(extra={})=>({name:'Plans',hours:10,isBillable:true,monthly:null,historical:0,client:'New client',code:'',status:'active',color:'#000',projectType:'standard',durationWeeks:1,durationDays:0,remainderLimit:null,...extra});
const oneTime=(extra={})=>fields({projectType:'one-time',hours:20,...extra});

test('saving an edit that leaves the schedule alone keeps every weekly and monthly plan',()=>{
  const p={...baseProject,resourcedHours:10,monthlyResourcedHours:40,weeklyOverrides:{[NEXT]:4},monthlyOverrides:{[NEXT]:20},hiddenWeeks:[PREV]};
  const saved=editProjectRecord(p,fields({monthly:40}),'keep',W);
  assert.equal(saved.client,'New client');
  assert.deepEqual(saved.weeklyOverrides,{[NEXT]:4});
  assert.deepEqual(saved.monthlyOverrides,{[NEXT]:20});
  assert.equal(weeklyPlan(saved,W),10);
  assert.deepEqual(saved.hiddenWeeks,[PREV]);
});
test('the editor knows when its schedule was touched',()=>{
  const draft={projectType:'standard',durationWeeks:1,durationDays:0,remainderLimit:'',unlimited:false,hours:'10',monthlyHours:'',client:'A'};
  assert.equal(ops.scheduleChanged(draft,{...draft,client:'B'}),false);
  assert.equal(ops.scheduleChanged(draft,{...draft,hours:'12'}),true);
  assert.equal(ops.scheduleChanged(draft,{...draft,unlimited:true}),true);
  assert.equal(ops.scheduleChanged(draft,{...draft,durationDays:2}),true);
});
test('an edit names the plans it never touched',()=>{
  const draft={projectType:'standard',unlimited:false,hours:'10',monthlyHours:'40'},
    after=(change)=>ops.untouchedPlans(draft,{...draft,...change});
  assert.equal(after({monthlyHours:'30'}),'weekly');
  assert.equal(after({hours:'12'}),'monthly');
  assert.equal(after({hours:'12',monthlyHours:'30'}),null);
  assert.equal(after({unlimited:true}),null);
  assert.equal(after({projectType:'one-time',hours:'12'}),null);
  const p={...baseProject,resourcedHours:10,weeklyOverrides:{[NEXT]:4}};
  assert.deepEqual(editProjectRecord(p,fields({monthly:30,keepPlans:'weekly'}),'project',W).weeklyOverrides,{[NEXT]:4});
});
test('a one-time project edited in its short last week keeps its full-week hours',()=>{
  const p=createProjectRecord(oneTime({durationWeeks:2,durationDays:2,remainderLimit:5}),'onwards',W,'o','now');
  assert.deepEqual(p.weeklyOverrides,{[W]:20,[NEXT]:20,'2026-07-27':5});
  assert.equal(ops.oneTimeHours(p),20);
  assert.deepEqual(editProjectRecord(p,oneTime({durationWeeks:2,durationDays:2,remainderLimit:5}),'keep','2026-07-27').weeklyOverrides,p.weeklyOverrides);
  assert.equal(ops.oneTimeHours({...p,weeklyOverrides:{[PREV]:3,...p.weeklyOverrides}}),20);
});
test('reusing a finished one-time project runs for its length and then hides',()=>{
  const ended=createProjectRecord(oneTime({hours:8}),'onwards','2026-06-01','o','now');
  ended.entries={'2026-06-01':{0:3}};
  const again=restoreProjectRecord(ended,oneTime(),'onwards',W);
  assert.equal(again.projectType,'one-time');
  assert.equal(isVisible(again,W),true);
  assert.equal(weeklyPlan(again,W),20);
  assert.equal(again.hiddenOnwardsFrom,NEXT);
  assert.equal(isVisible(again,LATER),false);
  assert.equal(weeklyPlan(again,'2026-06-01'),8);
});
test('showing a finished one-time project on one week does not make it permanent',()=>{
  const ended=createProjectRecord(oneTime(),'onwards','2026-06-01','o','now');
  const shown=ops.showProjectRecord(ended,W);
  assert.equal(isVisible(shown,W),true);
  assert.equal(isVisible(shown,NEXT),false);
  // Nor does it fill in the weeks between its end and that week.
  assert.deepEqual([PREV,'2026-06-08'].map((w)=>isVisible(shown,w)),[false,false]);
  assert.equal(isVisible(shown,'2026-06-01'),true);
  // A standard project still comes back for good.
  assert.equal(isVisible(ops.showProjectRecord({...baseProject,hiddenOnwardsFrom:PREV},W),LATER),true);
});
test('making a project unlimited in Manage projects drops the monthly limit, except where a week has its own hours',()=>{
  const p={...baseProject,resourcedHours:10,monthlyResourcedHours:40,weeklyOverrides:{[NEXT]:4,[LATER]:null},monthlyOverrides:{[PREV]:30,[NEXT]:20}};
  const limits=(saved)=>[PREV,W,NEXT,LATER].map((w)=>monthlyPlan(saved,w));
  assert.deepEqual(limits(ops.manageProjectRecord(p,'Plans',null)),[null,null,20,null]);
  assert.equal(monthlyPlan(ops.manageProjectRecord({...p,monthlyOverrides:{}},'Plans',null),NEXT),40);
  assert.deepEqual(limits(ops.manageProjectRecord(p,'Plans',12)),[30,40,20,40]);
  // Already unlimited: only ticking the box again changes the limit.
  const hidden={...p,resourcedHours:null};
  assert.deepEqual(limits(ops.manageProjectRecord(hidden,'New name',null)),[30,40,20,40]);
  assert.deepEqual(limits(ops.manageProjectRecord(hidden,'Plans',null,true)),[null,null,20,null]);
});
test('reusing a closed project opens it again and leaves other statuses alone',()=>{
  const reused=(status)=>restoreProjectRecord({...baseProject,status},fields({status}),'onwards',W).status;
  assert.deepEqual(['closed','on-hold','active'].map(reused),['active','on-hold','active']);
  assert.equal(editProjectRecord(baseProject,fields({status:'closed'}),'keep',W).status,'closed');
});
test('fill remaining shows a hidden project for that week only and never fills twice',()=>{
  const settings={visibleDays:[0,1,2,3,4],leaveWeeks:{}},days=[0,1,2,3,4];
  const fill=(p)=>T.fillRemainingRecord(p,W,days,[],[p].filter((x)=>isVisible(x,W)),settings);
  for(const hidden of [{hiddenWeeks:[W,NEXT]},{hiddenOnwardsFrom:PREV}]){
    const once=fill({...baseProject,entries:{[W]:{0:2}},...hidden});
    assert.deepEqual(once.entries[W],{0:7.6,1:7.6,2:7.6,3:7.6,4:7.6});
    assert.deepEqual([W,NEXT].map((w)=>isVisible(once,w)),[true,false]);
    assert.deepEqual(fill(once).entries,once.entries);
  }
});
test('fill remaining adds to the phase its hours show in, on top of what it has',()=>{
  const settings={visibleDays:[0,1],leaveWeeks:{}},phase={id:'c',name:'Courses'};
  const p={...baseProject,tasks:[{id:'general',name:'General'},phase],taskEntries:{c:{[W]:{0:2}}}};
  const saved=T.fillRemainingRecord(p,W,[0,1],[],[p],settings);
  assert.deepEqual(saved.taskEntries,{c:{[W]:{0:7.6,1:7.6}}});
  assert.deepEqual(saved.entries,{});
});
test('a plan set from this week onwards leaves an unlimited past unlimited',()=>{
  const p={...baseProject,resourcedHours:null,entries:{[PREV]:{0:7.5,1:7.5}}};
  for(const saved of [editProjectRecord(p,fields(),'onwards',W),restoreProjectRecord(p,fields(),'onwards',W)]){
    assert.equal(weeklyPlan(saved,PREV),null);
    assert.equal(projectMetrics(saved,PREV,{}).status,'unlimited');
    assert.equal(weeklyPlan(saved,W),10);
    // null is stored, so the past stays unlimited after a reload.
    assert.equal(weeklyPlan(migrateBackup({projects:[saved]}).projects[0],PREV),null);
  }
});
test('reusing a project or making it one-time keeps its past hours on their weeks',()=>{
  const p={...baseProject,entries:{'2026-06-01':{0:4}},tasks:[{id:'general',name:'General'},{id:'t1',name:'Build'}],taskEntries:{t1:{'2026-06-08':{1:2}}},hiddenOnwardsFrom:'2026-06-15'};
  const f={tasks:p.tasks};
  const reused=restoreProjectRecord(p,fields(f),'onwards',W);
  const converted=editProjectRecord({...p,hiddenOnwardsFrom:null},oneTime(f),'onwards',W);
  for(const saved of [reused,converted]){
    assert.equal(isVisible(saved,'2026-06-01'),true);
    assert.equal(isVisible(saved,'2026-06-08'),true);
    assert.equal(isVisible(saved,'2026-06-22'),false);
    assert.equal(weeklyPlan(saved,'2026-06-01'),8);
  }
});
test('shortening a one-time project keeps weeks with logged hours on the timesheet',()=>{
  const THIRD='2026-07-27',FIFTH='2026-08-10';
  const tasks=[{id:'general',name:'General'},{id:'t1',name:'Build'}];
  const p={...createProjectRecord(oneTime({durationWeeks:5,tasks}),'onwards',W,'o','now'),entries:{[THIRD]:{0:8}},taskEntries:{t1:{[FIFTH]:{1:2}}}};
  const short=editProjectRecord(p,oneTime(),'onwards',W);
  assert.deepEqual([W,NEXT,THIRD,'2026-08-03',FIFTH,'2026-08-17'].map((key)=>isVisible(short,key)),[true,false,true,false,true,false]);
  // The plan still follows the new length, and a second edit changes nothing.
  assert.deepEqual(short.weeklyOverrides,{[W]:20});
  assert.equal(isVisible(editProjectRecord(short,oneTime({hours:12}),'onwards',W),THIRD),true);
  // A week that was hidden on purpose stays hidden, hours or not.
  assert.equal(isVisible(editProjectRecord({...p,hiddenWeeks:[THIRD]},oneTime(),'onwards',W),THIRD),false);
});
const sheet=(weekKey,dailyHours)=>({format:'timesheet',weekKey,projects:[{name:'Plans',dailyHours,totalHours:3}]});
const bring=(projects,result)=>importProjects({projects,settings:{}},result,result.projects,W).projects[0];
test('hours imported for a week before the project started show on that week',()=>{
  const first=bring([],sheet(W,{0:1}));
  const both=bring([first],sheet(PREV,{0:1,1:2}));
  assert.equal(projectMetrics(both,PREV,{}).logged,3);
  assert.equal(isVisible(both,PREV),true);
  assert.equal(isVisible(both,'2026-06-29'),false);
});
test('hours imported after a one-time project ended survive an edit to its hours',()=>{
  const ended={...createProjectRecord(oneTime(),'onwards','2026-06-01','o','now'),name:'Plans'};
  const p=bring([ended],sheet(W,{0:5}));
  const saved=editProjectRecord(p,oneTime({hours:12}),'onwards',W);
  assert.equal(isVisible(saved,W),true);
  assert.equal(isVisible(saved,PREV),false);
  assert.equal(isVisible(saved,NEXT),false);
});
test('hours imported where a project was hidden show there and nowhere else',()=>{
  const p={...baseProject,name:'Plans',hiddenOnwardsFrom:PREV};
  const saved=bring([p],sheet(NEXT,{0:1}));
  assert.deepEqual([PREV,W,NEXT,LATER].map((w)=>isVisible(saved,w)),[false,false,true,false]);
  assert.equal(isVisible(bring([{...baseProject,name:'Plans',hiddenWeeks:[W]}],sheet(W,{0:1})),W),true);
  // An empty timesheet row does not bring a hidden project back.
  assert.equal(isVisible(bring([p],sheet(NEXT,{})),NEXT),false);
});
test('importing one week of plans changes only that week',()=>{
  const p={...baseProject,name:'Plans',resourcedHours:10};
  const saved=bring([p],{format:'resourcing',weekKey:W,projects:[{name:'Plans',resourcedHours:4}]});
  assert.deepEqual([PREV,W,NEXT].map((w)=>weeklyPlan(saved,w)),[10,4,10]);
});
}
{
const M=await import('../src/lib/activityMatch.js');
const Q=await import('../src/lib/quickEntry.js');
const U=await import('../src/lib/utils.js');
const docs=[{id:'qrg',name:'Quick reference guides (QRGs)'},{id:'ug',name:'User guide'},{id:'faq',name:'FAQ'}];
test('H:MM time named for two costings is shared, not given to one',()=>{
  for(const time of ['1:20','0:40','0:10','2:50','7:35']){
    const total=parseHours(time).value,{split}=M.resolveEntryActivities('QRG and user guide',docs,null,total);
    assert.deepEqual(Object.keys(split).sort(),['qrg','ug'],time);
    assert.ok(Math.abs(split.qrg-split.ug)<0.02,time);
    assert.ok(Math.abs(split.qrg+split.ug-total)<1e-9,time);
  }
  const three=M.resolveEntryActivities('QRG, user guide and FAQ',docs,null,parseHours('1:20').value).split;
  assert.equal(Object.keys(three).length,3);
});
const head='TimeCode,Task,M13 Jul,T14 Jul,W15 Jul,T16 Jul,F17 Jul,Total Logged Hours';
const days=(...rows)=>parseCSV([head,'Project Alpha,,,,,,,',...rows].join('\n')).projects[0];
test('a timesheet import leaves blank days blank',()=>{
  const p=days(',Delivery,1:00,2:00,,,,3:00');
  assert.deepEqual(p.dailyHours,{0:1,1:2});
  assert.equal(p.totalHours,3);
  assert.deepEqual(days(',Delivery,,2:00,,1:30,,3:30').dailyHours,{1:2,3:1.5});
  assert.deepEqual(days(',Delivery,,,,,4:00,4:00').dailyHours,{4:4});
  // Only a total: it belongs to no day.
  assert.deepEqual(days(',Delivery,,,,,,3:00').dailyHours,{});
  assert.deepEqual(days(',Delivery,1:00,,,,1:00,2:00',',Review,,1:15,,,,1:15').dailyHours,{0:1,4:1,1:1.25});
});
test('a pasted row that sits one column off its headers is still read whole',()=>{
  const right=days(',Delivery,,1:00,2:00,,,1:00,4:00');
  assert.deepEqual(right.dailyHours,{0:1,1:2,4:1});
  assert.equal(right.totalHours,4);
  assert.deepEqual(days('Delivery,1:00,2:00,,,,3:00').dailyHours,{0:1,1:2});
});
test('quick entry refuses “today” on another week instead of picking a day',()=>{
  const ctx={projects:[{id:'a',name:'Acme',entries:{}}],week:'2026-11-16',days:[0,1,2,3,4],leave:[],capacityByDay:[7.6,7.6,7.6,7.6,7.6]};
  const run=(text,todayIndex)=>Q.resolveQuickEntry(Q.parseQuickEntry(text),{...ctx,todayIndex});
  assert.match(run('2h acme today',null).error,/“today” only works on the current week/);
  assert.equal(run('2h acme today',3).ops[0].day,3);
  assert.equal(run('2h acme yesterday',3).ops[0].day,2);
  assert.equal(run('2h acme',null).ops[0].day,0);
});
test('an hours box is changed only when its text is',()=>{
  const value=parseHours('1:20').value;
  assert.equal(U.hoursTextChanged('1.33',value),false);
  assert.equal(U.hoursTextChanged('',undefined),false);
  assert.equal(U.hoursTextChanged(' 1.33 ',value),false);
  assert.equal(U.hoursTextChanged('1.5',value),true);
  assert.equal(U.hoursTextChanged('',value),true);
});
}
{
const N=await import('../src/lib/entryNotes.js');
const W='2026-07-13';
test('an entry card’s note is saved only on logged hours, with a costing pick the card kept',()=>{
  const bare={...baseProject};
  assert.equal(N.saveEntryNoteRecord(bare,null,W,0,'Kick-off','qrg'),bare);
  const logged={...baseProject,entries:{[W]:{0:4}}};
  const saved=N.saveEntryNoteRecord(logged,null,W,0,'Kick-off','qrg');
  assert.equal(entryNote(saved,null,W,0),'Kick-off');
  assert.equal(N.entryActivityTag(saved,null,W,0),'qrg');
  // A pick made since wins over the one the card kept.
  assert.equal(N.entryActivityTag(N.saveEntryNoteRecord(N.setActivityTagRecord(logged,null,W,0,'ug'),null,W,0,'Kick-off','qrg'),null,W,0),'ug');
});
}
{
const {holdGroups}=await import('../src/lib/projectGrouping.js');
const W='2026-07-13';
test('held groups keep each row’s place with its latest hours and drop deleted projects',()=>{
  const at=(id,hours)=>({...baseProject,id,entries:{[W]:{0:hours}}});
  const groups=categoriseProjects([at('a',1),at('b',9)],'usage',W,{});
  const now=[at('a',9)];
  const held=holdGroups(groups,now);
  assert.deepEqual(held.map((g)=>[g.key,g.projects]),[['under',now]]);
});
}
{
const {isNewerSession,oneAtATime,restoreSession,sameFile}=await import('../src/lib/session.js');
test('a stored copy is newer only when it has a revision this tab never saw',()=>{
  assert.equal(isNewerSession(null,[]),false);
  assert.equal(isNewerSession({data:{}},['a']),false);
  assert.equal(isNewerSession({revision:'a'},['a','b']),false);
  assert.equal(isNewerSession({revision:'c'},['a','b']),true);
});
test('sessions stored before revisions restore with their data, file and saved state',()=>{
  const data=backupPayload([{...baseProject}],{theme:'dark'});
  const old=restoreSession({data,fileHandle:{name:'T.json'},savedSignature:workspaceSignature(data),lastSavedAt:5},{projects:[],settings:{}});
  assert.equal(old.data.projects[0].id,'p1');
  assert.equal(old.saved,old.signature);
  assert.equal(old.attachedName,'T.json');
  assert.equal(old.savedAt.getTime(),5);
  const blank={projects:[],settings:{}};
  assert.equal(restoreSession(null,blank).data,blank);
});
await asyncTest('file saves still run, once, where the browser has no locks',async()=>{
  let runs=0;
  assert.equal(await oneAtATime(async()=>{runs+=1;return 'saved'}),'saved');
  await assert.rejects(oneAtATime(async()=>{runs+=1;throw new Error('disk')}),/disk/);
  assert.equal(await sameFile({isSameEntry:async()=>true},{}),true);
  assert.equal(await sameFile({isSameEntry:async()=>{throw new Error('gone')}},{}),false);
  assert.ok(runs>=2);
});
}
