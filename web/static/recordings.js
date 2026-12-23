// recordings.js — dictations that have not reached their terminal yet.
//
// Each one is kept in Cache Storage under its own id, with the terminal it was
// made for in the URL, so a reload, a route change or Android discarding the
// page does not lose it. The tab that works on a recording holds a Web Lock on
// it: no other tab can offer, send or discard it meanwhile, and the browser
// releases the lock when the tab goes away.
//
//   keepRecording(wav, node, session) → recording
//   claimRecording(node, session)     → recording | null
//     The waiting recording of this terminal, or else of another one.
//
//   recording = { id, wav, node, session, stored, drop(), release() }
//     stored     resolves true once saved, false when the browser refused.
//     drop()     it was handed over or discarded: delete it.
//     release()  this tab is done with it, but it stays.
//
// Cache Storage and locks are missing on an insecure origin, where the mic is
// unavailable too.

import { u } from './base.js';
import telemetry from './telemetry.js';

const CACHE = 'mobux-dictation';
const PREFIX = u('dictation/');

// Also names the clip while it uploads, so it must be impossible to guess.
function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Resolves the function that releases the lock, or null when another tab has it.
function lock(url) {
  return new Promise((resolve, reject) => {
    navigator.locks
      .request(url, { ifAvailable: true }, (held) => {
        if (!held) return resolve(null);
        return new Promise((unlock) => resolve(unlock));
      })
      .catch(reject);
  });
}

export function keepRecording(wav, node, session) {
  const id = newId();
  const url = `${PREFIX}${id}?${new URLSearchParams({ node, session })}`;
  let unlock = null;
  const stored = (async () => {
    try {
      unlock = await lock(url);
      await (await caches.open(CACHE)).put(url, new Response(wav));
      return true;
    } catch (err) {
      telemetry.log('mic.store.err', { message: err?.message || String(err) });
      return false;
    }
  })();
  return {
    id,
    wav,
    node,
    session,
    stored,
    async drop() {
      if (await stored) await (await caches.open(CACHE)).delete(url);
      unlock?.();
    },
    async release() {
      await stored;
      unlock?.();
    },
  };
}

export async function claimRecording(node, session) {
  if (!window.caches) return null;
  const cache = await caches.open(CACHE);
  const waiting = (await cache.keys())
    .filter(({ url }) => url.startsWith(PREFIX))
    .map(({ url }) => {
      const { pathname, searchParams } = new URL(url);
      return {
        id: pathname.split('/').pop(),
        url,
        node: searchParams.get('node'),
        session: searchParams.get('session'),
      };
    });
  const here = (r) => r.node === node && r.session === session;
  for (const r of [...waiting.filter(here), ...waiting.filter((r) => !here(r))]) {
    const unlock = await lock(r.url);
    if (!unlock) continue;
    // Gone when the tab that held the lock finished with it.
    const found = await cache.match(r.url);
    if (!found) {
      unlock();
      continue;
    }
    return {
      ...r,
      wav: await found.blob(),
      stored: Promise.resolve(true),
      async drop() {
        await cache.delete(r.url);
        unlock();
      },
      async release() {
        unlock();
      },
    };
  }
  return null;
}
