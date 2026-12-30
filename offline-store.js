/* Local data is partitioned by the authenticated Firebase UID. */
(function (root) {
  'use strict';
  const THUMB_LIMIT = 20 * 1024 * 1024;
  let database;
  function open() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('zebrol-offline-v1', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('lists', { keyPath: 'uid' });
        db.createObjectStore('pending', { keyPath: 'key' }).createIndex('uid', 'uid');
        db.createObjectStore('thumbs', { keyPath: 'key' });
      };
      request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
      request.onerror = () => { database = null; reject(request.error); };
      request.onblocked = () => { database = null; reject(new Error('Feche as outras abas do Zebrol e tente novamente.')); };
    });
    return database;
  }
  async function transact(stores, mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Não foi possível guardar os dados.'));
      try { operation(tx, value => { result = value; }); }
      catch (error) { tx.abort(); reject(error); }
    });
  }
  function clean(item) {
    const result = { ...item };
    delete result.image;
    delete result._pending;
    delete result._pendingError;
    delete result._duplicateId;
    delete result._previewOnly;
    delete result._creationToken;
    return result;
  }
  const keyFor = (uid, id) => uid + ':' + id;
  const thumbKey = (uid, id, version) => keyFor(uid, id) + ':' + (version || 'legacy');
  function getList(uid) {
    return transact(['lists'], 'readonly', (tx, done) => {
      const store=tx.objectStore('lists');
      store.get(uid).onsuccess=e=>{
        const base=e.target.result;
        if(!base?.split){done(base?.items||[]);return;}
        const values=store.getAll(IDBKeyRange.bound([uid],[uid,[]]));
        values.onsuccess=()=>{
          const rows=new Map(values.result.map(r=>[r.item.id,r.item]));
          done(base.ids.map(id=>rows.get(id)).filter(Boolean));
        };
      };
    });
  }
  function putList(uid, items) {
    return transact(['lists'], 'readwrite', tx => tx.objectStore('lists').put({ uid, items: items.map(clean) }));
  }
  // Separate keys in the existing store. The first server snapshot replaces the legacy list atomically.
  function saveRecords(uid,rows,changes){
    return transact(['lists'],'readwrite',tx=>{
      const store=tx.objectStore('lists');
      if(!changes){
        store.delete(IDBKeyRange.bound([uid],[uid,[]]));
        for(const row of rows)store.put({uid:[uid,row.id],item:clean(row)});
        store.put({uid,split:true,ids:rows.map(row=>row.id)});
        return;
      }
      store.get(uid).onsuccess=e=>{
        const base=e.target.result;
        if(!base?.split){tx.abort();return;}
        const ids=new Set(base.ids);
        for(const change of changes){
          const id=change.doc.id;
          if(change.type==='removed'){ids.delete(id);store.delete([uid,id]);}
          else{ids.add(id);store.put({uid:[uid,id],item:clean({...change.doc.data(),id})});}
        }
        if(changes.some(c=>c.type!=='modified')||ids.size!==base.ids.length)store.put({uid,split:true,ids:[...ids]});
      };
    });
  }
  function getPending(uid) {
    return transact(['pending'], 'readonly', (tx, done) => {
      tx.objectStore('pending').index('uid').getAll(uid).onsuccess = e => done(e.target.result.sort((a,b) => a.created - b.created));
    });
  }
  function pendingOne(uid, id) {
    return transact(['pending'], 'readonly', (tx, done) => {
      tx.objectStore('pending').get(keyFor(uid,id)).onsuccess = e => done(e.target.result || null);
    });
  }
  async function enqueue(uid, id, item, image, thumbnail, confirmedNames = [], actorName = '') {
    const entry = { key: keyFor(uid,id), uid, id, item: clean(item), image, thumbnail, confirmedNames, actorName, created: Date.now(), token: crypto.randomUUID(), error: '' };
    await transact(['pending'], 'readwrite', tx => tx.objectStore('pending').add(entry));
    return entry;
  }
  function confirmDifferent(uid,id,existingId) {
    return transact(['pending'],'readwrite',tx=>{const store=tx.objectStore('pending');store.get(keyFor(uid,id)).onsuccess=e=>{const row=e.target.result;if(row)store.put({...row,confirmedNames:[...new Set([...(row.confirmedNames||[]),existingId])],duplicateId:'',error:'',nextAt:0,blocked:false,attempts:0,duplicateId:''});};});
  }
  function setPendingError(uid, id, message, duplicateId = '', code = '') {
    return transact(['pending'], 'readwrite', tx => {
      const store = tx.objectStore('pending');
      store.get(keyFor(uid,id)).onsuccess = e => { if(e.target.result) store.put({ ...e.target.result, error: message, duplicateId, attempts:(e.target.result.attempts||0)+1, nextAt:Date.now()+Math.min(900000,30000*Math.pow(2,Math.min((e.target.result.attempts||0)+1,5))), blocked:['permission-denied','unauthenticated'].includes(code) }); };
    });
  }
  function retryPending(uid,id){return transact(['pending'],'readwrite',tx=>{const store=tx.objectStore('pending');store.get(keyFor(uid,id)).onsuccess=e=>{if(e.target.result)store.put({...e.target.result,nextAt:0,blocked:false,attempts:0});};});}
  // The outbox is removed only after a successful server commit; promote text
  // into the local list in the same local transaction for restart safety.
  function discardPending(uid,id) { return transact(['pending'],'readwrite',tx=>tx.objectStore('pending').delete(keyFor(uid,id))); }
  function confirm(entry) {
    return transact(['pending','lists'], 'readwrite', tx => {
      const lists = tx.objectStore('lists');
      lists.get(entry.uid).onsuccess = e => {
        const base=e.target.result;
        if(base?.split){
          if(!base.ids.includes(entry.id)){
            base.ids.push(entry.id);lists.put(base);
            lists.put({uid:[entry.uid,entry.id],item:clean({...entry.item,id:entry.id})});
          }
          tx.objectStore('pending').delete(entry.key);return;
        }
        const rows = base?.items || [];
        if (!rows.some(row => row.id === entry.id)) rows.push({ ...entry.item, id: entry.id });
        lists.put({ uid: entry.uid, items: rows });
        tx.objectStore('pending').delete(entry.key);
      };
    });
  }
  function merge(items, pending) {
    const rows = new Map(items.map(item => [item.id, item]));
    pending.forEach(entry => rows.set(entry.id, { ...entry.item, id: entry.id, _pending: true, _pendingError: entry.error, _duplicateId: entry.duplicateId }));
    return [...rows.values()];
  }
  function getThumb(uid, id, version) {
    return transact(['thumbs','lists'], 'readwrite', (tx, done) => {
      const store = tx.objectStore('thumbs');
      store.get(thumbKey(uid,id,version)).onsuccess = e => {
        const value = e.target.result;
        if(value) { const meta=tx.objectStore('lists');
          meta.get('~thumb-index').onsuccess=event=>{
            const index=event.target.result;
            const row=index?.rows.find(r=>r.key===value.key);
            if(row && Date.now()-row.touched>60000){row.touched=Date.now();meta.put(index);}
          }; }
        done(value?.image || '');
      };
    });
  }
  function putThumb(uid,id,version,image) {
    if (!image || image.length * 2 > THUMB_LIMIT) return Promise.resolve();
    return transact(['thumbs','lists'], 'readwrite', tx => {
      const store = tx.objectStore('thumbs');
      const entry = { key: thumbKey(uid,id,version), ownerKey: keyFor(uid,id), image, bytes: image.length * 2, touched: Date.now() };
      const meta=tx.objectStore('lists'),key='~thumb-index';
      const second=String(id).endsWith('~second-photo'),limit=second?8*1024*1024:THUMB_LIMIT;
      if(entry.bytes>limit)return;
      function insert(rows){
        const keep=rows.filter(r=>{
          if(r.ownerKey!==entry.ownerKey)return true;
          store.delete(r.key);return false;
        });
        const group=keep.filter(r=>r.ownerKey.endsWith('~second-photo')===second);
        let total=group.reduce((n,r)=>n+r.bytes,entry.bytes);
        const evicted=new Set();
        if(total>limit)for(const r of group.sort((a,b)=>a.touched-b.touched)){
          store.delete(r.key);evicted.add(r.key);total-=r.bytes;if(total<=limit)break;
        }
        const {image:unused,...info}=entry;
        store.put(entry);meta.put({uid:key,rows:[...keep.filter(r=>!evicted.has(r.key)),info]});
      }
      meta.get(key).onsuccess=e=>{
        if(e.target.result){insert(e.target.result.rows);return;}
        const rows=[];
        store.openCursor().onsuccess=event=>{
          const cursor=event.target.result;
          if(!cursor){insert(rows);return;}
          const {image:unused,...info}=cursor.value;
          rows.push(info);cursor.continue();
        };
      };
    });
  }
  root.ZebrolOffline = { open, saveRecords, retryPending, confirmDifferent, discardPending, getList, putList, getPending, pendingOne, enqueue, confirm, setPendingError, merge, getThumb, putThumb, clean, THUMB_LIMIT };
})(typeof window !== 'undefined' ? window : globalThis);
