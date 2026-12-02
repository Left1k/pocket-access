// All device and session keys stay in the local browser's IndexedDB.
(() => {
  'use strict';
  const requestPrefix = 'ATLAS-REQUEST-1.';
  const approvalPrefix = 'ATLAS-APPROVAL-1.';
  const encoder = new TextEncoder();
  const magic = encoder.encode('ATLAS-GRANT-1\0');
  const rsa = {name: 'RSA-OAEP', hash: 'SHA-256'};
  const scope = new URL('.', location.href).pathname;
  const knownSessions = new WeakMap();
  let connection;

  function encode(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decode(text, prefix = '') {
    if (typeof text !== 'string' || text.length > 1024 || !text.startsWith(prefix)) {
      throw new Error('Проверьте код и скопируйте его целиком.');
    }
    const body = text.slice(prefix.length);
    if (!/^[\w-]+$/.test(body)) throw new Error('В коде есть лишние символы.');
    const bytes = Uint8Array.from(atob(body.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    if (encode(bytes) !== body) throw new Error('Неверный формат кода.');
    return bytes;
  }

  function database() {
    if (connection) return connection;
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('trip-pocket-device:' + scope, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('keys');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); connection = undefined; };
        db.onclose = () => { connection = undefined; };
        resolve(db);
      };
    }).catch(error => { connection = undefined; throw error; });
    return connection;
  }

  async function transaction(mode, action) {
    const db = await database();
    return new Promise((resolve, reject) => {
      const tx = mode === 'readwrite'
        ? db.transaction('keys', mode, {durability:'strict'})
        : db.transaction('keys', mode);
      const request = action(tx.objectStore('keys'), tx);
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = () => reject(tx.error || new Error('Операция с памятью устройства прервана.'));
    });
  }
  const read = key => transaction('readonly', store => store.get(key));

  async function deviceKeys() {
    const existing = await read('device');
    if (existing) return existing;
    const pair = await crypto.subtle.generateKey({
      ...rsa, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1])
    }, false, ['encrypt', 'decrypt']);
    try {
      await transaction('readwrite', store => store.add(pair, 'device'));
      return pair;
    } catch (error) {
      if (error.name !== 'ConstraintError') throw error;
      // Another tab enrolled the browser while this key was being generated.
      const winner = await read('device');
      if (!winner) throw error;
      return winner;
    }
  }

  async function unwrap(token, privateKey) {
    const bytes = decode(token, approvalPrefix);
    if (bytes.length !== 256) throw new Error('Подтверждение скопировано не полностью.');
    let clear;
    try {
      clear = new Uint8Array(await crypto.subtle.decrypt({name: rsa.name}, privateKey, bytes));
      if (clear.length !== magic.length + 32 || !magic.every((byte, i) => byte === clear[i])) {
        throw new Error();
      }
      return clear.slice(magic.length);
    } catch {
      throw new Error('Это подтверждение не подошло к запросу с этого устройства.');
    } finally {
      clear?.fill(0);
    }
  }

  async function open() {
    const pair = await deviceKeys();
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
    const token = await read('approval');
    let approved = false;
    if (token) {
      try {
        const factor = await unwrap(token, pair.privateKey);
        factor.fill(0);
        approved = true;
      } catch {
        // The user can submit a fresh approval for this device.
      }
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
    const hex = Array.from(digest.subarray(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
    const fingerprint = hex.toUpperCase().match(/.{4}/g).join('-');
    return {request: requestPrefix + encode(new Uint8Array(spki)), fingerprint, approved};
  }

  async function acceptApproval(token) {
    const pair = await deviceKeys();
    const factor = await unwrap(token, pair.privateKey);
    factor.fill(0);
    await transaction('readwrite', store => {
      store.put(token, 'approval');
      return store.delete('session');
    });
  }

  async function deriveSession(password, salt) {
    if (typeof password !== 'string') throw new TypeError('Введите пароль.');
    if (!(salt instanceof Uint8Array) || salt.length !== 16) throw new Error('Неверный формат данных.');
    const token = await read('approval');
    if (!token) throw new Error('Сначала подтвердите это устройство.');
    const pair = await deviceKeys();
    const factor = await unwrap(token, pair.privateKey);
    const passwordBytes = encoder.encode(password);
    const input = new Uint8Array(passwordBytes.length + 1 + factor.length);
    try {
      input.set(passwordBytes);
      input.set(factor, passwordBytes.length + 1);
      const material = await crypto.subtle.importKey('raw', input, 'PBKDF2', false, ['deriveKey']);
      const key = await crypto.subtle.deriveKey({
        name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt
      }, material, {name: 'AES-GCM', length: 256}, false, ['decrypt']);
      knownSessions.set(key, token);
      return key;
    } finally {
      passwordBytes.fill(0);
      factor.fill(0);
      input.fill(0);
    }
  }

  async function saveSession(key) {
    const token = knownSessions.get(key);
    if (!token) throw new Error('Сначала войдите на этом устройстве.');
    await transaction('readwrite', (store, tx) => {
      const grant = store.get('approval');
      grant.onsuccess = () => {
        if (grant.result === token) store.put({key, token}, 'session');
        else tx.abort();
      };
    });
  }

  async function resumeSession() {
    const [session, approval] = await Promise.all([read('session'), read('approval')]);
    if (!approval || session?.token !== approval) return null;
    const key = session.key;
    if (!key || key.extractable || key.algorithm?.name !== 'AES-GCM' || key.algorithm.length !== 256 ||
      key.type !== 'secret' || !key.usages.includes('decrypt')) return null;
    knownSessions.set(key, approval);
    return key;
  }

  // The key and migration schema arrive only from the authenticated private document.
  // All preference names and values live inside one authenticated, revisioned snapshot.
  async function openPreferences(secret, legacyPrefix, names) {
    const raw = decode(secret);
    if (raw.length !== 32 || !legacyPrefix || !names.length || names.some(name => !/^[a-zA-Z]+$/.test(name))) {
      throw new Error('Invalid settings schema');
    }
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt','decrypt']);
    const epoch = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)).subarray(0, 16));
    raw.fill(0);
    const slot = 'preferences-v1:' + epoch;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(slot + scope) : null;
    const eventTarget = new EventTarget();
    const pending = [];
    let snapshot = {rev:0, values:{}, imported:{}}, writing, status = 'idle';
    const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    const setStatus = next => {
      status = next;
      eventTarget.dispatchEvent(new Event('status'));
    };
    const algorithm = (iv, rev) => ({
      name:'AES-GCM', iv, additionalData:encoder.encode(JSON.stringify([slot, scope, rev]))
    });
    async function latest() {
      const row = await read(slot);
      if (row === undefined) return {rev:0, values:{}, imported:{}};
      if (!Number.isSafeInteger(row.rev) || row.rev < 1) throw Error('Invalid settings revision');
      const plain = await crypto.subtle.decrypt(algorithm(row.iv, row.rev), key, row.data);
      const state = JSON.parse(new TextDecoder().decode(plain));
      return {...state, rev:row.rev};
    }
    function apply(state, operation) {
      const {name, value, kind} = operation;
      if (kind === 'import') {
        // A restart between the IDB commit and plaintext cleanup must not replay old edits.
        if (state.imported[name] === value) return;
        state.imported[name] = value;
        state.values[name] = JSON.parse(value);
      } else if (kind === 'patch') {
        state.values[name] = {...state.values[name], ...value};
      } else {
        state.values[name] = value;
      }
    }
    async function commit(operations) {
      // WebCrypto cannot run inside a live IDB transaction. Compare the revision and retry
      // the merge if another tab committed while we were encrypting.
      for (;;) {
        const state = await latest();
        for (const op of operations) apply(state, op);
        const rev = state.rev + 1, iv = crypto.getRandomValues(new Uint8Array(12));
        const plain = encoder.encode(JSON.stringify({values:state.values, imported:state.imported}));
        const data = await crypto.subtle.encrypt(algorithm(iv, rev), key, plain);
        let committed = false;
        await transaction('readwrite', (store, tx) => {
          const previous = store.get(slot);
          previous.onsuccess = () => {
            if ((previous.result?.rev || 0) !== state.rev) return;
            try {store.put({rev, iv, data}, slot);committed=true;}
            catch {tx.abort();}
          };
          return previous;
        });
        if (committed) {
          if(rev>snapshot.rev)snapshot = {...state, rev};
          channel?.postMessage(rev);
          return;
        }
      }
    }
    try {
      snapshot = await latest();
      const legacy = [];
      for (const name of names) {
        const value = localStorage.getItem(legacyPrefix + name);
        if (value !== null) legacy.push({kind:'import', name, value});
      }
      if (legacy.length) {
        await commit(legacy);
        for (const {name, value} of legacy) {
          if (localStorage.getItem(legacyPrefix + name) === value) localStorage.removeItem(legacyPrefix + name);
        }
      }
    } catch (error) {
      channel?.close();
      throw error;
    }
    async function refresh() {
      const next = await latest();
      if (next.rev <= snapshot.rev) return;
      snapshot = next;
      eventTarget.dispatchEvent(new Event('refresh'));
    }
    function onRefresh(){
      refresh().catch(()=>{if(!pending.length)setStatus('read-error');});
    }
    if (channel) channel.onmessage = onRefresh;
    window.addEventListener('focus', onRefresh);
    window.addEventListener('pageshow', event=>{if(event.persisted)onRefresh();});
    function get(name, fallback) {
      const state = {values:{...snapshot.values}, imported:{}};
      for (const operation of pending) apply(state, operation);
      return clone(state.values[name] ?? fallback);
    }
    async function flush() {
      if (writing) return writing;
      if (!pending.length) {
        if(status==='read-error'){await refresh();setStatus('idle');}
        return;
      }
      setStatus('saving');
      writing = (async () => {
        while (pending.length) {
          const batch = pending.slice();
          await commit(batch);
          pending.splice(0, batch.length);
        }
        setStatus('saved');
      })().catch(error => {
        setStatus('error');
        throw error;
      }).finally(() => { writing = undefined; });
      return writing;
    }
    function queue(kind, name, value) {
      if (!names.includes(name)) throw Error('Unknown preference');
      pending.push({kind, name, value:clone(value)});
      // The visible status and explicit retry retain failed writes while this document is open.
      flush().catch(() => {});
    }
    return Object.freeze({
      get, set:(name, value) => queue('set', name, value), patch:(name, value) => queue('patch', name, value),
      flush, get status(){return status;}, get unsaved(){return pending.length > 0;},
      on:(type, fn) => eventTarget.addEventListener(type, fn)
    });
  }

  async function clearSession() {
    await transaction('readwrite', store => store.delete('session'));
  }

  window.TripDevice = Object.freeze({open, acceptApproval, deriveSession, saveSession, resumeSession, clearSession, openPreferences});
})();
