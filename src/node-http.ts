/* ==============================
   Node.js HTTP変換層
   ============================== */
/* ------------------
   アプリ本体（app.ts）はFetch APIのRequest／Responseで書かれている。
   ここではnode:httpの受信リクエストをRequestへ、ハンドラのResponseを
   node:httpの応答へ変換するだけに徹し、ルーティングや認証などの
   判断は一切持たない。SSEのような長寿命ストリームも、本文を
   バッファせずそのまま流す。
   ------------------ */
import {createServer} from 'node:http';
import type {IncomingMessage, Server, ServerResponse} from 'node:http';
import {Readable} from 'node:stream';
import type {ReadableStream as NodeReadableStream} from 'node:stream/web';

/**
 * ---------------------------------------------------------------
 * Fetch形式ハンドラをnode:httpで待ち受けるための設定。
 * fetchには接続元IP（取得できない場合はnull）も渡す。レート制限の
 * キーなど、プロキシ越しでない接続元判定に使うためである。
 * ---------------------------------------------------------------
 */
export interface ServeNodeOptions {
  hostname: string;
  port: number;
  fetch: (req: Request, remoteIp: string | null) => Promise<Response>;
}

/**
 * ---------------------------------------------------------------
 * 起動済みHTTPサーバーの取っ手。portは実際に待ち受けているポート
 * （設定が0の場合は割り当てられた値）。stopは新規受付を止め、
 * 進行中の応答が終わるまで待つ。SSE接続が残る場合は終わらない
 * ことがあるため、呼び出し元で上限時間を設けること。
 * ---------------------------------------------------------------
 */
export interface NodeHttpServer {
  hostname: string;
  port: number;
  stop: () => Promise<void>;
}

/* ------------------
   node:httpのヘッダーは値が配列になり得る。FetchのHeadersへは
   1件ずつ追加し、同名ヘッダーをカンマ結合の規則に任せる。
   ------------------ */
function toFetchHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  return headers;
}

/* ------------------
   リクエストURLはHostヘッダーを優先し、無ければ待ち受け先で組む。
   パスとクエリは受信したまま保持する（正規化はルータ側の仕事）。
   ------------------ */
function requestUrl(
  req: IncomingMessage,
  hostname: string,
  port: number,
): string {
  const host = req.headers.host ?? `${hostname}:${port}`;
  return `http://${host}${req.url ?? '/'}`;
}

/**
 * ---------------------------------------------------------------
 * node:httpのリクエストをFetchのRequestへ変換する。
 * 本文はストリームのまま渡し、全量をメモリへ読まない。本文サイズ
 * 上限の判定はハンドラ側（server-http.ts）が読みながら行う。
 * クライアント切断はAbortSignalとしてハンドラへ伝える。
 * ---------------------------------------------------------------
 */
export function toFetchRequest(
  req: IncomingMessage,
  hostname: string,
  port: number,
  signal: AbortSignal,
): Request {
  const method = req.method ?? 'GET';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const init: RequestInit & {duplex?: 'half'} = {
    method,
    headers: toFetchHeaders(req),
    signal,
  };
  if (hasBody) {
    /* ------------------
       Node.jsでストリーム本文をRequestへ渡すにはduplex指定が必須。
       これが無いと実行時エラーになる。
       ------------------ */
    init.body = Readable.toWeb(req) as unknown as BodyInit;
    init.duplex = 'half';
  }
  return new Request(requestUrl(req, hostname, port), init);
}

/**
 * ---------------------------------------------------------------
 * FetchのResponseをnode:httpの応答へ流す。ヘッダーは即座に送出し
 * （SSEの接続確立をクライアントへ早く伝える）、本文はチャンク
 * 単位で流す。クライアントが切断したら本文ストリームを破棄し、
 * ハンドラ側のcancel（SSEリスナー解除など）を発火させる。
 * ---------------------------------------------------------------
 */
export async function sendFetchResponse(
  res: ServerResponse,
  response: Response,
  method: string,
): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  /* ------------------
     Set-Cookieだけはカンマ結合してはならないため、個別の値の
     配列として渡し直す。
     ------------------ */
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length > 0) headers['set-cookie'] = setCookies;
  res.writeHead(response.status, headers);
  res.flushHeaders();
  if (method === 'HEAD' || response.body === null) {
    /* ------------------
       HEADでは本文を送らない。ハンドラが本文を作っていた場合は
       キャンセルして、裏側の生成処理（SSE登録など）を残さない。
       ------------------ */
    await response.body?.cancel().catch(() => undefined);
    res.end();
    return;
  }
  const body = Readable.fromWeb(
    response.body as unknown as NodeReadableStream<Uint8Array>,
  );
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    /* ------------------
       切断時は本文ストリームを破棄する。これによりSSEの
       ReadableStream.cancelが呼ばれ、リスナーが解除される。
       ------------------ */
    res.on('close', () => {
      body.destroy();
      finish();
    });
    body.on('error', (err: Error) => {
      res.destroy();
      finish(err);
    });
    body.pipe(res);
    res.on('finish', () => finish());
  });
}

/**
 * ---------------------------------------------------------------
 * Fetch形式ハンドラをnode:httpで待ち受け開始する。
 * 待ち受け開始（listen完了）まで待ってから返し、ポート競合や
 * bind不可は例外として呼び出し元へ伝える。起動失敗の案内文は
 * 呼び出し元（main.ts）が組み立てる。
 * ---------------------------------------------------------------
 */
export async function serveNode(
  options: ServeNodeOptions,
): Promise<NodeHttpServer> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const abort = new AbortController();
      req.on('aborted', () => abort.abort());
      res.on('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      try {
        const address = server.address();
        const boundPort =
          address !== null && typeof address === 'object'
            ? address.port
            : options.port;
        const request = toFetchRequest(
          req,
          options.hostname,
          boundPort,
          abort.signal,
        );
        const response = await options.fetch(
          request,
          req.socket.remoteAddress ?? null,
        );
        await sendFetchResponse(res, response, req.method ?? 'GET');
      } catch {
        /* ------------------
           ハンドラ側で処理しきれなかった例外の最終防衛線。詳細は
           ハンドラ側で記録済みのはずなので、ここでは接続を
           壊れたまま残さず素の500で閉じる。
           ------------------ */
        if (!res.headersSent) {
          res.writeHead(500, {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
          });
        }
        if (!res.writableEnded) res.end();
      }
    })();
  });
  /* ------------------
     SSEは25秒間隔のハートビートで維持される長寿命接続である。
     ソケット無通信タイムアウトは既定（無効）のままにし、
     ヘッダー受信だけに上限を残して遅い接続の滞留を防ぐ。
     ------------------ */
  server.headersTimeout = 60_000;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(options.port, options.hostname, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address();
  const port =
    address !== null && typeof address === 'object'
      ? address.port
      : options.port;
  return {
    hostname: options.hostname,
    port,
    stop: () =>
      new Promise<void>(resolve => {
        /* ------------------
           新規受付を止め、アイドルなkeep-alive接続は閉じる。
           進行中の応答（SSE含む）は完了を待つ。上限時間は
           呼び出し元が管理する。
           ------------------ */
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}
