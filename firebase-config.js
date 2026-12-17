import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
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

// REPLACE THESE 6 PLACEHOLDERS WITH YOUR FIREBASE CONSOLE VALUES:
const firebaseConfig = {
  apiKey: 'YOUR_FIREBASE_API_KEY',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT_ID.firebasestorage.app',
  messagingSenderId: 'YOUR_MESSAGING_SENDER_ID',
  appId: 'YOUR_FIREBASE_APP_ID'
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);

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

export async function loginExaminee(email, password) {
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  return credential.user;
}

export async function logoutExaminee() {
  await signOut(auth);
}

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

export const MTLE_BOARD_CLUSTERS = [
  { id: 'clinical_chemistry', name: 'Clinical Chemistry', weight: 0.20, isMajor: true },
  { id: 'microbiology_parasitology', name: 'Microbiology & Parasitology', weight: 0.20, isMajor: true },
  { id: 'hematology', name: 'Hematology', weight: 0.20, isMajor: true },
  { id: 'blood_banking_serology', name: 'Blood Banking & Serology', weight: 0.20, isMajor: true },
  { id: 'clinical_microscopy', name: 'Clinical Microscopy', weight: 0.10, isMajor: false },
  { id: 'htmle', name: 'Histopathologic Techniques, MT Laws & Ethics', weight: 0.10, isMajor: false }
];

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