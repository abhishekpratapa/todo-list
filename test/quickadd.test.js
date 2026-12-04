// Wishes in the add bar and quick capture: a line starting with ~ or "wish:" is
// a wish, not a task (parseWish in src/quickadd.js), and a backslash keeps the
// marker literal, as for the other markers. The task parsing itself is tested
// through the API in api-v1.test.js.

import assert from 'node:assert/strict';
import test from 'node:test';
import './support/helpers.js';

const { parseQuickAdd, parseWish } = await import('../src/quickadd.js');
const { isWishLine } = await import('../public/aspiration-forms.js');

test('a line starting with ~ or "wish:" is a wish, its marker taken off', () => {
  assert.deepEqual(parseWish('~ add a typing habit'), { text: 'add a typing habit' });
  assert.deepEqual(parseWish('~add a typing habit'), { text: 'add a typing habit' });
  assert.deepEqual(parseWish('  wish: learn the cello  '), { text: 'learn the cello' });
  assert.deepEqual(parseWish('Wish:stretch'), { text: 'stretch' }, 'in any case');
  assert.deepEqual(parseWish('~'), { text: '' }, 'still a wish, just not one that says anything yet');
});

test('anything else is a task, and a backslash keeps the marker as part of its title', () => {
  for (const line of ['add a typing habit', 'Buy ~2kg of flour', 'wishlist for the party', 'wishes: none', '\\~ 5 minutes', '\\wish: list', '', null]) {
    assert.equal(parseWish(line), null, line);
  }
  assert.equal(parseQuickAdd('\\~ 5 minutes of nothing').title, '~ 5 minutes of nothing');
  assert.equal(parseQuickAdd('\\wish: list').title, 'wish: list');
});

test('the page decides where to send a line by the same rule', () => {
  for (const line of ['~ type faster', 'wish: type faster', ' ~x', 'WISH: x']) assert.equal(isWishLine(line), true, line);
  for (const line of ['type faster', '\\~ type faster', 'wishes', 'Buy ~2kg']) assert.equal(isWishLine(line), false, line);
  for (const line of ['~ type faster', 'wish: x', '\\~ x', 'x ~ y']) assert.equal(isWishLine(line), parseWish(line) !== null, line);
});
