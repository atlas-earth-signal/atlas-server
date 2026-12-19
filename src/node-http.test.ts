/* ==============================
   Node.js HTTP変換層のテスト
   ============================== */
/* ------------------
   node:httpとFetch形式ハンドラの変換が、本文・ヘッダー・
   SSEストリーム・切断・停止を正しく運ぶことを実サーバーで
   確認する。
   ------------------ */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {serveNode} from './node-http.ts';
import type {NodeHttpServer} from './node-http.ts';

/*
 * ------------------
 * テスト用ハンドラ付きで一時サーバーを起動する
 * ------------------
 */
async function withServer(
  fetchHandler: (req: Request, remoteIp: string | null) => Promise<Response>,
  run: (base: string, server: NodeHttpServer) => Promise<void>,
): Promise<void> {
  const server = await serveNode({
    hostname: '127.0.0.1',
    port: 0,
    fetch: fetchHandler,
  });
  try {
    await run(`http://127.0.0.1:${server.port}`, server);
  } finally {
    await server.stop();
  }
}

describe('node:http conversion layer', () => {
  test('request method, headers, body and remote ip reach the handler', async () => {
    await withServer(
      async (req, remoteIp) =>
        Response.json({
          method: req.method,
          remoteIp,
          header: req.headers.get('x-test'),
          body: await req.text(),
        }),
      async base => {
        const res = await fetch(`${base}/echo?x=1`, {
          method: 'POST',
          headers: {'x-test': 'value'},
          body: 'hello',
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          method: 'POST',
          remoteIp: '127.0.0.1',
          header: 'value',
          body: 'hello',
        });
      },
    );
  });

  test('SSE stream is flushed and client disconnect cancels it', async () => {
    let cancelled = false;
    await withServer(
      async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('event: hi\ndata: 1\n\n'),
            );
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          headers: {'Content-Type': 'text/event-stream'},
        });
      },
      async base => {
        const abort = new AbortController();
        const res = await fetch(`${base}/stream`, {signal: abort.signal});
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('text/event-stream');
        const reader = res.body!.getReader();
        const chunk = await reader.read();
        expect(new TextDecoder().decode(chunk.value)).toContain('event: hi');
        abort.abort();
        /* ------------------
         切断がサーバー側ストリームのcancelまで届くことを待つ。
         即時でないため短くポーリングする。
         ------------------ */
        for (let i = 0; i < 50 && !cancelled; i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(cancelled).toBe(true);
      },
    );
  });

  test('HEAD returns headers without a body', async () => {
    await withServer(
      async () =>
        new Response('body-text', {
          headers: {'Content-Type': 'text/plain; charset=utf-8'},
        }),
      async base => {
        const res = await fetch(base, {method: 'HEAD'});
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe(
          'text/plain; charset=utf-8',
        );
        expect(await res.text()).toBe('');
      },
    );
  });

  test('listen failure rejects instead of hanging', async () => {
    await withServer(
      async () => new Response('ok'),
      async (_base, server) => {
        await expect(
          serveNode({
            hostname: '127.0.0.1',
            port: server.port,
            fetch: async () => new Response('ng'),
          }),
        ).rejects.toThrow(/EADDRINUSE/);
      },
    );
  });
});
