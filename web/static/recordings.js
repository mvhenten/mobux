// recordings.js — dictations that have not reached their terminal yet.
//
// Each one is kept in Cache Storage under its own id, with the terminal it was
// made for in the URL, so a reload, a route change or Android discarding the
// page does not lose it. The tab that works on a recording holds a Web Lock on
// it: no other tab can offer, send or discard it meanwhile, and the browser
// releases the lock when the tab goes away.
//
// A recording the browser refuses to store stays in this page's memory instead,
// where a route change does not lose it and a reload asks first.
//
//   keepRecording({ wav, node, session, stamp }) → recording
//   claimRecording(node, stamp) → recording | null
//     The waiting recording of this terminal, or else of another one. `stamp`
//     is the tmux session's own identity (engine.sessionStamp).
//
//   recording = { id, wav, node, session, stamp, stored, drop(), release() }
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

const inMemory = new Set();
window.addEventListener('beforeunload', (e) => {
  if (inMemory.size) e.preventDefault();
});

function logError(stage, err) {
  telemetry.log('mic.store.err', { stage, message: err?.message || String(err) });
}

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

function makeRecording(url, fields, stored, unlock) {
  const recording = {
    ...fields,
    stored,
    async drop() {
      try {
        if (await stored) await (await caches.open(CACHE)).delete(url);
      } catch (err) {
        logError('delete', err);
      } finally {
        inMemory.delete(recording);
        unlock();
      }
    },
    async release() {
      await stored;
      unlock();
    },
  };
  return recording;
}

export function keepRecording(fields) {
  const { wav, node, session, stamp } = fields;
  const id = newId();
  const url = `${PREFIX}${id}?${new URLSearchParams({ node, session, stamp })}`;
  let unlock = () => {};
  const stored = (async () => {
    try {
      unlock = await lock(url);
      await (await caches.open(CACHE)).put(url, new Response(wav));
      return true;
    } catch (err) {
      logError('save', err);
      inMemory.add(recording);
      return false;
    }
  })();
  const recording = makeRecording(url, { ...fields, id }, stored, () => unlock());
  return recording;
}

export async function claimRecording(node, stamp) {
  if (!window.caches) return null;
  const waiting = [...inMemory];
  let cache;
  try {
    cache = await caches.open(CACHE);
    for (const { url } of await cache.keys()) {
      if (!url.startsWith(PREFIX)) continue;
      const { pathname, searchParams } = new URL(url);
      waiting.push({ url, id: pathname.split('/').pop(), ...Object.fromEntries(searchParams) });
    }
  } catch (err) {
    logError('list', err);
  }
  const here = (r) => r.node === node && r.stamp === stamp;
  for (const r of [...waiting.filter(here), ...waiting.filter((r) => !here(r))]) {
    if (inMemory.has(r)) return r;
    const { url, ...fields } = r;
    const unlock = await lock(url);
    if (!unlock) continue;
    try {
      // Gone when the tab that held the lock finished with it.
      const found = await cache.match(url);
      if (found) {
        const wav = await found.blob();
        return makeRecording(url, { ...fields, wav }, Promise.resolve(true), unlock);
      }
    } catch (err) {
      logError('read', err);
    }
    unlock();
  }
  return null;
}
