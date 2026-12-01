/**
 * MyDiarySync ver01 - storage-drive.js
 * Google Drive API v3 直結同期 / マルチユーザーキャッシュ分離 /
 * 楽観的マージ＆競合退避 / 人間可読Markdown自動出力 / AES-256-GCM暗号化 / IndexedDB大容量キャッシュ
 */

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';

export class StorageDriveManager {
  constructor() {
    this.tokenClient = null;
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.userProfile = null; // { sub, email, name }
    this.rootFolderId = null;
    this.folderCache = new Map(); // path -> folderId
    this.db = null;
    this.isSyncing = false;
  }

  /**
   * 初期化：IndexedDBオープン & Google Identity Services準備
   */
  async init() {
    this.db = await this._openIndexedDB();
  }

  _openIndexedDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('MyDiarySync_Storage_v01', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        // 記事メタデータストア（userId + entryId でマルチユーザー分離）
        if (!db.objectStoreNames.contains('entries')) {
          const store = db.createObjectStore('entries', { keyPath: 'storageKey' });
          store.createIndex('userId', 'userId', { unique: false });
        }
        // メディアキャッシュ（サムネイル・原本Blob大容量保持）
        if (!db.objectStoreNames.contains('mediaCache')) {
          db.createObjectStore('mediaCache', { keyPath: 'mediaId' });
        }
        // オフライン未同期キュー
        if (!db.objectStoreNames.contains('syncQueue')) {
          db.createObjectStore('syncQueue', { keyPath: 'queueId', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  getCurrentUserId() {
    return this.userProfile?.sub || 'local_guest';
  }

  /**
   * Google OAuth 2.0 ログイン初期化＆実行
   */
  authenticate(clientId, interactive = true) {
    return new Promise((resolve, reject) => {
      if (!clientId) {
        return reject(new Error('設定画面から「Google OAuth クライアントID」を入力してください。'));
      }
      if (!window.google?.accounts?.oauth2) {
        return reject(new Error('Google認証ライブラリの読み込み中です。数秒後に再度お試しください。'));
      }

      this.tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId.trim(),
        scope: DRIVE_SCOPE,
        callback: async (tokenResponse) => {
          if (tokenResponse.error) {
            return reject(new Error(`Google認証エラー: ${tokenResponse.error}`));
          }
          this.accessToken = tokenResponse.access_token;
          this.tokenExpiresAt = Date.now() + (Number(tokenResponse.expires_in || 3500) * 1000);
          try {
            await this._fetchUserProfile();
            resolve(this.userProfile);
          } catch (err) {
            reject(err);
          }
        }
      });

      this.tokenClient.requestAccessToken({
        prompt: interactive ? 'consent' : ''
      });
    });
  }

  isLoggedIn() {
    return Boolean(this.accessToken && Date.now() < this.tokenExpiresAt - 30000);
  }

  async _fetchUserProfile() {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${this.accessToken}` }
    });
    if (!res.ok) throw new Error('ユーザー情報の取得に失敗しました');
    this.userProfile = await res.json();
    localStorage.setItem('mds_last_user_sub', this.userProfile.sub);
    return this.userProfile;
  }

  /**
   * 認証付きFetchラッパー
   */
  async _driveFetch(url, options = {}) {
    if (!this.isLoggedIn()) {
      throw new Error('Google Drive未ログイン、またはセッション期限切れです。');
    }
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.accessToken}`);
    const res = await fetch(url, { ...options, headers });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Drive API Error (${res.status}): ${errText}`);
    }
    return res;
  }

  /**
   * 指定パスのDriveフォルダを取得または自動作成（例: "MyDiarySync_Data/media/2026/12"）
   */
  async ensureFolderPath(folderPath) {
    if (this.folderCache.has(folderPath)) {
      return this.folderCache.get(folderPath);
    }
    const parts = folderPath.split('/').filter(Boolean);
    let parentId = 'root';
    let currentPath = '';

    for (const part of parts) {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      if (this.folderCache.has(currentPath)) {
        parentId = this.folderCache.get(currentPath);
        continue;
      }

      const q = encodeURIComponent(
        `name = '${part.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
      );
      const searchRes = await this._driveFetch(`${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name)`);
      const data = await searchRes.json();

      if (data.files && data.files.length > 0) {
        parentId = data.files[0].id;
      } else {
        const createRes = await this._driveFetch(`${DRIVE_API_BASE}/files`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: part,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentId]
          })
        });
        const created = await createRes.json();
        parentId = created.id;
      }
      this.folderCache.set(currentPath, parentId);
    }
    return parentId;
  }

  /**
   * フォルダ内の特定ファイル名検索
   */
  async _findFileInFolder(folderId, fileName) {
    const q = encodeURIComponent(
      `name = '${fileName.replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed = false`
    );
    const res = await this._driveFetch(`${DRIVE_API_BASE}/files?q=${q}&fields=files(id,name,modifiedTime)`);
    const data = await res.json();
    return data.files?.[0] || null;
  }

  /**
   * テキスト / JSON ファイルのアップロード（新規作成または上書き更新）
   */
  async uploadTextFile(folderPath, fileName, contentString, mimeType = 'application/json') {
    const folderId = await this.ensureFolderPath(folderPath);
    const existing = await this._findFileInFolder(folderId, fileName);

    const metadata = {
      name: fileName,
      mimeType,
      ...(existing ? {} : { parents: [folderId] })
    };

    const boundary = '-------MyDiarySyncBoundary' + Date.now();
    const multipartBody =
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
      `${contentString}\r\n` +
      `--${boundary}--`;

    const url = existing
      ? `${DRIVE_UPLOAD_BASE}/files/${existing.id}?uploadType=multipart`
      : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart`;

    const res = await this._driveFetch(url, {
      method: existing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: multipartBody
    });
    return await res.json();
  }

  /**
   * 写真・動画バイナリのResumableアップロード（大容量動画も安全転送）
   */
  async uploadMediaBlob(folderPath, fileName, blob) {
    const folderId = await this.ensureFolderPath(folderPath);
    const mimeType = blob.type || 'application/octet-stream';

    // Resumable Upload セッション開始
    const initRes = await this._driveFetch(`${DRIVE_UPLOAD_BASE}/files?uploadType=resumable`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(blob.size)
      },
      body: JSON.stringify({
        name: fileName,
        parents: [folderId]
      })
    });

    const uploadUrl = initRes.headers.get('Location');
    if (!uploadUrl) throw new Error('DriveアップロードURLの取得に失敗しました');

    const uploadRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: blob
    });
    if (!uploadRes.ok) {
      throw new Error(`メディアアップロード失敗 (${uploadRes.status})`);
    }
    return await uploadRes.json(); // { id, name, mimeType }
  }

  /**
   * メディア取得（IndexedDBキャッシュ優先 -> なければGoogle DriveからDLしてキャッシュ保存）
   */
  async getMediaObjectUrl(mediaId, driveFileId) {
    // 1. IndexedDBキャッシュ確認
    const cached = await this._idbGet('mediaCache', mediaId);
    if (cached?.blob) {
      return URL.createObjectURL(cached.blob);
    }
    // 2. Driveからダウンロード
    if (!driveFileId || !this.isLoggedIn()) return null;

    const res = await this._driveFetch(`${DRIVE_API_BASE}/files/${driveFileId}?alt=media`);
    const blob = await res.blob();
    await this._idbPut('mediaCache', {
      mediaId,
      blob,
      cachedAt: Date.now()
    });
    return URL.createObjectURL(blob);
  }

  /**
   * ローカルIndexedDBへメディアBlobを即時保存
   */
  async cacheMediaLocally(mediaId, blob) {
    await this._idbPut('mediaCache', {
      mediaId,
      blob,
      cachedAt: Date.now()
    });
  }

  // ========================================================================
  // クライアントサイド AES-256-GCM 暗号化 / 復号（オプション）
  // ========================================================================
  async _deriveCryptoKey(passphrase, saltBytes) {
    const enc = new TextEncoder();
    const baseKey = await crypto.subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: 100000,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async encryptText(plainText, passphrase) {
    if (!passphrase || !plainText) return plainText;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await this._deriveCryptoKey(passphrase, salt);
    const cipherBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plainText)
    );
    const combined = new Uint8Array(salt.length + iv.length + cipherBuf.byteLength);
    combined.set(salt, 0);
    combined.set(iv, salt.length);
    combined.set(new Uint8Array(cipherBuf), salt.length + iv.length);
    return 'ENC_V1:' + btoa(String.fromCharCode(...combined));
  }

  async decryptText(cipherText, passphrase) {
    if (!cipherText || !cipherText.startsWith('ENC_V1:')) return cipherText;
    if (!passphrase) return '🔒 [暗号化された本文：設定画面でパスフレーズを入力すると復号されます]';
    try {
      const raw = Uint8Array.from(atob(cipherText.slice(7)), (c) => c.charCodeAt(0));
      const salt = raw.slice(0, 16);
      const iv = raw.slice(16, 28);
      const data = raw.slice(28);
      const key = await this._deriveCryptoKey(passphrase, salt);
      const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return new TextDecoder().decode(plainBuf);
    } catch {
      return '⚠️ [復号エラー：暗号化パスフレーズが一致しません]';
    }
  }

  // ========================================================================
  // 記事の双方向マージ同期 ＆ 人間可読Markdownアーカイブ生成
  // ========================================================================
  async syncAllEntries(config) {
    if (this.isSyncing) return await this.getAllLocalEntries(config);
    this.isSyncing = true;

    try {
      const rootName = config.driveFolderName || 'MyDiarySync_Data';
      const userId = this.getCurrentUserId();

      // 1. 未同期キューがあれば先に処理
      if (this.isLoggedIn() && navigator.onLine) {
        await this._flushSyncQueue(config);
      }

      // 2. ローカル記事取得
      const localEntries = await this.getAllLocalEntries(config);
      if (!this.isLoggedIn() || !navigator.onLine) {
        return localEntries;
      }

      // 3. Drive上の diary_entries.json 取得
      const folderId = await this.ensureFolderPath(rootName);
      const remoteFile = await this._findFileInFolder(folderId, 'diary_entries.json');
      let remoteEntries = [];

      if (remoteFile) {
        const res = await this._driveFetch(`${DRIVE_API_BASE}/files/${remoteFile.id}?alt=media`);
        const json = await res.json();
        remoteEntries = Array.isArray(json.entries) ? json.entries : [];
      }

      // 4. 記事IDごとのマージ（updatedAtが新しい方を採用＋同時編集競合は退避）
      const mergedMap = new Map();
      const conflictCopies = [];

      for (const r of remoteEntries) {
        const decryptedBody = await this.decryptText(r.body, config.encryptPassphrase);
        mergedMap.set(r.id, { ...r, body: decryptedBody });
      }

      for (const l of localEntries) {
        if (!mergedMap.has(l.id)) {
          mergedMap.set(l.id, l);
        } else {
          const r = mergedMap.get(l.id);
          if (l.updatedAt > r.updatedAt) {
            // 僅差の同時編集衝突検知（別端末で別内容が書かれていた場合は競合退避）
            if (r.body !== l.body && Math.abs(l.updatedAt - r.updatedAt) < 60000) {
              conflictCopies.push({
                ...r,
                id: `${r.id}_conflict_${Date.now()}`,
                title: `[競合バックアップ] ${r.title || '無題'}`
              });
            }
            mergedMap.set(l.id, l);
          }
        }
      }

      for (const c of conflictCopies) {
        mergedMap.set(c.id, c);
      }

      // 削除済みエントリの除外（deletedAtがあるものは同期保持しつつUI除外）
      const mergedList = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.dateTime) - new Date(a.dateTime)
      );

      // 5. ローカルIndexedDB更新
      for (const entry of mergedList) {
        await this._idbPut('entries', {
          ...entry,
          userId,
          storageKey: `${userId}::${entry.id}`
        });
      }

      // 6. Driveへ書き戻し（暗号化オプション適用）
      const exportPayload = [];
      for (const entry of mergedList) {
        const bodyToStore = config.encryptBody
          ? await this.encryptText(entry.body, config.encryptPassphrase)
          : entry.body;
        exportPayload.push({ ...entry, body: bodyToStore });
      }

      await this.uploadTextFile(
        rootName,
        'diary_entries.json',
        JSON.stringify({ version: '01', updatedAt: Date.now(), entries: exportPayload }, null, 2),
        'application/json'
      );

      return mergedList.filter((e) => !e.deleted);
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * 記事保存（オフライン時はキューへ積んで即座にローカル保存）
   */
  async saveEntry(entry, pendingFiles = [], config = {}) {
    const userId = this.getCurrentUserId();
    const now = Date.now();
    const record = {
      ...entry,
      updatedAt: now,
      createdAt: entry.createdAt || now
    };

    // ローカルへ即時保存
    await this._idbPut('entries', {
      ...record,
      userId,
      storageKey: `${userId}::${record.id}`
    });

    // オフラインまたは未ログインならキューに積んでBackground Sync登録
    if (!this.isLoggedIn() || !navigator.onLine) {
      await this._idbPut('syncQueue', {
        entryId: record.id,
        pendingMediaIds: pendingFiles.map((f) => f.mediaId),
        queuedAt: now
      });
      if ('serviceWorker' in navigator && 'SyncManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        await reg.sync.register('mydiarysync-drive-sync').catch(() => {});
      }
      return { synced: false, entry: record };
    }

    // オンライン時：添付メディアをDriveの media/YYYY/MM/ へアップロード
    const rootName = config.driveFolderName || 'MyDiarySync_Data';
    const dt = new Date(record.dateTime);
    const yyyy = String(dt.getFullYear());
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const mediaFolder = `${rootName}/media/${yyyy}/${mm}`;

    for (const pf of pendingFiles) {
      const targetMedia = record.media.find((m) => m.mediaId === pf.mediaId);
      if (!targetMedia) continue;

      if (pf.originalBlob) {
        const uploadedOrig = await this.uploadMediaBlob(mediaFolder, pf.fileName, pf.originalBlob);
        targetMedia.driveFileId = uploadedOrig.id;
      }
      if (pf.thumbBlob) {
        const uploadedThumb = await this.uploadMediaBlob(mediaFolder, `thumb_${pf.fileName}.jpg`, pf.thumbBlob);
        targetMedia.driveThumbId = uploadedThumb.id;
      }
    }

    // 更新されたmedia IDでローカル再保存
    await this._idbPut('entries', {
      ...record,
      userId,
      storageKey: `${userId}::${record.id}`
    });

    // 全体JSON同期 ＆ 人間可読Markdown出力
    const allEntries = await this.syncAllEntries(config);
    if (config.readableMarkdown !== false && !config.encryptBody) {
      await this._updateReadableMonthlyMarkdown(rootName, yyyy, mm, allEntries);
    }

    return { synced: true, entry: record };
  }

  /**
   * 人間可読アーカイブ（readable_archive/YYYY/YYYY-MM.md）の自動生成・同期
   */
  async _updateReadableMonthlyMarkdown(rootName, yyyy, mm, allEntries) {
    const prefix = `${yyyy}-${mm}`;
    const monthEntries = allEntries
      .filter((e) => !e.deleted && e.dateTime.startsWith(prefix))
      .sort((a, b) => new Date(a.dateTime) - new Date(b.dateTime));

    const lines = [`# 日記アーカイブ (${yyyy}年${mm}月)\n`];
    for (const e of monthEntries) {
      const dateStr = e.dateTime.replace('T', ' ');
      const tags = (e.tags || []).map((t) => `#${t}`).join(' ');
      lines.push(`## ${dateStr} ${e.weather || ''} ${e.mood || ''} ${e.title || '無題'}`);
      if (tags) lines.push(`- タグ: ${tags}`);
      if (e.spots && e.spots.length > 0) {
        const spotText = e.spots.map((s) => `${s.label || '地点'} (${s.lat.toFixed(4)}, ${s.lng.toFixed(4)})`).join(' / ');
        lines.push(`- 場所: ${spotText}`);
      }
      lines.push(`\n${e.body || ''}\n`);
      if (e.media && e.media.length > 0) {
        lines.push(`- 添付メディア: ${e.media.map((m) => m.fileName).join(', ')}`);
      }
      lines.push('\n---\n');
    }

    await this.uploadTextFile(
      `${rootName}/readable_archive/${yyyy}`,
      `${yyyy}-${mm}.md`,
      lines.join('\n'),
      'text/markdown'
    );
  }

  async _flushSyncQueue(config) {
    const queue = await this._idbGetAll('syncQueue');
    if (!queue.length) return;
    const userId = this.getCurrentUserId();

    for (const item of queue) {
      const entry = await this._idbGet('entries', `${userId}::${item.entryId}`);
      if (entry) {
        const pendingFiles = [];
        for (const mId of item.pendingMediaIds || []) {
          const cachedOrig = await this._idbGet('mediaCache', mId);
          const cachedThumb = await this._idbGet('mediaCache', `${mId}_thumb`);
          const meta = (entry.media || []).find((m) => m.mediaId === mId);
          if (cachedOrig?.blob && meta) {
            pendingFiles.push({
              mediaId: mId,
              fileName: meta.fileName,
              originalBlob: cachedOrig.blob,
              thumbBlob: cachedThumb?.blob || null
            });
          }
        }
        await this.saveEntry(entry, pendingFiles, config);
      }
      await this._idbDelete('syncQueue', item.queueId);
    }
  }

  async getAllLocalEntries(config = {}) {
    const userId = this.getCurrentUserId();
    const all = await this._idbGetAll('entries');
    const mine = all.filter((e) => e.userId === userId && !e.deleted);
    for (const e of mine) {
      if (e.body && e.body.startsWith('ENC_V1:')) {
        e.body = await this.decryptText(e.body, config.encryptPassphrase);
      }
    }
    return mine.sort((a, b) => new Date(b.dateTime) - new Date(a.dateTime));
  }

  async getPendingQueueCount() {
    const q = await this._idbGetAll('syncQueue');
    return q.length;
  }

  // IndexedDB ヘルパー群
  _idbGet(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  _idbGetAll(storeName) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  _idbPut(storeName, value) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).put(value);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }

  _idbDelete(storeName, key) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }
}