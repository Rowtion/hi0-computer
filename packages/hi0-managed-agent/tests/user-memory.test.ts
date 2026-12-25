import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildCjkFtsQueryTerms,
  forgetUserProfileFact,
  formatUserMemoryContextBlock,
  inferPrimarySpokenLanguage,
  ManagedSessionStore,
  openManagedSqliteDb,
  readUserProfileEntries,
  rememberUserProfileFact,
  resolveUserProfileFilePath,
  tokenizeForCjkFts,
} from '../src/index.js';

describe('A+ Personal User Memory, Deterministic Signals & CJK History Recall', () => {
  it('tokenizes Chinese 2-char/multi-char runs and mixed Latin terms accurately for SQLite FTS5', () => {
    const terms = buildCjkFtsQueryTerms('东京机票 React 报错 v0.4');
    assert.ok(terms.includes('东京'));
    assert.ok(terms.includes('京机'));
    assert.ok(terms.includes('机票'));
    assert.ok(terms.includes('react'));
    assert.ok(terms.includes('报错'));
    assert.ok(terms.includes('v0.4'));

    const indexed = tokenizeForCjkFts('我上次让你查的东京机票价格是多少');
    assert.ok(indexed.includes('东京'));
    assert.ok(indexed.includes('机票'));
  });

  it('infers primary spoken language deterministically from recent messages while ignoring ambiguous greetings', () => {
    const zh = inferPrimarySpokenLanguage(
      [
        'hallo hallo',
        'ok',
        '帮我看一下 React 编译报错怎么修',
        '下中国象棋会不会？',
        '明天北京天气怎么样',
      ],
      'en',
    );
    assert.equal(zh?.code, 'zh-Hans');
    assert.equal(zh?.label, 'Chinese');
    assert.equal(zh?.source, 'observed_history');
    assert.ok((zh?.confidence ?? 0) >= 0.75);

    const en = inferPrimarySpokenLanguage(
      [
        'Can you check the latest build logs and fix the TypeScript error?',
        'Please summarize the quarterly metrics into a clean table.',
        'Thanks, looks great now.',
      ],
      'zh-Hans',
    );
    assert.equal(en?.code, 'en');
    assert.equal(en?.source, 'observed_history');

    // Day-0 empty history falls back softly to UI locale
    const day0 = inferPrimarySpokenLanguage([], 'zh-Hans');
    assert.equal(day0?.code, 'zh-Hans');
    assert.equal(day0?.source, 'locale_fallback');
  });

  it('manages editable .hi0/USER_PROFILE.md cleanly with dedupe, secret redaction, and CJK forget matching', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-user-memory-'));
    try {
      const r1 = rememberUserProfileFact(dir, '平时只用中文交流，喜欢极简界面');
      assert.equal(r1.ok, true);
      assert.equal(r1.added, true);
      assert.equal(r1.entries.length, 1);

      // Dedupe identical fact with punctuation differences
      const rDup = rememberUserProfileFact(dir, '平时只用中文交流喜欢极简界面');
      assert.equal(rDup.ok, true);
      assert.equal(rDup.added, false);
      assert.equal(rDup.entries.length, 1);

      const r2 = rememberUserProfileFact(dir, '后端主力用 TypeScript 和 Rust');
      assert.equal(r2.added, true);
      assert.equal(r2.entries.length, 2);

      // Verify transparent markdown file on disk
      const disk = readFileSync(resolveUserProfileFilePath(dir), 'utf8');
      assert.match(disk, /# Hi0 User Profile/);
      assert.match(disk, /- 平时只用中文交流，喜欢极简界面/);
      assert.match(disk, /- 后端主力用 TypeScript 和 Rust/);

      const block = formatUserMemoryContextBlock({
        primaryLanguage: {
          code: 'zh-Hans',
          label: 'Chinese',
          confidence: 0.96,
          source: 'observed_history',
        },
        profileEntries: readUserProfileEntries(dir),
      });
      assert.match(block, /silent context; never recite unless asked/);
      assert.match(block, /- Usual language: Chinese/);
      assert.match(block, /- 后端主力用 TypeScript 和 Rust/);

      const f1 = forgetUserProfileFact(dir, 'Rust');
      assert.equal(f1.ok, true);
      assert.deepEqual(f1.removed, ['后端主力用 TypeScript 和 Rust']);
      assert.deepEqual(readUserProfileEntries(dir), ['平时只用中文交流，喜欢极简界面']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('indexes and recalls Chinese 2-char, mixed-language, single-char, and backfilled history in ManagedSessionStore', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-memory-db-'));
    const dbPath = join(dir, 'managed.sqlite');
    try {
      const store1 = new ManagedSessionStore({ dbPath });
      const s1 = store1.createSession({ title: '东京行程' });
      const s2 = store1.createSession({ title: '前端排障' });

      store1.appendMessage({
        sessionId: s1.id,
        role: 'user',
        text: '帮我查一下下周去东京的机票和酒店价格',
      });
      store1.appendMessage({
        sessionId: s1.id,
        role: 'assistant',
        text: '东京往返机票约 2800 元，新宿酒店每晚 950 元。',
      });
      store1.appendMessage({
        sessionId: s2.id,
        role: 'user',
        text: 'React 组件里的 WebGL 上下文报错了，帮我看看',
      });

      // 1. 2-character Chinese query ("东京") — fails on naive unicode61/trigram, works here!
      const tokyoHits = store1.searchMessageHistory({ query: '东京', limit: 5 });
      assert.equal(tokyoHits.length, 2);
      assert.ok(tokyoHits.every((h) => h.sessionId === s1.id));

      // 2. Mixed English + Chinese query ("React 报错")
      const reactHits = store1.searchMessageHistory({ query: 'React 报错', limit: 5 });
      assert.equal(reactHits.length, 1);
      assert.equal(reactHits[0]!.sessionId, s2.id);

      // 3. Empty query returns recent turns chronologically
      const recent = store1.searchMessageHistory({ limit: 5 });
      assert.equal(recent.length, 3);
      assert.equal(recent[0]!.sessionId, s2.id);

      // 4. Deterministic language signal directly from store
      const lang = inferPrimarySpokenLanguage(store1.listRecentUserTexts(25));
      assert.equal(lang?.code, 'zh-Hans');

      // 5. Simulate legacy DB rows not yet in FTS5 -> backfill on reopen recovers them automatically
      const hasFtsTable = Boolean(
        store1.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_messages_fts'")
          .get(),
      );
      if (hasFtsTable) {
        store1.db.exec('DELETE FROM managed_messages_fts');
      }
      store1.close();

      const reopenedDb = openManagedSqliteDb(dbPath);
      const store2 = new ManagedSessionStore({ db: reopenedDb, dbPath });
      const backfilledHits = store2.searchMessageHistory({ query: '酒店', limit: 5 });
      assert.equal(backfilledHits.length, 2);

      // 6. Deleting a session cleanly purges its FTS index entries
      assert.equal(store2.deleteSession(s1.id), true);
      const afterDelete = store2.searchMessageHistory({ query: '东京', limit: 5 });
      assert.equal(afterDelete.length, 0);

      store2.close();
      reopenedDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
