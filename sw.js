/**
 * MyDiarySync ver01 - Service Worker (sw.js)
 * オフラインキャッシュ / Android Web Share Target 受信 / バックグラウンド同期
 */

const CACHE_NAME = 'mydiarysync-shell-v01';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './storage-drive.js',
  './ai-service.js',
  './app.js',
  './manifest.json'
];

// インストール時にUIシェルをキャッシュ
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

// 古いキャッシュの削除
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// フェッチ制御：Androidからの共有POST受信 ＆ オフラインフォールバック
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Android Web Share Target (POST) のハンドリング
  if (event.request.method === 'POST' && url.searchParams.get('share-target') === '1') {
    event.respondWith(handleIncomingShare(event.request));
    return;
  }

  // Google API / CDN 以外はキャッシュ優先・ネットワーク更新
  if (event.request.method === 'GET' && url.origin === self.location.origin) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const fetchPromise = fetch(event.request)
          .then((response) => {
            if (response && response.status === 200) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return response;
          })
          .catch(() => cached);
        return cached || fetchPromise;
      })
    );
  }
});

// 共有された写真・動画・テキストを一時DBへ保存して画面へリダイレクト
async function handleIncomingShare(request) {
  try {
    const formData = await request.formData();
    const title = formData.get('title') || '';
    const text = formData.get('text') || '';
    const sharedUrl = formData.get('url') || '';
    const files = formData.getAll('media').filter((f) => f instanceof File && f.size > 0);

    await saveSharedPayloadToIDB({
      title,
      text: [text, sharedUrl].filter(Boolean).join('\n'),
      files,
      receivedAt: Date.now()
    });
  } catch (err) {
    console.error('[SW] Share target error:', err);
  }
  return Response.redirect('./index.html?shared=1', 303);
}

function saveSharedPayloadToIDB(payload) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('MyDiarySync_ShareInbox', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('inbox');
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('inbox', 'readwrite');
      tx.objectStore('inbox').put(payload, 'latest');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

// バックグラウンド同期イベント（オンライン復帰時にクライアントへ同期指示）
self.addEventListener('sync', (event) => {
  if (event.tag === 'mydiarysync-drive-sync') {
    event.waitUntil(
      self.clients.matchAll({ includeUncontrolled: true }).then((clients) => {
        clients.forEach((client) => client.postMessage({ type: 'TRIGGER_DRIVE_SYNC' }));
      })
    );
  }
});