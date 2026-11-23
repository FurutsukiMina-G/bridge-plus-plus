import {test} from 'node:test';
import assert from 'node:assert/strict';
import {OLDER_AFTER_MS,splitByAge,rangeBetween} from '../app/ui/session-groups.js';

const NOW=Date.parse('2026-11-23T12:00:00Z'),ago=ms=>new Date(NOW-ms).toISOString();

test('sessions untouched for seven days fold away; running and open ones stay visible',()=>{
  const rows=[
    {id:'a',updatedAt:ago(60_000)},
    {id:'b',updatedAt:ago(OLDER_AFTER_MS-1)},
    {id:'c',updatedAt:ago(OLDER_AFTER_MS)},
    {id:'d',updatedAt:ago(OLDER_AFTER_MS*3),status:'running'},
    {id:'e',updatedAt:ago(OLDER_AFTER_MS*4)},
    {id:'f',updatedAt:'not a date'}
  ];
  const {recent,older}=splitByAge(rows,{now:NOW,pinned:s=>s.status==='running'||s.id==='e'});
  assert.deepEqual(recent.map(s=>s.id),['a','b','d','e','f']);
  assert.deepEqual(older.map(s=>s.id),['c']);
  assert.deepEqual(splitByAge([],{now:NOW}),{recent:[],older:[]});
});

test('shift-click selects the shown rows between the anchor and the clicked row in either direction',()=>{
  const order=['a','b','c','d','e'];
  assert.deepEqual(rangeBetween(order,'b','d'),['b','c','d']);
  assert.deepEqual(rangeBetween(order,'d','b'),['b','c','d']);
  assert.deepEqual(rangeBetween(order,'c','c'),['c']);
  // The anchor scrolled out of view or was deleted: only the clicked row.
  assert.deepEqual(rangeBetween(order,'gone','d'),['d']);
});
