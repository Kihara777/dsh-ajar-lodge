import { mark } from './dep.js'
self.addEventListener('install', () => { self.skipWaiting(); console.log(mark) })
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url)
  if (u.pathname.startsWith('/swprobe/') || u.pathname === '/favicon.ico') return
  e.respondWith(new Response('SW_WORKED ' + mark, { headers: { 'content-type': 'text/plain' } }))
})
