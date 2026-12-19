import {describe, test} from 'node:test';
import {expect} from 'expect';
import {mkdtempSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {acquireInstanceLock} from './instance-lock.ts';

describe('instance lock', () => {
  test('acquire, refuse second holder, release, stale reclaim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-lock-'));
    const db = join(dir, 'atlas.db');
    const lock = acquireInstanceLock(db);
    expect(lock).not.toBeNull();
    expect(existsSync(`${db}.lock`)).toBe(true);
    // ---------------------------------------------------------------
    // 同一pidの再取得: holder === 自pidは古いものとして扱われ回収される。
    // 代わりにpid 1で他者の生存中holderを模擬する。
    // ---------------------------------------------------------------
    lock!.release();
    expect(existsSync(`${db}.lock`)).toBe(false);
    writeFileSync(`${db}.lock`, '1\n');
    expect(() => acquireInstanceLock(db)).toThrow(/多重|使用中/);
    // ------------------
    // 死んだpid（非常に大きく、ほぼ確実に未使用）は回収される。
    // ------------------
    writeFileSync(`${db}.lock`, '999999999\n');
    const lock2 = acquireInstanceLock(db);
    expect(lock2).not.toBeNull();
    lock2!.release();
  });
  test(':memory: needs no lock', () => {
    expect(acquireInstanceLock(':memory:')).toBeNull();
  });
});
