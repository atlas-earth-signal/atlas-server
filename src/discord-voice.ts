/**
 * ------------------
 * 読み上げ用に文を整える。単位・略語・記号を読みやすい形へ
 * 置き換え、長すぎる本文は先頭の文だけに短縮する。
 * 字幕表示には元の文を使い、音声だけこちらを使う。
 * ------------------
 */
export function speechText(text: string): string {
  let out = text
    .replace(/https?:\/\/\S+/g, '')
    .replace(/ATLAS/g, 'アトラス')
    .replace(/EEW/g, '緊急地震速報')
    .replace(/GDACS/g, 'ジーダックス')
    .replace(/\bM(\d+(?:\.\d+)?)\b/g, 'マグニチュード$1')
    .replace(/震度([1-7])(弱|強)?/g, (_m, n: string, suffix?: string) => {
      const reading: Record<string, string> = {
        '1': 'いち',
        '2': 'に',
        '3': 'さん',
        '4': 'よん',
        '5': 'ご',
        '6': 'ろく',
        '7': 'なな',
      };
      const tail = suffix === '弱' ? 'じゃく' : suffix === '強' ? 'きょう' : '';
      return `しんど${reading[n] ?? n}${tail}`;
    })
    .replace(/(\d)km\/h/g, '$1キロメートル毎時')
    .replace(/(\d)km/g, '$1キロメートル')
    .replace(/(\d)m\/s/g, '$1メートル毎秒')
    .replace(/(\d)mm/g, '$1ミリ')
    .replace(/(\d)cm/g, '$1センチ')
    .replace(/(\d)hPa/g, '$1ヘクトパスカル')
    .replace(/(\d)%/g, '$1パーセント')
    .replace(/(\d)℃/g, '$1度')
    .replace(/【([^】]*)】/g, '、$1、')
    .replace(/[（）()]/g, '、')
    .replace(/[・/:：]/g, '、')
    .replace(/(\d)\s*[-〜~]\s*(\d)/g, '$1から$2')
    .replace(/\s+/g, ' ')
    .replace(/、+/g, '、')
    .replace(/。+/g, '。')
    .trim();
  /* ------------------
     長文は先頭3文・180文字まで。速報の要点だけ読む。
     ------------------ */
  const sentences = out.split('。').filter(Boolean);
  if (sentences.length > 3) out = `${sentences.slice(0, 3).join('。')}。`;
  if (out.length > 180) out = `${out.slice(0, 180)}。以下省略します。`;
  return out;
}

import {spawn} from 'node:child_process';
import {createSocket, type Socket} from 'node:dgram';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import OpusScript from 'opusscript';
import sodium from 'libsodium-wrappers';

interface VoiceLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

/**
 * ------------------
 * WAV（PCM16）からサンプル列を取り出す。
 * ------------------
 */
export function parseWavPcm16(buffer: Buffer): {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
} {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error('WAV形式ではありません');
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let data: Buffer | null = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = buffer.subarray(offset + 8, offset + 8 + size);
    if (id === 'fmt ') {
      channels = body.readUInt16LE(2);
      sampleRate = body.readUInt32LE(4);
    } else if (id === 'data') {
      data = body;
    }
    offset += 8 + size + (size % 2);
  }
  if (!data || !sampleRate || !channels) {
    throw new Error('WAVのfmt/dataが見つかりません');
  }
  const samples = new Int16Array(data.length / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = data.readInt16LE(i * 2);
  }
  return {sampleRate, channels, samples};
}

/**
 * ------------------
 * PCM16を48kHzステレオへ線形補間で変換する（Discordボイス形式）。
 * ------------------
 */
export function toDiscordPcm(input: {
  sampleRate: number;
  channels: number;
  samples: Int16Array;
}): Int16Array {
  const frames = Math.floor(input.samples.length / input.channels);
  const outFrames = Math.round((frames * 48_000) / input.sampleRate);
  const out = new Int16Array(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    const pos = (i * input.sampleRate) / 48_000;
    const base = Math.floor(pos);
    const frac = pos - base;
    for (let ch = 0; ch < 2; ch++) {
      const srcCh = Math.min(ch, input.channels - 1);
      const a = input.samples[base * input.channels + srcCh] ?? 0;
      const b =
        input.samples[
          Math.min(base + 1, frames - 1) * input.channels + srcCh
        ] ?? a;
      out[i * 2 + ch] = Math.round(a + (b - a) * frac);
    }
  }
  return out;
}

/**
 * ------------------
 * 警報音PCM（880Hz→1175Hzの二音チャイム、48kHzステレオ）。
 * ------------------
 */
export function alertTonePcm(): Int16Array {
  const seconds = 0.7;
  const frames = Math.floor(48_000 * seconds);
  const out = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const freq = i < frames / 2 ? 880 : 1175;
    const fade = Math.min(1, (frames - i) / 4800);
    const value = Math.round(
      Math.sin((2 * Math.PI * freq * i) / 48_000) * 9000 * fade,
    );
    out[i * 2] = value;
    out[i * 2 + 1] = value;
  }
  return out;
}

/**
 * ------------------
 * Discordボイスチャンネルへ入り、警報音と読み上げを流す最小クライアント。
 * ゲートウェイ／ボイスゲートウェイ／UDP（RTP + xsalsa20_poly1305）を
 * 公式プロトコルで実装する。読み上げ音声はWindowsのSAPIで生成する。
 * ------------------
 */
export class DiscordVoice {
  private gateway: WebSocket | null = null;
  private voiceWs: WebSocket | null = null;
  private udp: Socket | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private voiceHeartbeat: ReturnType<typeof setInterval> | null = null;
  private sequence: number | null = null;
  private sessionId: string | null = null;
  private userId: string | null = null;
  private ssrc = 0;
  private secretKey: Uint8Array | null = null;
  private rtpSequence = 0;
  private rtpTimestamp = 0;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  private readonly token: string;
  private readonly guildId: string;
  private readonly channelId: string;
  private readonly logger: VoiceLogger;

  constructor(
    token: string,
    guildId: string,
    channelId: string,
    logger: VoiceLogger,
  ) {
    this.token = token;
    this.guildId = guildId;
    this.channelId = channelId;
    this.logger = logger;
  }

  get ready(): boolean {
    return this.secretKey !== null && this.udp !== null;
  }

  async start(): Promise<void> {
    await sodium.ready;
    const res = await fetch('https://discord.com/api/v10/gateway/bot', {
      headers: {Authorization: `Bot ${this.token}`},
    });
    if (!res.ok)
      throw new Error(`gateway取得に失敗しました (HTTP ${res.status})`);
    const {url} = (await res.json()) as {url: string};
    const ws = new WebSocket(`${url}/?v=10&encoding=json`);
    this.gateway = ws;
    ws.addEventListener('message', event => {
      void this.onGatewayMessage(String(event.data));
    });
    ws.addEventListener('close', () => {
      if (!this.closed) {
        this.logger.warn('Discordゲートウェイが切断されました。再接続します');
        setTimeout(() => void this.start().catch(() => undefined), 5000);
      }
    });
  }

  stop(): void {
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.voiceHeartbeat) clearInterval(this.voiceHeartbeat);
    this.voiceWs?.close();
    this.gateway?.close();
    this.udp?.close();
  }

  private send(ws: WebSocket | null, payload: unknown): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  private async onGatewayMessage(raw: string): Promise<void> {
    const msg = JSON.parse(raw) as {
      op: number;
      d?: Record<string, unknown>;
      s?: number;
      t?: string;
    };
    if (typeof msg.s === 'number') this.sequence = msg.s;
    if (msg.op === 10) {
      const interval = Number(msg.d?.heartbeat_interval ?? 41250);
      this.send(this.gateway, {
        op: 2,
        d: {
          token: this.token,
          intents: 1 << 7,
          properties: {os: process.platform, browser: 'atlas', device: 'atlas'},
        },
      });
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        this.send(this.gateway, {op: 1, d: this.sequence});
      }, interval);
      return;
    }
    if (msg.op !== 0) return;
    if (msg.t === 'READY') {
      const user = msg.d?.user as {id?: string} | undefined;
      this.userId = user?.id ?? null;
      this.send(this.gateway, {
        op: 4,
        d: {
          guild_id: this.guildId,
          channel_id: this.channelId,
          self_mute: false,
          self_deaf: true,
        },
      });
    } else if (msg.t === 'VOICE_STATE_UPDATE') {
      if (msg.d?.user_id === this.userId) {
        this.sessionId = String(msg.d?.session_id ?? '');
      }
    } else if (msg.t === 'VOICE_SERVER_UPDATE') {
      const endpoint = String(msg.d?.endpoint ?? '');
      const token = String(msg.d?.token ?? '');
      if (endpoint && token && this.sessionId && this.userId) {
        this.connectVoice(endpoint, token);
      }
    }
  }

  private connectVoice(endpoint: string, token: string): void {
    const ws = new WebSocket(`wss://${endpoint}/?v=4`);
    this.voiceWs = ws;
    ws.addEventListener('message', event => {
      void this.onVoiceMessage(String(event.data), token);
    });
  }

  private async onVoiceMessage(raw: string, token: string): Promise<void> {
    const msg = JSON.parse(raw) as {
      op: number;
      d?: Record<string, unknown>;
    };
    if (msg.op === 8) {
      const interval = Number(msg.d?.heartbeat_interval ?? 13750);
      this.send(this.voiceWs, {
        op: 0,
        d: {
          server_id: this.guildId,
          user_id: this.userId,
          session_id: this.sessionId,
          token,
        },
      });
      if (this.voiceHeartbeat) clearInterval(this.voiceHeartbeat);
      this.voiceHeartbeat = setInterval(() => {
        this.send(this.voiceWs, {op: 3, d: Date.now()});
      }, interval);
    } else if (msg.op === 2) {
      this.ssrc = Number(msg.d?.ssrc ?? 0);
      const ip = String(msg.d?.ip ?? '');
      const port = Number(msg.d?.port ?? 0);
      await this.discoverUdp(ip, port);
    } else if (msg.op === 4) {
      const key = msg.d?.secret_key as number[] | undefined;
      if (key) {
        this.secretKey = Uint8Array.from(key);
        this.logger.info('Discordボイスへ接続しました');
      }
    }
  }

  private discoverUdp(ip: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const udp = createSocket('udp4');
      this.udp = udp;
      const packet = Buffer.alloc(74);
      packet.writeUInt16BE(1, 0);
      packet.writeUInt16BE(70, 2);
      packet.writeUInt32BE(this.ssrc, 4);
      const timer = setTimeout(
        () => reject(new Error('UDP探索が時間切れ')),
        5000,
      );
      udp.once('message', response => {
        clearTimeout(timer);
        const address = response
          .subarray(8, 72)
          .toString('ascii')
          .replace(/\0.*$/, '');
        const localPort = response.readUInt16BE(72);
        this.send(this.voiceWs, {
          op: 1,
          d: {
            protocol: 'udp',
            data: {address, port: localPort, mode: 'xsalsa20_poly1305'},
          },
        });
        udp.connect(port, ip, () => resolve());
      });
      udp.send(packet, port, ip);
    });
  }

  /**
   * ------------------
   * 警報音と読み上げを順番に流す。未接続・生成失敗時は警報音のみ。
   * ------------------
   */
  announce(text: string): void {
    this.queue = this.queue
      .then(async () => {
        if (!this.ready) return;
        await this.playPcm(alertTonePcm());
        const pcm = await this.synthesize(speechText(text));
        if (pcm) await this.playPcm(pcm);
      })
      .catch(err => {
        this.logger.error('Discordボイス読み上げに失敗しました', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async synthesize(text: string): Promise<Int16Array | null> {
    if (process.platform !== 'win32') {
      this.logger.warn('読み上げ音声の生成はWindows版のみ対応です');
      return null;
    }
    const dir = await mkdtemp(join(tmpdir(), 'atlas-tts-'));
    const wavPath = join(dir, 'voice.wav');
    try {
      const script =
        'Add-Type -AssemblyName System.Speech;' +
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;' +
        `$s.SetOutputToWaveFile('${wavPath.replaceAll("'", "''")}');` +
        '$s.Speak([Console]::In.ReadToEnd()); $s.Dispose()';
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-Command', script],
          {timeout: 30_000},
        );
        child.on('error', reject);
        child.on('close', code =>
          code === 0
            ? resolve()
            : reject(new Error(`SAPIが終了コード${code}で失敗しました`)),
        );
        child.stdin.end(text);
      });
      const wav = await readFile(wavPath);
      return toDiscordPcm(parseWavPcm16(wav));
    } finally {
      await rm(dir, {recursive: true, force: true}).catch(() => undefined);
    }
  }

  private async playPcm(pcm: Int16Array): Promise<void> {
    if (!this.ready) return;
    this.send(this.voiceWs, {
      op: 5,
      d: {speaking: 1, delay: 0, ssrc: this.ssrc},
    });
    const encoder = new OpusScript(48_000, 2, OpusScript.Application.AUDIO);
    try {
      const frameSamples = 960;
      const frames = Math.ceil(pcm.length / 2 / frameSamples);
      for (let i = 0; i < frames; i++) {
        const frame = new Int16Array(frameSamples * 2);
        frame.set(
          pcm.subarray(i * frameSamples * 2, (i + 1) * frameSamples * 2),
        );
        const opus = encoder.encode(
          Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength),
          frameSamples,
        ) as Buffer;
        this.sendRtp(opus);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      for (let i = 0; i < 5; i++) {
        this.sendRtp(Buffer.from([0xf8, 0xff, 0xfe]));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally {
      encoder.delete();
      this.send(this.voiceWs, {
        op: 5,
        d: {speaking: 0, delay: 0, ssrc: this.ssrc},
      });
    }
  }

  private sendRtp(opus: Buffer): void {
    if (!this.udp || !this.secretKey) return;
    const header = Buffer.alloc(12);
    header[0] = 0x80;
    header[1] = 0x78;
    header.writeUInt16BE(this.rtpSequence % 65_536, 2);
    header.writeUInt32BE(this.rtpTimestamp >>> 0, 4);
    header.writeUInt32BE(this.ssrc, 8);
    this.rtpSequence++;
    this.rtpTimestamp += 960;
    const nonce = Buffer.concat([header, Buffer.alloc(12)]);
    const encrypted = sodium.crypto_secretbox_easy(
      opus,
      nonce,
      this.secretKey,
    ) as Uint8Array;
    this.udp.send(Buffer.concat([header, Buffer.from(encrypted)]));
  }
}
