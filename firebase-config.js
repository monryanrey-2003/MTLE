/**
 * MTLE Licensure Examination Review Portal — Firebase Integration (Browser Modular SDK)
 * Connected to Firebase Project: mtle-simulator-2026
 *
 * Note: Uses official Google CDN module URLs instead of bare "firebase/..." imports
 * so this file works directly in plain HTML/JS deployments on GitHub + Vercel
 * without requiring Node.js or a bundler.
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAnalytics, isSupported as isAnalyticsSupported } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-analytics.js';
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore,
  doc,
  setDoc,
  getDoc,
  addDoc,
  getDocs,
  collection,
  query,
  where,
  orderBy,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

// ---------------------------------------------------------------------------
// 1. Firebase Console Configuration (mtle-simulator-2026)
// ---------------------------------------------------------------------------
const firebaseConfig = {
  apiKey: "AIzaSyCs_zo4eJdBpwhxKmcP-CquFBl331EyzEs",
  authDomain: "mtle-simulator-2026.firebaseapp.com",
  projectId: "mtle-simulator-2026",
  storageBucket: "mtle-simulator-2026.firebasestorage.app",
  messagingSenderId: "799611016783",
  appId: "1:799611016783:web:790e0cb470993d36a87c3a",
  measurementId: "G-26B70J566W"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

// Safely initialize Analytics (won't break login/exams if blocked by browser privacy settings)
export let analytics = null;
isAnalyticsSupported()
  .then((supported) => {
    if (supported) analytics = getAnalytics(app);
  })
  .catch(() => {});

// ---------------------------------------------------------------------------
// 2. Authentication (Sign Up, Log In, Log Out & Session Listener)
// ---------------------------------------------------------------------------

/**
 * Registers a new MTLE examinee account and creates their Firestore profile.
 */
export async function registerExaminee({
  fullName,
  email,
  password,
  school = '',
  targetExamDate = ''
}) {
  const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
  const { user } = credential;

  await updateProfile(user, { displayName: fullName.trim() });

  const profileData = {
    uid: user.uid,
    fullName: fullName.trim(),
    email: user.email,
    school: school.trim(),
    targetExamDate: targetExamDate.trim(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  await setDoc(doc(db, 'users', user.uid), profileData);
  return { user, profile: profileData };
}

/**
 * Signs in an existing examinee using Email and Password.
 */
export async function loginExaminee(email, password) {
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  return credential.user;
}

/**
 * Signs out the current examinee.
 */
export async function logoutExaminee() {
  await signOut(auth);
}

/**
 * Subscribes to authentication state changes and returns the examinee profile.
 */
export function onAuthChange(callback) {
  return onAuthStateChanged(auth, async (user) => {
    if (!user) {
      callback(null, null);
      return;
    }
    const profileSnap = await getDoc(doc(db, 'users', user.uid));
    const profile = profileSnap.exists()
      ? profileSnap.data()
      : { uid: user.uid, fullName: user.displayName || '', email: user.email };
    callback(user, profile);
  });
}

// ---------------------------------------------------------------------------
// 3. Exam Attempts & Multi-Take Score Recording (Cloud Firestore)
// ---------------------------------------------------------------------------

/**
 * Records a submitted subject exam attempt (supports early submission at any item).
 * Stored at: /users/{uid}/attempts/{attemptId}
 */
export async function saveExamAttempt(uid, attempt) {
  if (!uid) throw new Error('Authenticated examinee UID is required.');

  const totalItems = Number(attempt.totalItems) || 0;
  const correctCount = Number(attempt.correctCount) || 0;
  const answeredCount = Number(attempt.answeredCount) || 0;
  const percentage = totalItems > 0 ? Number(((correctCount / totalItems) * 100).toFixed(2)) : 0;

  const payload = {
    subjectId: String(attempt.subjectId),
    subjectName: String(attempt.subjectName),
    boardCluster: String(attempt.boardCluster),
    totalItems,
    answeredCount,
    correctCount,
    percentage,
    passed: percentage >= 75,
    earlySubmission: answeredCount < totalItems,
    durationSeconds: Number(attempt.durationSeconds) || 0,
    answers: attempt.answers || {},
    submittedAt: serverTimestamp()
  };

  const attemptsRef = collection(db, 'users', uid, 'attempts');
  const docRef = await addDoc(attemptsRef, payload);
  return { id: docRef.id, ...payload };
}

/**
 * Fetches recorded exam attempts for an examinee (newest first).
 * Optionally filters by a specific `subjectId`.
 */
export async function getExamineeAttempts(uid, subjectId = null) {
  if (!uid) return [];

  const attemptsRef = collection(db, 'users', uid, 'attempts');
  const q = subjectId
    ? query(attemptsRef, where('subjectId', '==', subjectId), orderBy('submittedAt', 'desc'))
    : query(attemptsRef, orderBy('submittedAt', 'desc'));

  const snapshot = await getDocs(q);
  return snapshot.docs.map((d) => ({
    id: d.id,
    ...d.data(),
    submittedAt: d.data().submittedAt?.toDate?.() || null
  }));
}

// ---------------------------------------------------------------------------
// 4. RA 5527 MTLE General Weighted Average (GWA) & Passing Rating Calculator
// ---------------------------------------------------------------------------
export const MTLE_BOARD_CLUSTERS = [
  { id: 'clinical_chemistry', name: 'Clinical Chemistry', weight: 0.20, isMajor: true },
  { id: 'microbiology_parasitology', name: 'Microbiology & Parasitology', weight: 0.20, isMajor: true },
  { id: 'hematology', name: 'Hematology', weight: 0.20, isMajor: true },
  { id: 'blood_banking_serology', name: 'Blood Banking & Serology', weight: 0.20, isMajor: true },
  { id: 'clinical_microscopy', name: 'Clinical Microscopy', weight: 0.10, isMajor: false },
  { id: 'htmle', name: 'Histopathologic Techniques, MT Laws & Ethics', weight: 0.10, isMajor: false }
];

/**
 * Computes the official PRC MTLE summary rating using each cluster's latest attempt.
 * Rules (RA 5527, Sec. 17, 19 & 21):
 * - GWA >= 75.00%
 * - No major subject rating below 50.00%
 * - Total relative weight of failed subjects (< 75%) must be < 60%
 * - GWA >= 70.00% (if not passed) qualifies for Medical Laboratory Technician (MLT)
 */
export function computeMtleSummary(attempts) {
  const latestByCluster = {};
  for (const attempt of attempts) {
    if (!latestByCluster[attempt.boardCluster]) {
      latestByCluster[attempt.boardCluster] = attempt;
    }
  }

  let weightedSum = 0;
  let failedWeight = 0;
  let hasMajorBelow50 = false;
  let completedClusters = 0;

  const breakdown = MTLE_BOARD_CLUSTERS.map((cluster) => {
    const record = latestByCluster[cluster.id] || null;
    const rating = record ? record.percentage : null;

    if (rating !== null) {
      completedClusters += 1;
      weightedSum += rating * cluster.weight;
      if (rating < 75) failedWeight += cluster.weight;
      if (cluster.isMajor && rating < 50) hasMajorBelow50 = true;
    }

    return {
      ...cluster,
      rating,
      weightedContribution: rating !== null ? Number((rating * cluster.weight).toFixed(2)) : null,
      status: rating === null ? 'Pending' : rating >= 75 ? 'Passed' : 'Failed'
    };
  });

  const gwa = Number(weightedSum.toFixed(2));
  const passed =
    completedClusters === MTLE_BOARD_CLUSTERS.length &&
    gwa >= 75 &&
    !hasMajorBelow50 &&
    failedWeight < 0.60;

  const mltEligible = !passed && completedClusters === MTLE_BOARD_CLUSTERS.length && gwa >= 70;

  return {
    gwa,
    completedClusters,
    totalClusters: MTLE_BOARD_CLUSTERS.length,
    failedWeightPercent: Math.round(failedWeight * 100),
    hasMajorBelow50,
    verdict:
      completedClusters < MTLE_BOARD_CLUSTERS.length
        ? 'Incomplete'
        : passed
          ? 'PASSED (RMT)'
          : mltEligible
            ? 'ELIGIBLE FOR MLT (RA 5527 Sec. 21)'
            : 'FAILED',
    breakdown
  };
}