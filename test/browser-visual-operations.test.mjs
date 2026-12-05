import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBrowserCatalogCommand as parse } from '../dist/browser-operation-catalog.js';

const coordinate_scope = { document: 'doc-from-capture', viewport: 'view-from-capture' };

test('capture formats are exact and optional dimensions are independent bounded integers', () => {
  assert.deepEqual(parse('browser.capture', {}), {
    name: 'browser.capture', params: { image_format: 'jpeg' }, observeAfter: null,
  });
  assert.deepEqual(parse('browser.capture', { max_width: 1, image_format: 'png' })?.params, {
    image_format: 'png', max_width: 1,
  });
  assert.deepEqual(parse('browser.capture', { max_height: 4096 })?.params, {
    image_format: 'jpeg', max_height: 4096,
  });
  for (const bad of [
    { max_width: 4097 }, { max_height: 0 }, { max_width: '100' }, { max_height: 1.5 },
    { image_format: 'PNG' }, { image_format: 'webp' }, { image_format: null },
  ]) assert.equal(parse('browser.capture', bad), null);
});

test('challenge capture validates the same options and requires the full reference', () => {
  const target = { ref: 'widget-ref', scope: 'ref-scope', expected_document: 'doc' };
  const command = parse('browser.capture_challenge', { ...target, max_height: 1, image_format: 'png' });
  assert.deepEqual(command?.params, { ...target, max_height: 1, image_format: 'png' });
  assert.equal(command?.observeAfter, null);
  assert.equal(parse('browser.capture_challenge', { scope: 'ref-scope', expected_document: 'doc' }), null);
  assert.equal(parse('browser.capture_challenge', { ref: 'widget-ref', scope: 'ref-scope' }), null);
  assert.equal(parse('browser.capture_challenge', { ...target, max_height: 4097 }), null);
  assert.equal(parse('browser.capture_challenge', { ...target, expected_document: '' })?.params.expected_document, '');
});

test('click_at requires exact finite CSS coordinates, exact scope and case-sensitive buttons', () => {
  const point = { x: -0.25, y: 1.5 };
  const args = { point, coordinate_scope };
  assert.deepEqual(parse('browser.click_at', args)?.params, { ...args, button: 'left', clicks: 1 });
  const middle = parse('browser.click_at', { ...args, button: 'middle', double: true, observe_after: false });
  assert.deepEqual(middle?.params, { ...args, button: 'middle', clicks: 2 });
  assert.equal(middle?.observeAfter, null);
  assert.equal(parse('browser.click_at', { ...args, button: 'right', failure_context: '  opaque  ' })?.observeAfter?.failureContext, '  opaque  ');
  for (const bad of [
    { button: 'LEFT' }, { button: 'other' }, { point: { x: '0', y: 0 } },
    { point: { x: 0, y: Infinity } }, { point: { x: 0, y: 0, z: 0 } },
    { coordinate_scope: { document: 'doc' } }, { coordinate_scope: { ...coordinate_scope, other: '' } },
  ]) assert.equal(parse('browser.click_at', { ...args, ...bad }), null);
});

test('pointer_path preserves the entire valid path and checks point count, modes and hold time', () => {
  const points = Array.from({ length: 256 }, (_, index) => ({ x: index, y: index / 2 }));
  const args = { action: 'drag', points, coordinate_scope };
  assert.deepEqual(parse('browser.pointer_path', args)?.params, { ...args, motion_profile: 'subtle' });
  for (const action of ['click', 'hover', 'drag']) {
    const request = { ...args, action, points: points.slice(0, 1), click_hold_ms: 0 };
    assert.deepEqual(parse('browser.pointer_path', request)?.params, { ...request, motion_profile: 'subtle' });
  }
  const explicit = { ...args, click_hold_ms: 1000, motion_profile: 'natural', challenge_proof: '' };
  assert.deepEqual(parse('browser.pointer_path', explicit)?.params, explicit);
  for (const bad of [
    { action: 'Drag' }, { points: [] }, { points: [...points, points[0]] },
    { points: [points[0], { x: NaN, y: 0 }] }, { points: [points[0], null] },
    { motion_profile: 'Natural' }, { click_hold_ms: -1 }, { click_hold_ms: 1001 }, { click_hold_ms: 0.5 },
  ]) assert.equal(parse('browser.pointer_path', { ...args, ...bad }), null);
});
