import test from 'node:test'; import assert from 'node:assert/strict';
import { sentences, continues } from '../app/engine/text.js';
test('one sentence per item', () => assert.deepEqual(sentences('Hello there. How are you? I’m fine! 51 feet long.'), ['Hello there.', 'How are you?', 'I’m fine!', '51 feet long.']));
test('abbreviations, initials and decimals stay whole', () => assert.deepEqual(sentences('Dr. Smith met J. Lee at 3.5 miles. So did I. Good.'), ['Dr. Smith met J. Lee at 3.5 miles.', 'So did I.', 'Good.']));
test('text without punctuation is kept', () => assert.deepEqual(sentences('and then we'), ['and then we']));
test('nothing is lost', () => { const t = 'Yeah. "Now, listen." Okay... Fine, e.g. This one? Yes'; assert.equal(sentences(t).join(' '), t); });
test('a sentence cut by a pause is joined again', () => {
  assert.ok(continues('new content such as text.', 'images, audio or video.')); assert.ok(continues('the thing was,', 'Fifty-one feet'));
  assert.ok(!continues('That was the pocket model.', 'Okay.'));
});
