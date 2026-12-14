/**
 * firebase-config.js — the Firebase web config, committed on purpose.
 *
 * Unlike the recognition token in cloud-config.js, this genuinely is not a
 * secret. Firebase's web config is a set of identifiers: apiKey here is a
 * project identifier used to route requests, not a credential, and Google
 * documents it as safe to publish. What decides who may read and write is
 * firestore.rules, nothing else.
 *
 * So read firestore.rules, not this file, to know what is protected -- and in
 * this project the answer is deliberately "nothing". See the rules file.
 *
 * Leave the placeholder in place and the app runs exactly as before, entirely on
 * IndexedDB, with no network calls and no accounts. Filling it in switches the
 * record store over to Firestore; photos stay on the device either way.
 */

export const FIREBASE_CONFIG = {
  apiKey: '__FIREBASE_API_KEY__',
  authDomain: '__FIREBASE_AUTH_DOMAIN__',
  projectId: '__FIREBASE_PROJECT_ID__',
  storageBucket: '__FIREBASE_STORAGE_BUCKET__',
  messagingSenderId: '__FIREBASE_SENDER_ID__',
  appId: '__FIREBASE_APP_ID__',
};

/** Pinned rather than floating: a major bump has broken the modular API before. */
export const FIREBASE_SDK = '13.5.0';

/**
 * Whether a real project has been configured.
 *
 * Checked by prefix for the same reason as cloud-config.js: writing the
 * placeholder out a second time to compare against would mean the comparison
 * value gets substituted too.
 */
export const firebaseConfigured = () => !/^__FIREBASE_/.test(FIREBASE_CONFIG.projectId || '__FIREBASE_');
