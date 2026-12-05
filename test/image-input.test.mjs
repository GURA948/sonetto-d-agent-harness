import assert from 'node:assert/strict';
import test from 'node:test';
import { admittedImages, IMAGE_LIMITS, validateImages } from '../dist/image-input.js';
import { makePng, solidWithText } from '../trial/png.mjs';

const encode = (bytes) => bytes.toString('base64');
const png = (width = 48, height = 24, text = 'K7H4') => solidWithText(width, height, [20, 24, 30], text);
const image = (bytes = png(), overrides = {}) => ({ data: encode(bytes), mimeType: 'image/png', name: 'synthetic-shot.png', ...overrides });

function code(fn, expected, status) {
  assert.throws(fn, (error) => error?.code === expected && (status === undefined || error.status === status));
}

test('valid PNG input reports source dimensions, bytes and a canonical hash', () => {
  const bytes = png(64, 32, 'K7H4');
  const [valid] = validateImages([image(bytes)]);
  assert.equal(valid.width, 64);
  assert.equal(valid.height, 32);
  assert.equal(valid.bytes, bytes.byteLength);
  assert.equal(valid.mimeType, 'image/png');
  assert.equal(valid.name, 'synthetic-shot.png');
  assert.match(valid.sha256, /^[a-f0-9]{64}$/);
  assert.equal(valid.data, encode(bytes));
});

test('input shape, count, byte, total and name limits fail before any turn exists', () => {
  assert.deepEqual(validateImages([]), []);
  code(() => validateImages(null), 'invalid_images');
  code(() => validateImages({ data: encode(png()) }), 'invalid_images');
  code(() => validateImages([{ ...image(), unexpected: true }]), 'invalid_images');
  code(() => validateImages([image(png()), image(png())], { ...IMAGE_LIMITS, maxImagesPerMessage: 1 }), 'too_many_images', 413);
  code(() => validateImages([image(png())], { ...IMAGE_LIMITS, maxImageBytes: 16 }), 'image_too_large', 413);
  code(() => validateImages([image(png()), image(png())], { ...IMAGE_LIMITS, maxMessageImageBytes: 100 }), 'image_message_too_large', 413);
  code(() => validateImages([image(png(), { name: 'bad\u0000name.png' })]), 'image_name_invalid');
  code(() => validateImages([image(png(), { name: '' })]), 'image_name_invalid');
});

test('declared type must match bytes and unsupported declared types are refused', () => {
  code(() => validateImages([image(png(), { mimeType: 'image/jpeg' })]), 'image_type_mismatch', 415);
  code(() => validateImages([image(png(), { mimeType: 'image/tiff' })]), 'image_type_unsupported', 415);
});

test('truncated, non-canonical and metadata-free payloads are corrupt', () => {
  const bytes = png();
  code(() => validateImages([image(bytes.subarray(0, bytes.length - 12))]), 'image_corrupt');
  code(() => validateImages([image(Buffer.concat([Buffer.alloc(8), bytes.subarray(8)]))]), 'image_corrupt');
  code(() => validateImages([image(png(), { data: `${encode(bytes)}=` })]), 'image_corrupt');
  code(() => validateImages([image(png(), { data: `${encode(bytes).slice(0, 24)} ${encode(bytes).slice(24)}` })]), 'image_corrupt');
});

test('a valid GIF header is accepted and its dimensions are read', () => {
  const gif = Buffer.from('474946383961010001000000003b', 'hex');
  const [valid] = validateImages([image(gif, { mimeType: 'image/gif', name: 'dot.gif' })]);
  assert.equal(valid.width, 1);
  assert.equal(valid.height, 1);
  assert.equal(valid.bytes, gif.byteLength);
});

test('admission event metadata is extracted only from user messages', () => {
  const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png', width: 10, height: 20, bytes: 300, name: 'a.png' };
  const event = { type: 'user/message', data: { content: [{ type: 'text', text: 'x' }, { type: 'image', attachment }] } };
  assert.deepEqual(admittedImages(event), [{
    attachmentId: attachment.attachmentId, mediaType: 'image/png', name: 'a.png', width: 10, height: 20, bytes: 300,
  }]);
  assert.equal(admittedImages({ type: 'assistant/message', data: { message: { content: [{ type: 'image', attachment }] } } }), undefined);
  code(() => admittedImages({ type: 'user/message', data: { content: [{ type: 'image', attachment: { ...attachment, attachmentId: 'not-a-hash' } }] } }), 'image_admission_invalid');
});

test('the source hash is stable for identical bytes and differs for another image', () => {
  const first = validateImages([image(png(32, 32, 'A'))])[0];
  const same = validateImages([image(png(32, 32, 'A'))])[0];
  const other = validateImages([image(png(32, 32, 'B'))])[0];
  assert.equal(first.sha256, same.sha256);
  assert.notEqual(first.sha256, other.sha256);
});

test('PNG writer fixture itself is a decodable raster header', () => {
  const one = makePng(2, 3, [0, 0, 0]).encode();
  const [valid] = validateImages([image(one, { name: 'tiny.png' })]);
  assert.deepEqual([valid.width, valid.height], [2, 3]);
});