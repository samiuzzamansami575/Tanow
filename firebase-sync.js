/* Tanow cloud sync: Firebase Auth + Firestore, loaded as an ES module by index.html.
   Offline first: the app always saves on the device; this file only mirrors it to the cloud.
   Until FIREBASE_CONFIG is filled in, nothing here runs and the app stays fully offline. */

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCewxcJnm5mmEN6h8MxG82ywBWdEtKkf88",
  authDomain: "tanow-577.firebaseapp.com",
  projectId: "tanow-577",
  storageBucket: "tanow-577.firebasestorage.app",
  messagingSenderId: "1047493827588",
  appId: "1:1047493827588:web:f2e7795077adf73388a951"
};

const SDK = globalThis.__TANOW_SDK || "https://www.gstatic.com/firebasejs/10.12.2/";
const SECTIONS = ["tasks", "notes", "tx"];                       // arrays of items that have an id
const LOCAL_ONLY = ["tasks", "notes", "tx", "photo", "sv", "bkN", "demoBud", "cs"]; // never put in the settings section
const CHUNK = 250000;                                            // characters per Firestore document
const TOMB_DAYS = 90;
const META_KEY = "tanow_sync_meta";

/* ---------------- pure merge logic (also used by the tests) ---------------- */
function djb(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return h; }
function hashOf(o) { return djb(JSON.stringify(o)); }

/* stamp local changes: new or edited items get u = now, vanished items become tombstones */
function track(meta, section, items, now) {
  const m = (meta.items[section] = meta.items[section] || {});
  const t = (meta.tomb[section] = meta.tomb[section] || {});
  const seen = {};
  items.forEach(it => {
    if (!it || !it.id) return;
    seen[it.id] = 1;
    const h = hashOf(it);
    if (!m[it.id]) { m[it.id] = { h, u: now }; delete t[it.id]; }
    else if (m[it.id].h !== h) { m[it.id] = { h, u: now }; }
  });
  Object.keys(m).forEach(id => { if (!seen[id]) { t[id] = now; delete m[id]; } });
  const cut = now - TOMB_DAYS * 864e5;
  Object.keys(t).forEach(id => { if (t[id] < cut) delete t[id]; });
}

/* merge local and remote copies of one section. Newest change wins, a newer delete beats an older edit */
function mergeSection(local, remote) {
  // local / remote: { items: [{...item, __u}], tomb: {id: ts} }
  const byId = {}, order = [];
  const take = (it, src) => {
    const u = it.__u || 0;
    if (!byId[it.id]) { byId[it.id] = { it, u, src }; order.push(it.id); }
    else if (u > byId[it.id].u) { byId[it.id] = { it, u, src }; }
  };
  (local.items || []).forEach(it => take(it, "l"));
  (remote.items || []).forEach(it => take(it, "r"));
  const tomb = {};
  [local.tomb || {}, remote.tomb || {}].forEach(tb => Object.keys(tb).forEach(id => { tomb[id] = Math.max(tomb[id] || 0, tb[id]); }));
  const out = [];
  order.forEach(id => {
    const e = byId[id];
    if (tomb[id] && tomb[id] >= e.u) return;      // deleted after its last edit
    out.push(e.it);
  });
  Object.keys(tomb).forEach(id => { if (byId[id] && byId[id].u > tomb[id]) delete tomb[id]; });
  return { items: out, tomb };
}

function sameSet(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(k => b[k] === a[k]);
}
function signature(p) {
  const o = {}; (p.items || []).forEach(it => { o[it.id] = it.__u || 0; });
  const t = {}; Object.keys(p.tomb || {}).forEach(k => { t[k] = p.tomb[k]; });
  return { o, t };
}
function samePayload(a, b) { const x = signature(a), y = signature(b); return sameSet(x.o, y.o) && sameSet(x.t, y.t); }

const core = { djb, hashOf, track, mergeSection, samePayload, SECTIONS, LOCAL_ONLY, CHUNK };
globalThis.TanowSyncCore = core;

/* ---------------- everything below needs Firebase ---------------- */
const configured = !!((FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId && FIREBASE_CONFIG.appId) || globalThis.__TANOW_SDK);
if (!configured) {
  globalThis.TanowSync = { configured: false };
} else {
  start().catch(e => { console.warn("Tanow sync could not start", e); globalThis.TanowSync = { configured: false }; });
}

function friendly(e) {
  const c = (e && e.code) || "";
  const m = {
    "auth/invalid-email": "That email address does not look right",
    "auth/missing-password": "Type your password",
    "auth/weak-password": "Use at least 6 characters for the password",
    "auth/email-already-in-use": "That email already has an account, try Sign in",
    "auth/invalid-credential": "Email or password is not correct",
    "auth/wrong-password": "Email or password is not correct",
    "auth/user-not-found": "Email or password is not correct",
    "auth/too-many-requests": "Too many tries, wait a little and try again",
    "auth/network-request-failed": "No internet connection",
    "auth/popup-closed-by-user": "Sign-in was cancelled",
    "auth/cancelled-popup-request": "Sign-in was cancelled",
    "auth/popup-blocked": "Your browser blocked the sign-in window",
    "auth/unauthorized-domain": "This website is not allowed to sign in yet. Add it in Firebase, Authentication, Settings, Authorized domains",
    "permission-denied": "The cloud refused this request. Check the Firestore rules",
    "unavailable": "No internet connection"
  };
  const err = new Error(m[c] || (e && e.message) || "Something went wrong");
  err.friendly = m[c] || ("Something went wrong: " + String(c || (e && (e.message || e.errorMessage)) || "unknown").slice(0, 140));
  err.code = c;
  return err;
}

async function start() {
  const [{ initializeApp }, A, F] = await Promise.all([
    import(SDK + "firebase-app.js"),
    import(SDK + "firebase-auth.js"),
    import(SDK + "firebase-firestore.js")
  ]);
  const app = initializeApp(FIREBASE_CONFIG);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app);
  const bridge = () => globalThis.TanowBridge;

  /* ---- local sync bookkeeping ---- */
  let meta;
  const loadMeta = () => {
    try { meta = JSON.parse(localStorage.getItem(META_KEY) || "null"); } catch (e) { meta = null; }
    if (!meta) meta = {};
    meta.items = meta.items || {}; meta.tomb = meta.tomb || {}; meta.sett = meta.sett || { h: 0, u: 0 };
    meta.dev = meta.dev || Math.random().toString(36).slice(2, 10);
    meta.paused = !!meta.paused; meta.last = meta.last || 0; meta.uid = meta.uid || ""; meta.nc = meta.nc || {};
  };
  const saveMeta = () => { try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) {} };
  loadMeta();

  let status = "idle", listeners = [], busy = false, dirty = false, timer = 0, unsub = [];
  const setStatus = s => { status = s; listeners.forEach(f => { try { f(s); } catch (e) {} }); };

  const settingsOf = S => { const o = {}; Object.keys(S).forEach(k => { if (LOCAL_ONLY.indexOf(k) < 0) o[k] = S[k]; }); return o; };

  /* ---- Firestore chunked documents: users/{uid}/kv/{name}, {name}~1 ... ---- */
  const col = uid => F.collection(db, "users", uid, "kv");
  async function readDoc(uid, name) {
    const first = await F.getDoc(F.doc(col(uid), name));
    if (!first.exists()) return null;
    const d = first.data();
    meta.nc[name] = d.n || 1;
    let txt = d.v || "";
    for (let i = 1; i < (d.n || 1); i++) {
      const c = await F.getDoc(F.doc(col(uid), name + "~" + i));
      txt += c.exists() ? (c.data().v || "") : "";
    }
    try { return { data: JSON.parse(txt), t: d.t || 0, d: d.d || "" }; } catch (e) { return null; }
  }
  async function writeDoc(uid, name, data) {
    const txt = JSON.stringify(data), n = Math.max(1, Math.ceil(txt.length / CHUNK)), t = Date.now();
    for (let i = 0; i < n; i++) {
      await F.setDoc(F.doc(col(uid), i ? name + "~" + i : name), { v: txt.slice(i * CHUNK, (i + 1) * CHUNK), n: i ? 0 : n, t, d: meta.dev });
    }
    // remove leftover chunks from an older, longer copy
    const prev = meta.nc[name] || 1;
    for (let i = n; i < prev; i++) { try { await F.deleteDoc(F.doc(col(uid), name + "~" + i)); } catch (e) {} }
    meta.nc[name] = n;
  }

  /* ---- one full sync round ---- */
  function localPayload(section, S, now) {
    track(meta, section, S[section] || [], now);
    const items = (S[section] || []).filter(it => it && it.id).map(it => Object.assign({}, it, { __u: meta.items[section][it.id].u }));
    return { items, tomb: Object.assign({}, meta.tomb[section] || {}) };
  }
  const strip = it => { const c = Object.assign({}, it); delete c.__u; return c; };

  async function syncNow() {
    const user = auth.currentUser, B = bridge();
    if (!user || !B || meta.paused) return;
    if (busy) { dirty = true; return; }
    busy = true; dirty = false; setStatus("syncing");
    try {
      const uid = user.uid, now = Date.now(), S = B.get();
      /* a different account on this phone: start clean so two people never mix */
      if (meta.uid && meta.uid !== uid) {
        B.apply(s => { s.tasks = []; s.notes = []; s.tx = []; });
        meta.items = {}; meta.tomb = {}; meta.sett = { h: 0, u: 0 };
      }
      meta.uid = uid; saveMeta();
      const S2 = B.get();
      const pushes = [], applies = {};
      for (const sec of SECTIONS) {
        const loc = localPayload(sec, S2, now);
        const rem = await readDoc(uid, sec);
        const rp = rem ? rem.data : { items: [], tomb: {} };
        const merged = mergeSection(loc, rp);
        applies[sec] = merged;
        const mp = { items: merged.items, tomb: merged.tomb };
        if (!samePayload(mp, rp)) pushes.push([sec, mp]);
      }
      /* settings: one object, newest wins */
      const sNow = settingsOf(S2), sh = hashOf(sNow);
      const rs = await readDoc(uid, "settings");
      const neverSynced = !meta.sett.u;               // a fresh phone takes the account's settings
      let takeRemoteSettings = null, pushSettings = null;
      if (neverSynced && rs) takeRemoteSettings = rs.data;
      else {
        if (meta.sett.h !== sh) meta.sett = { h: sh, u: now };
        if (!rs) pushSettings = { v: sNow, u: meta.sett.u };
        else if ((rs.data.u || 0) > meta.sett.u) takeRemoteSettings = rs.data;
        else if ((rs.data.u || 0) < meta.sett.u) pushSettings = { v: sNow, u: meta.sett.u };
      }

      /* apply what came from the cloud */
      const changed = !!takeRemoteSettings || SECTIONS.some(sec => JSON.stringify(S2[sec] || []) !== JSON.stringify(applies[sec].items.map(strip)));
      if (changed) B.apply(s => {
        SECTIONS.forEach(sec => { s[sec] = applies[sec].items.map(strip); });
        if (takeRemoteSettings) {
          const keep = {}; LOCAL_ONLY.forEach(k => { if (k in s) keep[k] = s[k]; });
          const next = Object.assign({}, takeRemoteSettings.v, keep);
          Object.keys(s).forEach(k => { if (LOCAL_ONLY.indexOf(k) < 0) delete s[k]; });
          Object.assign(s, next);
        }
      });
      SECTIONS.forEach(sec => {
        meta.items[sec] = {}; applies[sec].items.forEach(it => { meta.items[sec][it.id] = { h: hashOf(strip(it)), u: it.__u || now }; });
        meta.tomb[sec] = applies[sec].tomb;
      });
      if (takeRemoteSettings) { meta.sett = { h: hashOf(settingsOf(B.get())), u: takeRemoteSettings.u || now }; }

      for (const [sec, p] of pushes) await writeDoc(uid, sec, p);
      if (pushSettings) await writeDoc(uid, "settings", pushSettings);
      meta.last = Date.now(); saveMeta(); setStatus("idle");
    } catch (e) {
      setStatus((e && (e.code === "unavailable" || /network|offline/i.test(e.message || ""))) || !navigator.onLine ? "offline" : "error");
      console.warn("Tanow sync", e);
      throw friendly(e);
    } finally {
      busy = false;
      if (dirty) { dirty = false; schedule(1500); }
    }
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(() => { syncNow().catch(() => {}); }, ms); }

  /* take the cloud copy as the truth (used by Restore) */
  async function restore() {
    const user = auth.currentUser, B = bridge();
    if (!user || !B) throw friendly({ code: "auth/user-not-found" });
    setStatus("syncing");
    try {
      const uid = user.uid, got = {};
      for (const sec of SECTIONS) { const r = await readDoc(uid, sec); got[sec] = r ? r.data : { items: [], tomb: {} }; }
      const rs = await readDoc(uid, "settings");
      B.apply(s => {
        SECTIONS.forEach(sec => { s[sec] = (got[sec].items || []).map(strip); });
        if (rs) { const keep = {}; LOCAL_ONLY.forEach(k => { if (k in s) keep[k] = s[k]; }); Object.keys(s).forEach(k => { if (LOCAL_ONLY.indexOf(k) < 0) delete s[k]; }); Object.assign(s, rs.data.v, keep); }
      });
      meta.items = {}; meta.tomb = {};
      SECTIONS.forEach(sec => { meta.items[sec] = {}; (got[sec].items || []).forEach(it => { meta.items[sec][it.id] = { h: hashOf(strip(it)), u: it.__u || Date.now() }; }); meta.tomb[sec] = got[sec].tomb || {}; });
      meta.sett = { h: hashOf(settingsOf(B.get())), u: rs ? rs.data.u || 0 : 0 };
      meta.uid = uid; meta.last = Date.now(); saveMeta(); setStatus("idle");
    } catch (e) { setStatus("error"); throw friendly(e); }
  }

  async function deleteCloud() {
    const user = auth.currentUser;
    if (!user) throw friendly({ code: "auth/user-not-found" });
    try {
      const snap = await F.getDocs(col(user.uid));
      for (const d of snap.docs) await F.deleteDoc(d.ref);
      meta.items = {}; meta.tomb = {}; meta.sett = { h: 0, u: 0 }; saveMeta();
    } catch (e) { throw friendly(e); }
  }

  /* ---- live updates from the other devices ---- */
  function listen(uid) {
    stopListen();
    unsub.push(F.onSnapshot(col(uid), snap => {
      const other = snap.docChanges().some(c => c.doc.data().d && c.doc.data().d !== meta.dev && !snap.metadata.hasPendingWrites);
      if (other) schedule(800);
    }, () => {}));
  }
  function stopListen() { unsub.forEach(f => { try { f(); } catch (e) {} }); unsub = []; }

  /* ---- account ---- */
  const prov = new A.GoogleAuthProvider();
  /* name, email and picture from the account fill in only where the person has left them empty */
  async function importPhoto(u) {
    const B = bridge();
    if (!B || !u || !u.photoURL || B.get().photo || meta.photoTried === u.uid) return;
    meta.photoTried = u.uid; saveMeta();
    const url = u.photoURL.replace(/=s\d+(-c)?$/, "=s256-c");
    try {
      const r = await fetch(url, { mode: "cors" });
      if (!r.ok) throw new Error("photo");
      const bmp = await createImageBitmap(await r.blob());
      const c = document.createElement("canvas"); c.width = c.height = 256;
      const m = Math.min(bmp.width, bmp.height);
      c.getContext("2d").drawImage(bmp, (bmp.width - m) / 2, (bmp.height - m) / 2, m, m, 0, 0, 256, 256);
      const data = c.toDataURL("image/jpeg", 0.82);
      B.apply(s => { if (!s.photo) s.photo = data; });
    } catch (e) {
      B.apply(s => { if (!s.photo) s.photo = u.photoURL; });   // could not copy it, show it straight from Google
    }
  }
  const afterSignIn = u => {
    const B = bridge(); if (!B || !u) return;
    B.apply(s => { if (!s.name && u.displayName) s.name = u.displayName; if (!s.email && u.email) s.email = u.email; });
    importPhoto(u).catch(() => {});
  };
  const wrap = p => p.then(r => { try { const m = r.user.metadata; authApi.isNew = !!(m && m.creationTime && m.creationTime === m.lastSignInTime); } catch (e) { authApi.isNew = false; } afterSignIn(r.user); return r; }).catch(e => { throw friendly(e); });
  const authApi = {
    isNew: false,
    user: () => auth.currentUser ? { uid: auth.currentUser.uid, email: auth.currentUser.email, displayName: auth.currentUser.displayName } : null,
    signInGoogle: () => {
      const cap = globalThis.Capacitor;
      if (cap && cap.isNativePlatform && cap.isNativePlatform()) {
        /* Android app: Google's own sign-in sheet, then the same Firebase account as in the browser */
        const P = cap.Plugins && cap.Plugins.FirebaseAuthentication;
        if (!P || !P.signInWithGoogle) {
          const e = new Error("native"); e.friendly = "Google sign-in needs the google-services.json file in the Android build. Use email and password for now"; return Promise.reject(e);
        }
        /* newest Google sign-in first; if the phone cannot do it, fall back to the classic one */
        const tryGoogle = () => P.signInWithGoogle().catch(e => {
          const m = String((e && (e.message || e.errorMessage)) || e || "").toLowerCase();
          if (m.indexOf("cancel") >= 0) throw e;
          return P.signInWithGoogle({ useCredentialManager: false });
        });
        return wrap(tryGoogle().then(r => {
          const tok = r && r.credential && r.credential.idToken;
          if (!tok) throw new Error("no token");
          return A.signInWithCredential(auth, A.GoogleAuthProvider.credential(tok));
        }));
      }
      return wrap(A.signInWithPopup(auth, prov));
    },
    signInEmail: (e, p) => wrap(A.signInWithEmailAndPassword(auth, e, p)),
    signUpEmail: (e, p) => wrap(A.createUserWithEmailAndPassword(auth, e, p)),
    reset: e => A.sendPasswordResetEmail(auth, e).catch(x => { throw friendly(x); }),
    signOut: () => A.signOut(auth).then(() => { stopListen(); setStatus("idle"); try { const P = globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.FirebaseAuthentication; if (P && P.signOut) P.signOut(); } catch (e) {} }),
    onChange: cb => A.onAuthStateChanged(auth, () => cb(authApi.user()))
  };
  globalThis.TanowAuth = authApi;
  globalThis.TanowSync = {
    configured: true,
    queue: () => { if (auth.currentUser && !meta.paused) schedule(2000); },
    syncNow: () => syncNow(),
    restore, deleteCloud,
    status: () => status,
    onStatus: cb => { listeners.push(cb); },
    paused: () => meta.paused,
    setPaused: p => { meta.paused = !!p; saveMeta(); if (!p) schedule(300); },
    lastSync: () => meta.last
  };

  A.onAuthStateChanged(auth, u => {
    if (u) { afterSignIn(u); listen(u.uid); schedule(400); } else stopListen();
  });
  addEventListener("online", () => { if (auth.currentUser) schedule(500); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && auth.currentUser) schedule(600); });
}
