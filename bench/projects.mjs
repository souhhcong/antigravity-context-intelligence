// Standalone Node and data projects. Only setupFixtures and turns enter the
// workspace. Reference expectations stay with the host verifier.
const files = (entries) => Object.entries(entries).map(([path, content]) => ({ path, content }));
const task = (id, turns, fixtures, verify, tier = 'C') => ({
  id, tier, standalone: true, suites: ['full', 'projects'], allowEdits: Boolean(verify.requireModifiedFiles),
  description: turns.at(-1), turns, setupFixtures: fixtures, verify,
});

function repair(id, name, source, request, checks, extras = {}) {
  const path = name + '.mjs';
  return task(id, [request + ' Update ' + path + ' and keep the named export ' + name + '.'],
    files({ [path]: source, ...extras }), {
      requireModifiedFiles: [path],
      nodeEval: "import assert from 'node:assert/strict'; import { " + name + " as f } from './" + path + "'; " + checks,
    });
}

function trace(id, sources, request, expected, preliminary = []) {
  return task(id, [...preliminary, request + ' Respond only with JSON.'], files(sources),
    { answerJson: expected }, preliminary.length ? 'B' : 'A');
}

function testTask(id, source, request, mutations) {
  const path = 'spec.test.mjs';
  return task(id, [request + ' Create spec.test.mjs using node:test and node:assert/strict. Leave lib.mjs unchanged.'],
    files({ 'lib.mjs': source }), {
      requireModifiedFiles: [path], forbidModifiedFiles: ['lib.mjs'], testFiles: [path],
      mutationChecks: mutations.map(([label, wrapper]) => ({
        label, wrapper, file: 'lib.mjs', replaceExport: 'compute', testFiles: [path],
      })),
    });
}

function ledger(id, path, fillerLine, changes, question, expected) {
  return task(id, ['Inspect ' + path + ' and explain the record format. Use read-only helpers if useful.',
    question + ' Respond only with JSON.'], [{
    kind: 'repeatedLog', repeat: 12000, path, fillerLine,
    injectLines: changes.map(([at, line]) => ({ at, line })),
  }], { answerJson: expected });
}

export const projects = [
  repair('calendar-union', 'merge',
    'export function merge(ranges) { return ranges.sort((a,b)=>a[0]-b[0]); }',
    'Merge overlapping or touching numeric intervals into ascending, disjoint [start,end] pairs without mutating the input.',
    'const a=[[9,12],[1,5],[2,3],[5,7],[10,11]]; const copy=structuredClone(a); assert.deepEqual(f(a),[[1,7],[9,12]]); assert.deepEqual(a,copy); assert.deepEqual(f([]),[]); assert.deepEqual(f([[0,1],[3,5],[1,3]]),[[0,5]]);'),
  repair('inventory-events', 'stock',
    'export function stock(events) { return Object.fromEntries(events.map(e=>[e.sku,e.delta])); }',
    'Aggregate integer deltas per SKU into a plain object. Count only the first event for each globally unique id. Keep zero balances.',
    "assert.deepEqual(f([]),{}); assert.deepEqual(f([{id:1,sku:'a',delta:2},{id:2,sku:'a',delta:-2},{id:1,sku:'b',delta:8},{id:3,sku:'b',delta:3}]),{a:0,b:3}); assert.deepEqual(f([{id:0,sku:'constructor',delta:2}]),{constructor:2});"),
  repair('queue-batches', 'batch',
    'export function batch(items,size) {return [items.splice(0,size)]}',
    'Split an array into consecutive groups of at most size. Keep the final partial group, leave the input unchanged and throw RangeError for nonpositive or noninteger sizes.',
    'const a=[1,2,3,4,5]; assert.deepEqual(f(a,2),[[1,2],[3,4],[5]]); assert.deepEqual(a,[1,2,3,4,5]); assert.deepEqual(f([],1),[]); for(const n of [0,-3,1.5]) assert.throws(()=>f(a,n),RangeError);'),
  repair('search-unicode', 'indexOfTerm',
    'export function indexOfTerm(list,query) {return list.indexOf(query)}',
    'Find the first matching string index or -1. Trim surrounding whitespace, normalize canonical Unicode equivalents and ignore case on both sides. Preserve accents.',
    "assert.equal(f([' Café ','CAFÉ'],' café '),0); assert.equal(f(['café'],'cafe'),-1); assert.equal(f(['a',' B '],'b'),1); assert.equal(f([],'x'),-1);"),
  repair('config-inheritance', 'resolve',
    "import {defaults} from './defaults.mjs'; export function resolve(user) { return { ...defaults, ...user }; }",
    'Merge user settings with defaults, including the nested panel. Null or undefined properties inherit defaults. Respect false, zero and empty strings. Return a fresh panel object.',
    "assert.deepEqual(f({panel:{width:0},enabled:false,title:''}),{panel:{width:0,height:30},enabled:false,title:''}); const a=f({panel:null,title:null}); a.panel.width=1; assert.deepEqual(f({}),{panel:{width:40,height:30},enabled:true,title:'Home'}); assert.equal(f({panel:{height:null}}).panel.height,30);",
    { 'defaults.mjs': "export const defaults={enabled:true,panel:{width:40,height:30},title:'Home'};" }),
  repair('routing-lookup', 'route',
    "import {routes} from './routes.mjs'; export function route(path){return routes.find(([p])=>path.startsWith(p))?.[1]}",
    'Select the longest matching route prefix on a whole path segment boundary, ignoring the query string. Use the root route as fallback.',
    "assert.equal(f('/news/2026/item?x=1'),'archive'); assert.equal(f('/newspaper'),'home'); assert.equal(f('/news?x=/2026'),'feed'); assert.equal(f('/news/20260'),'feed');",
    { 'routes.mjs': "export const routes=[['/','home'],['/news','feed'],['/news/2026','archive']];" }),
  repair('async-pipeline', 'pipeline',
    'export async function pipeline(value,steps){ steps.forEach(async fn=>{value=await fn(value)}); return value; }',
    'Refactor the pipeline to await each sync or async step in sequence, passing each result to the next. Stop and propagate the original exception on failure.',
    "assert.equal(await f(3,[async x=>x+1,x=>x*2]),8); assert.equal(await f(8,[]),8); let called=false; const err=new Error('stop'); await assert.rejects(f(1,[async()=>{throw err},()=>{called=true}]),e=>e===err); assert.equal(called,false);"),
  repair('build-dependencies', 'order',
    'export function order(graph,entry){return Object.keys(graph)}',
    'Return the depth-first build order for entry, visiting listed dependencies left to right before their dependent, emitting each reachable node once. Throw on reachable cycles. Every node has an array.',
    "assert.deepEqual(f({a:['c','b'],b:['d'],c:['d'],d:[],e:['e']},'a'),['d','c','b','a']); assert.throws(()=>f({x:['y'],y:['x']},'x')); assert.deepEqual(f({a:[]},'a'),['a']);"),
  repair('csv-escaping', 'row',
    "export function row(fields){return fields.join(',')}",
    'Serialize one array of strings as CSV without a trailing newline. Quote only fields containing a comma, double quote, CR or LF, doubling embedded quotes.',
    `assert.equal(f(['a','b,c','"x"','']),'a,"b,c","""x""",'); assert.equal(f(['a\\nb','c\\rd']),'"a\\nb","c\\rd"'); assert.equal(f([]),'');`),
  repair('rolling-window', 'average',
    'export function average(values,k){return values.map(x=>x/k)}',
    'Return one arithmetic mean for each complete sliding window of positive integer size k. Use a running sum and leave inputs unchanged.',
    'const a=[1,2,6,-2]; assert.deepEqual(f(a,2),[1.5,4,2]); assert.deepEqual(a,[1,2,6,-2]); assert.deepEqual(f([1],3),[]); assert.deepEqual(f([4,0],1),[4,0]);'),
  trace('trace-package', {
    'package.json': '{"scripts":{"start":"node src/start.mjs","test":"node dev.mjs"}}',
    'src/start.mjs': "import {launch} from './app.mjs'; launch();",
    'src/app.mjs': "import {emit} from '../io.mjs'; export function launch(){emit('boot')}",
    'io.mjs': 'export const emit=console.log;', 'dev.mjs': "console.log('mock');",
  }, 'Follow npm start to the module defining emit. List repository-relative module paths in call order as an array.',
  ['src/start.mjs', 'src/app.mjs', 'io.mjs']),
  trace('trace-tariff', {
    'shipping.mjs': "import {rates} from './rates.mjs'; export const fee=(zone,grams)=>Math.ceil(grams/500)*rates[zone];",
    'rates.mjs': 'export const rates={A:90,B:130};',
    'orders.json': '[["B",501],["A",1000],["B",0],["A",1201]]',
  }, 'Give the shipping fee for each order in file order as an array of integers.', [260, 180, 0, 270],
  ['Read shipping.mjs and identify the rounding rule.']),
  trace('trace-theme', {
    'base.json': '{"ink":"#132","paper":"#ffe","border":"#abc"}',
    'night.json': '{"ink":"#eee","paper":"#123"}',
    'tenant.json': '{"paper":"#213","border":null}',
    'theme.mjs': 'export function theme(base,night,tenant){return {...base,...tenant,...night}}',
  }, 'Apply theme.mjs to the three corresponding JSON files and return the resulting object.',
  { ink:'#eee', paper:'#123', border:null }),
  trace('trace-workflow', {
    'machine.json': '{"draft":{"send":"queued"},"queued":{"fail":"draft","accept":"sent"},"sent":{"archive":"done"}}',
    'events.txt': 'send fail archive send accept send archive',
    'reduce.mjs': 'export const next=(table,state,event)=>table[state]?.[event]??state;',
  }, 'Starting in draft, apply reduce.mjs for each whitespace-separated event. Give the states after each event as an array.',
  ['queued', 'draft', 'draft', 'queued', 'sent', 'sent', 'done'], ['Explain how missing transitions are handled.']),
  trace('trace-migrations', {
    'release.json': '{"skip":["003"],"applied":["001"]}',
    'migrations/001.sql':'CREATE TABLE demo(id INT);', 'migrations/002.sql':'ALTER TABLE demo ADD label TEXT;',
    'migrations/003.sql':'DROP TABLE demo;', 'migrations/010.sql':'CREATE INDEX idx ON demo(id);',
  }, 'List filenames only for pending migrations, excluding skipped and applied IDs, in ascending numeric order as an array.',
  ['002.sql', '010.sql']),
  testTask('tests-boundaries', 'export function compute(n){return n>=10 && n<20}',
    'Test compute on integer inputs. Check both boundaries of the half-open interval and interior and exterior values.',
    [['lower', '()=>n=>n>10 && n<20'], ['upper', '()=>n=>n>=10 && n<=20'], ['interior', '()=>n=>n===10']]),
  testTask('tests-fallback', 'export function compute(value){return value ?? 42}',
    'Test the nullish fallback and preservation of falsy values in compute.',
    [['falsy', '()=>v=>v||42'], ['null', '()=>v=>v===undefined?42:v'], ['undefined', '()=>v=>v===null?42:v']]),
  ledger('ledger-cancellations', 'bookings.log', 'heartbeat', [
    [5, 'reserve R8 4'], [802, 'reserve R1 7'], [4900, 'cancel R8'], [11998, 'reserve R2 2'],
  ], 'Return an object mapping each still-active reservation ID to its numeric seat count.', {R1:7, R2:2}),
  ledger('ledger-sensors', 'sensors.csv', 'idle,0', [
    [0, 'west,-8'], [840, 'east,-4'], [7483, 'west,-12'], [11999, 'east,5'],
  ], 'Excluding idle rows, return the maximum reading by station as an object.', {west:-8, east:5}),
  ledger('ledger-releases', 'deploy.log', 'probe OK', [
    [18, 'api deploy b17'], [768, 'web deploy b19'], [3210, 'api deploy b21'], [10476, 'api rollback b17'], [11913, 'web deploy b22'],
  ], 'Return an object mapping each service to its final active build ID after deploys and rollbacks.', {api:'b17', web:'b22'}),
];
