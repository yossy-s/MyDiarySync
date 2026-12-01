/**
 * MyDiarySync ver05 - sw.js
 * Service Worker（シェルキャッシュ更新 / Android Web Share Target 受信 / Background Sync）
 */

const CACHE_NAME = 'mydiarysync-shell-v071';
const SHELL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './storage-drive.js',
  './ai-service.js',
  './manifest.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Android Web Share Target (POST /share-target) 受信処理
  if (event.request.method === 'POST' && url.pathname.endsWith('share-target')) {
    event.respondWith(handleShareTarget(event.request));
    return;
  }

  // Google APIs / Gemini / OSMタイルはネットワーク直接
  if (url.origin !== location.origin) {
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const title = formData.get('title') || '';
    const text = formData.get('text') || '';
    const sharedUrl = formData.get('url') || '';
    const files = formData.getAll('media').filter((f) => f && f.size > 0);

    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('MyDiarySync_ShareInbox', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('inbox');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    await new Promise((resolve, reject) => {
      const tx = db.transaction('inbox', 'readwrite');
      tx.objectStore('inbox').put({
        title,
        text: [text, sharedUrl].filter(Boolean).join('\n'),
        files,
        receivedAt: Date.now()
      }, 'latest');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (err) {
    console.error('ShareTarget error:', err);
  }
  return Response.redirect('./index.html?shared=1', 303);
}

self.addEventListener('sync', (event) => {
  if (event.tag === 'sync-diary-entries') {
    event.waitUntil(
      self.clients.matchAll({ includeUncontrolled: true }).then((clients) => {
        clients.forEach((client) => client.postMessage({ type: 'TRIGGER_DRIVE_SYNC' }));
      })
    );
  }
});
