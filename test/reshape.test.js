// The wizard's reshaping tools: turning, moving, resizing and editing corners of a plot outline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { area, rotateAbout, translate, scaleToArea, sideLength, setSideLength, insertCorner, removeCorner } from '../public/shapes.js';

const sq = [[0, 0], [10, 0], [10, 20], [0, 20]]; // 10 m by 20 m
const near = (a, b, d = 1e-9) => assert.ok(Math.abs(a - b) < d, `${a} ≈ ${b}`);

test('turning about a point keeps sizes, and a full turn comes back', () => {
  const t = rotateAbout(sq, [0, 0], 90);
  near(t[1][0], 0); near(t[1][1], 10);
  near(area(t), 200);
  rotateAbout(rotateAbout(sq, [3, 4], 37), [3, 4], -37).forEach((p, i) => { near(p[0], sq[i][0]); near(p[1], sq[i][1]); });
  assert.deepEqual(translate(sq, [1, -2])[2], [11, 18]);
});

test('a plot can be made bigger or smaller to an exact area, keeping its proportions', () => {
  const big = scaleToArea(sq, 800);
  near(area(big), 800, 1e-6);
  near(sideLength(big, 1) / sideLength(big, 0), 2, 1e-9);
  assert.deepEqual(scaleToArea(sq, 0), sq);
});

test('setting a side length stretches a four-cornered plot and keeps it a rectangle', () => {
  const wide = setSideLength(sq, 0, 15);
  near(sideLength(wide, 0), 15);
  near(sideLength(wide, 1), 20);
  near(sideLength(wide, 2), 15);
  near(area(wide), 300);
  // An irregular plot: only the far corner of that side moves.
  const odd = [[0, 0], [10, 0], [12, 8], [4, 12], [-2, 6]];
  const longer = setSideLength(odd, 1, 10);
  near(sideLength(longer, 1), 10);
  assert.deepEqual(longer[3], odd[3]);
});

test('corners can be added halfway along a side and removed, down to three', () => {
  const five = insertCorner(sq, 1);
  assert.equal(five.length, 5);
  assert.deepEqual(five[2], [10, 10]);
  near(area(five), 200);
  assert.equal(removeCorner(five, 2).length, 4);
  assert.equal(removeCorner([[0, 0], [1, 0], [0, 1]], 0).length, 3);
});
