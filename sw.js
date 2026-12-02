'use strict';

const RELEASE = 'dda17f13e69ecb84d1aa';
const scope = new URL(self.registration.scope);
const cachePrefix = 'trip-pocket:' + scope.pathname + ':';
const cacheName = cachePrefix + RELEASE;
const home = new URL('index.html', scope).href;
const assets = [
  'index.html', 'shell.css', 'shell.js', 'device.js', 'manifest.webmanifest', 'favicon.svg',
  'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png',
  'trip.enc'
].map(name => new URL(name, scope).href);
const assetUrls = new Set(assets);
const encrypted = new URL('trip.enc', scope).href;
const encryptedMagic = [65, 84, 76, 65, 83, 48, 49, 0];

async function validResponse(cache, url) {
  const response = await cache.match(url);
  if (!response || response.status !== 200 || response.redirected) return false;
  const html = /^text\/html\b/i.test(response.headers.get('Content-Type') || '');
  if (html !== (url === home)) return false;
  if (url !== encrypted) return true;

  const blob = await response.blob();
  if (blob.size <= encryptedMagic.length + 16 + 12 + 16) return false;
  const prefix = new Uint8Array(await blob.slice(0, encryptedMagic.length).arrayBuffer());
  return encryptedMagic.every((byte, i) => byte === prefix[i]);
}

async function snapshotReady() {
  if (!await caches.has(cacheName)) return false;
  const cache = await caches.open(cacheName);
  const checks = await Promise.all(assets.map(url => validResponse(cache, url)));
  return checks.every(Boolean);
}

let filling;
function fillSnapshot() {
  if (filling) return filling;
  filling = (async () => {
    if (await snapshotReady()) return;
    const cache = await caches.open(cacheName);
    const requests = assets.map(url => new Request(url, {
      cache: 'reload', credentials: 'omit', mode: 'same-origin', redirect: 'error'
    }));
    try {
      await cache.addAll(requests);
      if (!await snapshotReady()) throw new Error('Incomplete offline release');
    } catch (error) {
      await caches.delete(cacheName);
      throw error;
    }
  })().finally(() => { filling = undefined; });
  return filling;
}

self.addEventListener('install', event => {
  // An update waits until tabs using the previous release have closed.
  event.waitUntil(fillSnapshot());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    // A navigation already assigned to the previous worker may still be reading its files.
    const history=await caches.open('trip-pocket-active:' + scope.pathname);
    const previous=await history.match(home);
    const previousName=previous && await previous.text();
    const releases=(await caches.keys()).filter(key=>key.startsWith(cachePrefix));
    const current=releases.indexOf(cacheName);
    // Older releases did not record activation. Keep them until a known version takes over.
    if(previousName && previousName!==cacheName && releases.includes(previousName) && current>0){
      await Promise.all(releases.slice(0,current).filter(key=>key!==previousName).map(key=>caches.delete(key)));
    }
    await history.put(home,new Response(cacheName));
  })());
});

self.addEventListener('message', event => {
  const port = event.ports[0];
  if (event.data?.type !== 'ATLAS_OFFLINE_STATUS' || !port) return;
  event.waitUntil(snapshotReady().then(
    ready => port.postMessage({ready}),
    () => port.postMessage({ready: false})
  ));
});

async function fromSnapshot(url) {
  try {
    const hit = await caches.match(url, {cacheName});
    if (hit) return hit;
  } catch {
    // Retry through the same complete release if the browser temporarily loses its cache handle.
  }
  // Storage may have been cleared. Recover the full release as a unit.
  try {
    await fillSnapshot();
    const restored = await caches.match(url, {cacheName});
    if (restored) return restored;
  } catch {
    // The device is offline or the host does not have a complete release.
  }
  return Response.error();
}

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== scope.origin) return;
  url.search = '';
  url.hash = '';
  if (event.request.mode === 'navigate' && url.pathname === scope.pathname) {
    event.respondWith(fromSnapshot(home));
  } else if (assetUrls.has(url.href)) {
    event.respondWith(fromSnapshot(url.href));
  }
});
