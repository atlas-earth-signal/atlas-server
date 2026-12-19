/* ==============================
   SSE滞留キューのテスト
   ============================== */
/* ------------------
   同期バースト（同一tickで数千件）で切断されず全件順序どおり
   届くこと、読まない受信者は猶予後に切断されること、ハード
   上限でメモリが有界であること、ハートビートが滞留を圧迫
   しないことを固定する。
   ------------------ */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {
  SSE_HARD_BYTE_LIMIT,
  SSE_HARD_FRAME_LIMIT,
  SSE_SOFT_FRAME_LIMIT,
  SseFrameQueue,
} from './sse-stream.ts';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const decode = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);
/* ------------------
   条件成立まで待つ。全テスト並行実行時はタイマーが大きく遅れる
   ため、固定時間のsleepで判定時刻を決め打ちしない。
   ------------------ */
const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !predicate(); i++) await sleep(10);
  expect(predicate()).toBe(true);
};

describe('SseFrameQueue', () => {
  test('synchronous burst over 1000 frames is kept in order', () => {
    let stalls = 0;
    const queue = new SseFrameQueue({onStall: () => stalls++});
    /*
     * ------------------
     * pullが回らない同一tickで1,500件を一括投入する
     * ------------------
     */
    for (let i = 0; i < 1500; i++) queue.push(`event: x\ndata: ${i}\n\n`);
    expect(queue.length).toBe(1500);
    expect(stalls).toBe(0);
    const received: string[] = [];
    for (;;) {
      const frame = decode(queue.shift());
      if (frame === undefined) break;
      received.push(frame);
    }
    expect(received).toHaveLength(1500);
    expect(received[0]).toBe('event: x\ndata: 0\n\n');
    expect(received[777]).toBe('event: x\ndata: 777\n\n');
    expect(received[1499]).toBe('event: x\ndata: 1499\n\n');
    expect(queue.length).toBe(0);
    expect(queue.queuedBytes).toBe(0);
    queue.dispose();
  });

  test('hard frame and byte limits reject further frames', () => {
    const byFrames = new SseFrameQueue({
      onStall: () => {},
      softFrameLimit: 2,
      hardFrameLimit: 3,
    });
    byFrames.push('a');
    byFrames.push('b');
    byFrames.push('c');
    expect(() => byFrames.push('d')).toThrow();
    /*
     * ------------------
     * 拒否されたフレームは投入されていない
     * ------------------
     */
    expect(byFrames.length).toBe(3);
    byFrames.dispose();

    const byBytes = new SseFrameQueue({
      onStall: () => {},
      softByteLimit: 4,
      hardByteLimit: 8,
    });
    byBytes.push('12345678');
    expect(byBytes.queuedBytes).toBe(8);
    expect(() => byBytes.push('x')).toThrow();
    expect(byBytes.length).toBe(1);
    byBytes.dispose();

    /*
     * ------------------
     * 既定のハード上限は実測最大バーストより十分大きい
     * ------------------
     */
    expect(SSE_HARD_FRAME_LIMIT).toBeGreaterThan(3091);
    expect(SSE_HARD_BYTE_LIMIT).toBeGreaterThan(1024 * 1024);
    expect(SSE_SOFT_FRAME_LIMIT).toBe(100);
  });

  test('single oversized frame is accepted into an empty queue', () => {
    const queue = new SseFrameQueue({
      onStall: () => {},
      softByteLimit: 4,
      hardByteLimit: 8,
    });
    queue.push('123456789012');
    expect(queue.length).toBe(1);
    expect(() => queue.push('x')).toThrow();
    expect(decode(queue.shift())).toBe('123456789012');
    queue.dispose();
  });

  test('reader that never drains is stalled after the grace period', async () => {
    let stalls = 0;
    const queue = new SseFrameQueue({
      onStall: () => stalls++,
      softFrameLimit: 10,
      stallGraceMs: 30,
    });
    for (let i = 0; i < 50; i++) queue.push(`frame-${i}`);
    expect(stalls).toBe(0);
    await waitFor(() => stalls === 1);
    queue.dispose();
  });

  test('burst fully drained within grace is not stalled', async () => {
    let stalls = 0;
    const queue = new SseFrameQueue({
      onStall: () => stalls++,
      softFrameLimit: 10,
      stallGraceMs: 30,
    });
    for (let i = 0; i < 50; i++) queue.push(`frame-${i}`);
    for (let i = 0; i < 50; i++) queue.shift();
    await sleep(90);
    expect(stalls).toBe(0);
    expect(queue.length).toBe(0);
    queue.dispose();
  });

  test('small backlog with no draining is also stalled', async () => {
    /*
     * ------------------
     * ソフト上限以下でも読まない接続は有界に終了する
     * ------------------
     */
    let stalls = 0;
    const queue = new SseFrameQueue({
      onStall: () => stalls++,
      softFrameLimit: 10,
      stallGraceMs: 30,
    });
    queue.push('frame-0');
    queue.push('frame-1');
    /*
     * ------------------
     * 上限以下は無排出判定10回（猶予30ms×10）で切断
     * ------------------
     */
    await sleep(150);
    expect(stalls).toBe(0);
    await waitFor(() => stalls === 1);
    queue.dispose();

    /*
     * ------------------
     * ハートビート1件だけが読まれない場合も同様
     * ------------------
     */
    let heartbeatStalls = 0;
    const idle = new SseFrameQueue({
      onStall: () => heartbeatStalls++,
      stallGraceMs: 30,
    });
    expect(idle.pushHeartbeat(': heartbeat\n\n')).toBe(true);
    await waitFor(() => heartbeatStalls === 1);
    idle.dispose();
  });

  test('steady draining earns another grace period, then stalls', async () => {
    let stalls = 0;
    const queue = new SseFrameQueue({
      onStall: () => stalls++,
      softFrameLimit: 10,
      stallGraceMs: 40,
    });
    for (let i = 0; i < 100; i++) queue.push(`frame-${i}`);
    /*
     * ------------------
     * ソフト上限分以上を排出したので猶予が延長される
     * ------------------
     */
    for (let i = 0; i < 15; i++) queue.shift();
    await sleep(70);
    expect(stalls).toBe(0);
    /*
     * ------------------
     * その後排出が止まれば次の猶予満了で切断される
     * ------------------
     */
    await waitFor(() => stalls === 1);
    queue.dispose();
  });

  test('heartbeat is dropped while frames are queued', () => {
    const queue = new SseFrameQueue({onStall: () => {}});
    expect(queue.pushHeartbeat(': heartbeat\n\n')).toBe(true);
    expect(queue.pushHeartbeat(': heartbeat\n\n')).toBe(false);
    expect(decode(queue.shift())).toBe(': heartbeat\n\n');
    queue.push('event: x\ndata: 1\n\n');
    expect(queue.pushHeartbeat(': heartbeat\n\n')).toBe(false);
    expect(queue.length).toBe(1);
    expect(decode(queue.shift())).toBe('event: x\ndata: 1\n\n');
    queue.dispose();
  });

  test('dispose cancels the stall timer and rejects pushes', async () => {
    let stalls = 0;
    const queue = new SseFrameQueue({
      onStall: () => stalls++,
      softFrameLimit: 10,
      stallGraceMs: 30,
    });
    for (let i = 0; i < 50; i++) queue.push(`frame-${i}`);
    queue.dispose();
    await sleep(90);
    expect(stalls).toBe(0);
    expect(queue.length).toBe(0);
    expect(() => queue.push('late')).toThrow();
    expect(queue.pushHeartbeat(': heartbeat\n\n')).toBe(false);
  });
});
