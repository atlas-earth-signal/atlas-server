import assert from 'node:assert/strict';
import {test} from 'node:test';
import {alertTonePcm, parseWavPcm16, toDiscordPcm} from './discord-voice.ts';

function makeWav(sampleRate: number, channels: number, frames: number): Buffer {
  const dataSize = frames * channels * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames * channels; i++) {
    buffer.writeInt16LE(i % 1000, 44 + i * 2);
  }
  return buffer;
}

test('wav parsing and resampling to discord pcm', () => {
  const parsed = parseWavPcm16(makeWav(24_000, 1, 24_000));
  assert.equal(parsed.sampleRate, 24_000);
  assert.equal(parsed.channels, 1);
  const pcm = toDiscordPcm(parsed);
  assert.equal(pcm.length, 48_000 * 2);
});

test('alert tone is 0.7s of 48kHz stereo pcm', () => {
  const pcm = alertTonePcm();
  assert.equal(pcm.length, Math.floor(48_000 * 0.7) * 2);
  assert.ok(pcm.some(v => v !== 0));
});
