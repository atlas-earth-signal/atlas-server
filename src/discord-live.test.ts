/* 🧪 Discordライブ投稿の永続化と dry-run ゲートのテスト */
/* 🔐 実Discordへは送らない。fetch はモックし、投稿・編集・再起動
   相当（永続化先を開き直す）で新規メッセージが増えないことを見る。
 */
import {describe, test} from 'node:test';
import {expect} from 'expect';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '@atlas-earth-signal/earth-signal-core';
import type {
  LiveFetch,
  LiveSnapshot,
} from '@atlas-earth-signal/earth-signal-delivery';
import {
  MemoryDiscordLiveMessageStore,
  PersistentDiscordLivePoster,
  SqliteDiscordLiveMessageStore,
  openDiscordLiveMessageStore,
  resolveDiscordLiveGate,
} from './discord-live.ts';

const SNAPSHOT: LiveSnapshot = {
  events: [],
  sources: [],
  now: new Date('2026-12-23T00:00:00.000Z'),
};

interface RecordedCall {
  url: string;
  method: string;
  authorization: string | undefined;
}

/**
 * 🧪 応答を台本どおりに返すモック fetch。呼び出しを記録する。
 */
function mockFetch(script: {status: number; id?: string}[]): {
  fetchFn: LiveFetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetchFn: LiveFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      authorization: init.headers.Authorization,
    });
    const step = script[Math.min(index, script.length - 1)]!;
    index++;
    return {
      ok: step.status >= 200 && step.status < 300,
      status: step.status,
      json: async () => (step.id ? {id: step.id} : {}),
    };
  };
  return {fetchFn, calls};
}

describe('discord live dry-run gate', () => {
  test('dry-run では既定で止め、明示 opt-in のみ実送信する', () => {
    expect(resolveDiscordLiveGate({}, 'dry-run')).toEqual({
      enabled: false,
      allowInDryRun: false,
      invalidAllowValue: false,
    });
    expect(
      resolveDiscordLiveGate({ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'off'}, 'dry-run')
        .enabled,
    ).toBe(false);
    expect(
      resolveDiscordLiveGate({ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'on'}, 'dry-run'),
    ).toEqual({enabled: true, allowInDryRun: true, invalidAllowValue: false});
    expect(
      resolveDiscordLiveGate(
        {ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'true'},
        'dry-run',
      ).enabled,
    ).toBe(true);
  });

  test('live では opt-in なしで実送信し、不正値は安全側に倒す', () => {
    expect(resolveDiscordLiveGate({}, 'live').enabled).toBe(true);
    const invalid = resolveDiscordLiveGate(
      {ATLAS_DISCORD_ALLOW_IN_DRY_RUN: 'yes'},
      'dry-run',
    );
    expect(invalid.enabled).toBe(false);
    expect(invalid.invalidAllowValue).toBe(true);
  });
});

describe('persistent discord live poster', () => {
  test('初回投稿でIDを保存し、再起動相当でも編集を続ける', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-live-'));
    const dbPath = join(dir, 'atlas.db');
    try {
      // 🗄️ 本体DBと同じファイルに共存できること（Storeで先に開く）。
      const store = new Store(dbPath);
      const first = mockFetch([{status: 200, id: '111'}]);
      const liveStore = openDiscordLiveMessageStore(dbPath);
      const poster = new PersistentDiscordLivePoster({
        token: 'test-token',
        channelId: '222',
        store: liveStore,
        fetchFn: first.fetchFn,
      });
      expect(await poster.update(SNAPSHOT)).toBe('posted');
      expect(first.calls).toHaveLength(1);
      expect(first.calls[0]?.method).toBe('POST');
      expect(first.calls[0]?.url).toBe(
        'https://discord.com/api/v10/channels/222/messages',
      );
      expect(first.calls[0]?.authorization).toBe('Bot test-token');
      liveStore.close();
      store.close();

      // 🔄 再起動相当: 永続化先と投稿者を新しく作っても編集から始まる。
      const second = mockFetch([{status: 200}]);
      const reopened = new SqliteDiscordLiveMessageStore(dbPath);
      expect(reopened.load('222')).toBe('111');
      const restarted = new PersistentDiscordLivePoster({
        token: 'test-token',
        channelId: '222',
        store: reopened,
        fetchFn: second.fetchFn,
      });
      expect(await restarted.update(SNAPSHOT)).toBe('edited');
      expect(second.calls).toHaveLength(1);
      expect(second.calls[0]?.method).toBe('PATCH');
      expect(second.calls[0]?.url).toBe(
        'https://discord.com/api/v10/channels/222/messages/111',
      );
      reopened.close();

      // 🗄️ 旧ビルド互換: 余分なテーブルがあっても Store は開ける。
      const oldBuild = new Store(dbPath);
      oldBuild.close();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  test('メッセージ削除（404）でのみ新規投稿してIDを保存し直す', async () => {
    const store = new MemoryDiscordLiveMessageStore();
    store.save('222', '111');
    const mock = mockFetch([{status: 404}, {status: 200, id: '333'}]);
    const poster = new PersistentDiscordLivePoster({
      token: 'test-token',
      channelId: '222',
      store,
      fetchFn: mock.fetchFn,
    });
    expect(await poster.update(SNAPSHOT)).toBe('posted');
    expect(mock.calls.map(c => c.method)).toEqual(['PATCH', 'POST']);
    expect(store.load('222')).toBe('333');
  });

  test('一時的な編集失敗ではIDを保持し、新規投稿しない', async () => {
    const store = new MemoryDiscordLiveMessageStore();
    store.save('222', '111');
    const mock = mockFetch([{status: 500}, {status: 200}]);
    const poster = new PersistentDiscordLivePoster({
      token: 'test-token',
      channelId: '222',
      store,
      fetchFn: mock.fetchFn,
    });
    await expect(poster.update(SNAPSHOT)).rejects.toThrow('HTTP 500');
    expect(mock.calls.map(c => c.method)).toEqual(['PATCH']);
    expect(store.load('222')).toBe('111');
    // 💡 次回は同じメッセージの編集を再試行する。
    expect(await poster.update(SNAPSHOT)).toBe('edited');
    expect(mock.calls.map(c => c.method)).toEqual(['PATCH', 'PATCH']);
    expect(mock.calls[1]?.url).toContain('/messages/111');
  });

  test('投稿失敗とID無し応答は例外にし、IDを保存しない', async () => {
    const store = new MemoryDiscordLiveMessageStore();
    const failed = mockFetch([{status: 403}]);
    const poster = new PersistentDiscordLivePoster({
      token: 'test-token',
      channelId: '222',
      store,
      fetchFn: failed.fetchFn,
    });
    await expect(poster.update(SNAPSHOT)).rejects.toThrow('HTTP 403');
    expect(store.load('222')).toBeNull();

    const noId = mockFetch([{status: 200}]);
    const poster2 = new PersistentDiscordLivePoster({
      token: 'test-token',
      channelId: '222',
      store,
      fetchFn: noId.fetchFn,
    });
    await expect(poster2.update(SNAPSHOT)).rejects.toThrow('メッセージID');
    expect(store.load('222')).toBeNull();
  });

  test('更新の重なりでは二重に送らない', async () => {
    const store = new MemoryDiscordLiveMessageStore();
    let release: (() => void) | null = null;
    const calls: string[] = [];
    const fetchFn: LiveFetch = async (_url, init) => {
      calls.push(init.method);
      await new Promise<void>(resolve => {
        release = resolve;
      });
      return {ok: true, status: 200, json: async () => ({id: '111'})};
    };
    const poster = new PersistentDiscordLivePoster({
      token: 'test-token',
      channelId: '222',
      store,
      fetchFn,
    });
    const first = poster.update(SNAPSHOT);
    expect(await poster.update(SNAPSHOT)).toBe('skipped');
    release!();
    expect(await first).toBe('posted');
    expect(calls).toEqual(['POST']);
  });

  test(':memory: はプロセス内保持に倒し、壊れたIDは保存しない', () => {
    const store = openDiscordLiveMessageStore(':memory:');
    store.save('222', 'not-a-snowflake');
    expect(store.load('222')).toBeNull();
    store.save('222', '111');
    expect(store.load('222')).toBe('111');
    store.clear('222');
    expect(store.load('222')).toBeNull();
    store.close();
  });
});
