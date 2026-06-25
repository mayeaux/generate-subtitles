// No-network unit tests for the Pegasus VTT parsing/conversion helpers.
// Run with: node transcribe/transcribe-pegasus.test.js
const assert = require('assert');
const { cleanVtt, vttToSrt, vttToTxt } = require('./transcribe-pegasus');

const RAW = '```vtt\nWEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello world.\n\n00:00:04.000 --> 00:00:07.500\nSecond line here.\n```';

const vtt = cleanVtt(RAW);

// cleanVtt strips the markdown fence and keeps a valid WEBVTT header
assert.ok(vtt.startsWith('WEBVTT'), 'cleaned VTT should start with WEBVTT');
assert.ok(!vtt.includes('```'), 'cleaned VTT should not contain code fences');

// cleanVtt should add a header if Pegasus omits it
assert.ok(cleanVtt('00:00:01.000 --> 00:00:02.000\nHi.').startsWith('WEBVTT'), 'missing header is added');

const srt = vttToSrt(vtt);
assert.ok(srt.startsWith('1\n'), 'SRT should start with cue number 1');
assert.ok(srt.includes('00:00:01,000 --> 00:00:04,000'), 'SRT uses comma decimal separators');
assert.ok(srt.includes('2\n00:00:04,000 --> 00:00:07,500'), 'second cue is numbered 2');
assert.ok(srt.includes('Hello world.'), 'SRT keeps the text');

// stray SRT-style cue numbers before a timestamp are stripped from the VTT
const withNumbers = cleanVtt('WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nHi.\n\n2\n00:00:02.000 --> 00:00:04.000\nBye.');
assert.ok(!/^1$/m.test(withNumbers), 'stray cue number 1 is removed');
assert.ok(!/^2$/m.test(withNumbers), 'stray cue number 2 is removed');
assert.ok(withNumbers.includes('00:00:00.000 --> 00:00:02.000'), 'timestamps are preserved');
// and the resulting SRT numbers cues exactly once
const srtFromNumbers = vttToSrt(withNumbers);
assert.ok(srtFromNumbers.startsWith('1\n00:00:00,000'), 'SRT numbers the first cue once');
assert.ok(/2\n00:00:02,000/.test(srtFromNumbers), 'SRT numbers the second cue once');

const txt = vttToTxt(vtt);
assert.ok(!/-->/.test(txt), 'TXT contains no timestamps');
assert.ok(!txt.includes('WEBVTT'), 'TXT drops the WEBVTT header');
assert.strictEqual(txt.trim(), 'Hello world.\nSecond line here.', 'TXT is just the spoken lines');

console.log('transcribe-pegasus helpers: all assertions passed');
