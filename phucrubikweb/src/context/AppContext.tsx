import React, { createContext, useContext, useEffect, useState, useCallback, useMemo } from 'react';
import {
  User,
  onAuthStateChanged,
  signOut,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  updateProfile,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
  limit,
  writeBatch,
  orderBy,
} from 'firebase/firestore';
import {
  auth,
  db,
  BOOTSTRAP_ADMIN_EMAIL,
  handleFirestoreError,
  OperationType,
  testConnection,
} from '../lib/firebase';
import {
  DEFAULT_ALGORITHMS,
  DEFAULT_BANK_SETTINGS,
  DEFAULT_LEARNING_COURSES,
  DEFAULT_LEARNING_LESSONS,
  DEFAULT_MEMBERSHIP_PLANS,
  AlgorithmData,
  BankSettingsData,
  LearningCourseData,
  LearningLessonData,
  MembershipPlanData,
} from '../data/curriculum3x3';
import { getAuthoritativeNowMs, syncServerTime } from '../lib/vietnamTime';

export interface UserAccountDoc {
  uid: string;
  username: string;
  displayName: string;
  email: string;
  avatarUrl?: string;
  status: 'ACTIVE' | 'LOCKED';
  role: 'USER' | 'ADMIN';
}

export interface UserProfileDoc {
  uid: string;
  username: string;
  displayName: string;
  avatarUrl?: string;
  currentPlanId?: string;
  currentPlanName?: string;
  membershipEndMs?: number;
  totalSolves: number;
  bestSingleMs?: number;
  bestAo5Ms?: number;
  bestAo12Ms?: number;
  improvementMs?: number;
  bestSingleDateMs?: number;
  bestAo5DateMs?: number;
  bestAo12DateMs?: number;
  completedLessonsCount?: number;
  joinedAtMs: number;
}

export interface ActiveMembershipDoc {
  id: string;
  userId: string;
  planId: string;
  planCode?: string;
  planName: string;
  tierLevel: number;
  priceVnd: number;
  startDateMs: number;
  endDateMs: number;
  status: 'ACTIVE' | 'EXPIRED' | 'CANCELLED';
  grantedByAdmin: boolean;
  grantedByName?: string;
  grantReason?: string;
  createdAt?: unknown;
}

export interface WalletBalanceDoc {
  userId: string;
  balance: number;
  totalDeposited: number;
  totalSpent: number;
}

export interface NotificationDoc {
  id: string;
  userId: string;
  audience: 'ALL' | 'USER' | 'EXPIRING' | 'EXPIRED' | 'PLAN';
  targetPlanId?: string;
  title: string;
  message: string;
  type: 'INFO' | 'SUCCESS' | 'WARNING' | 'ALERT';
  isRead: boolean;
  createdAt?: { toMillis?: () => number };
}

interface AppContextValue {
  authReady: boolean;
  firebaseUser: User | null;
  userAccount: UserAccountDoc | null;
  userProfile: UserProfileDoc | null;
  activeMembership: ActiveMembershipDoc | null;
  effectiveTierLevel: number;
  isMembershipExpired: boolean;
  wallet: WalletBalanceDoc | null;
  isFirebaseAdmin: boolean;
  giamdocToken: string | null;
  giamdocMustChangePw: boolean;
  setGiamdocSession: (token: string | null, mustChangePw?: boolean) => void;
  plans: MembershipPlanData[];
  bankSettings: BankSettingsData;
  courses: LearningCourseData[];
  lessons: LearningLessonData[];
  algorithms: AlgorithmData[];
  notifications: NotificationDoc[];
  completedLessonIds: string[];
  serverTimeNowMs: number;
  refreshCatalog: () => Promise<void>;
  seedDefaultFirestoreData: () => Promise<void>;
  loginWithEmail: (email: string, pw: string, remember: boolean) => Promise<void>;
  registerWithEmail: (params: {
    displayName: string;
    username: string;
    email: string;
    password: string;
  }) => Promise<void>;
  resendVerificationEmail: () => Promise<void>;
  refreshAuthUser: () => Promise<void>;
  sendResetPassword: (email: string) => Promise<void>;
  logout: () => Promise<void>;
  markLessonCompleted: (lessonId: string, completed: boolean) => Promise<void>;
  markNotificationRead: (notifId: string) => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [userAccount, setUserAccount] = useState<UserAccountDoc | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfileDoc | null>(null);
  const [activeMembership, setActiveMembership] = useState<ActiveMembershipDoc | null>(null);
  const [wallet, setWallet] = useState<WalletBalanceDoc | null>(null);
  const [isAdminDoc, setIsAdminDoc] = useState(false);

  // GIAMDOC server-verified session kept in memory only (never localStorage)
  const [giamdocToken, setGiamdocToken] = useState<string | null>(null);
  const [giamdocMustChangePw, setGiamdocMustChangePw] = useState(false);

  const [plans, setPlans] = useState<MembershipPlanData[]>(DEFAULT_MEMBERSHIP_PLANS);
  const [bankSettings, setBankSettings] = useState<BankSettingsData>(DEFAULT_BANK_SETTINGS);
  const [courses, setCourses] = useState<LearningCourseData[]>(DEFAULT_LEARNING_COURSES);
  const [lessons, setLessons] = useState<LearningLessonData[]>(DEFAULT_LEARNING_LESSONS);
  const [algorithms, setAlgorithms] = useState<AlgorithmData[]>(DEFAULT_ALGORITHMS);
  const [notifications, setNotifications] = useState<NotificationDoc[]>([]);
  const [completedLessonIds, setCompletedLessonIds] = useState<string[]>([]);
  const [serverTimeNowMs, setServerTimeNowMs] = useState<number>(() => Date.now());

  const setGiamdocSession = useCallback((token: string | null, mustChangePw = false) => {
    setGiamdocToken(token);
    setGiamdocMustChangePw(mustChangePw);
  }, []);

  // Boot: test Firestore connection + sync authoritative Vietnam server time
  useEffect(() => {
    void testConnection();
    void syncServerTime().then((ms) => setServerTimeNowMs(ms));
    const timer = setInterval(() => {
      setServerTimeNowMs(getAuthoritativeNowMs());
    }, 30000);
    return () => clearInterval(timer);
  }, []);

  const refreshCatalog = useCallback(async () => {
    try {
      const [plansSnap, bankSnap, coursesSnap, lessonsSnap, algSnap] = await Promise.all([
        getDocs(query(collection(db, 'membershipPlans'), where('tierLevel', '>=', 0), orderBy('tierLevel', 'asc'), limit(30))),
        getDoc(doc(db, 'bankSettings', 'default')),
        getDocs(query(collection(db, 'learningCourses'), where('orderIndex', '>=', 0), orderBy('orderIndex', 'asc'), limit(20))),
        getDocs(query(collection(db, 'learningLessons'), where('isPublished', '==', true), limit(100))),
        getDocs(query(collection(db, 'algorithms'), where('orderIndex', '>=', 0), orderBy('orderIndex', 'asc'), limit(200))),
      ]);

      if (!plansSnap.empty) {
        setPlans(plansSnap.docs.map((d) => d.data() as MembershipPlanData));
      }
      if (bankSnap.exists()) {
        setBankSettings(bankSnap.data() as BankSettingsData);
      }
      if (!coursesSnap.empty) {
        setCourses(coursesSnap.docs.map((d) => d.data() as LearningCourseData));
      }
      if (!lessonsSnap.empty) {
        const list = lessonsSnap.docs.map((d) => d.data() as LearningLessonData);
        list.sort((a, b) => a.orderIndex - b.orderIndex);
        setLessons(list);
      }
      if (!algSnap.empty) {
        setAlgorithms(algSnap.docs.map((d) => d.data() as AlgorithmData));
      }
    } catch (err) {
      // Catalog reads can fail silently if unconfigured or rules not yet initialized; keep defaults
      console.warn('Catalog sync fallback to defaults:', err);
    }
  }, []);

  useEffect(() => {
    void refreshCatalog();
    // Live listener on bankSettings/default and membershipPlans so Admin updates reflect immediately
    const unsubBank = onSnapshot(
      doc(db, 'bankSettings', 'default'),
      (snap) => {
        if (snap.exists()) setBankSettings(snap.data() as BankSettingsData);
      },
      () => {
        // Ignore if not seeded yet
      }
    );
    const unsubPlans = onSnapshot(
      query(collection(db, 'membershipPlans'), where('tierLevel', '>=', 0), orderBy('tierLevel', 'asc'), limit(30)),
      (snap) => {
        if (!snap.empty) {
          setPlans(snap.docs.map((d) => d.data() as MembershipPlanData));
        }
      },
      () => {}
    );
    return () => {
      unsubBank();
      unsubPlans();
    };
  }, [refreshCatalog]);

  const isFirebaseAdmin = useMemo(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return false;
    return isAdminDoc || firebaseUser.email === BOOTSTRAP_ADMIN_EMAIL;
  }, [firebaseUser, isAdminDoc]);

  // Seed default plans, bank settings, courses, lessons, and algorithms once when an Admin signs in
  const seedDefaultFirestoreData = useCallback(async () => {
    if (!isFirebaseAdmin) return;
    try {
      const sysRef = doc(db, 'systemSettings', 'global');
      const sysSnap = await getDoc(sysRef);
      if (sysSnap.exists() && sysSnap.data()?.seededDefaultPlans && sysSnap.data()?.seededDefaultContent) {
        return;
      }

      const batch1 = writeBatch(db);
      for (const plan of DEFAULT_MEMBERSHIP_PLANS) {
        batch1.set(doc(db, 'membershipPlans', plan.id), { ...plan, updatedAt: serverTimestamp() }, { merge: true });
      }
      batch1.set(doc(db, 'bankSettings', 'default'), { ...DEFAULT_BANK_SETTINGS, updatedAt: serverTimestamp() }, { merge: true });
      for (const course of DEFAULT_LEARNING_COURSES) {
        batch1.set(doc(db, 'learningCourses', course.id), { ...course, updatedAt: serverTimestamp() }, { merge: true });
      }
      for (const lesson of DEFAULT_LEARNING_LESSONS) {
        batch1.set(doc(db, 'learningLessons', lesson.id), { ...lesson, updatedAt: serverTimestamp() }, { merge: true });
      }
      for (const alg of DEFAULT_ALGORITHMS) {
        batch1.set(doc(db, 'algorithms', alg.id), { ...alg, updatedAt: serverTimestamp() }, { merge: true });
      }
      batch1.set(
        sysRef,
        {
          id: 'global',
          siteName: 'PHUCRUBIKWEB',
          timezone: 'Asia/Ho_Chi_Minh',
          currency: 'VND',
          seededDefaultPlans: true,
          seededDefaultContent: true,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      await batch1.commit();
      await refreshCatalog();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'systemSettings/global');
    }
  }, [isFirebaseAdmin, refreshCatalog]);

  // Ensure signed-in user has users/{uid}, userProfiles/{uid}, walletBalances/{uid}, and usernames/{usernameLower} initialized
  const ensureUserDocuments = useCallback(async (user: User, preferredUsername?: string) => {
    const uid = user.uid;
    try {
      const [accSnap, profSnap, walSnap, adminSnap] = await Promise.all([
        getDoc(doc(db, 'users', uid)),
        getDoc(doc(db, 'userProfiles', uid)),
        getDoc(doc(db, 'walletBalances', uid)),
        getDoc(doc(db, 'admins', uid)).catch(() => null),
      ]);

      setIsAdminDoc(Boolean(adminSnap?.exists() && user.emailVerified));

      const nowMs = getAuthoritativeNowMs();
      const rawCandidate =
        (preferredUsername ||
          localStorage.getItem(`pending_username_${uid}`) ||
          (profSnap.exists() ? (profSnap.data().username as string) : '') ||
          (user.email ? user.email.split('@')[0] : 'cuber')
        )
          .replace(/[^a-zA-Z0-9_]/g, '_')
          .slice(0, 24) || `cuber_${uid.slice(0, 6)}`;

      let finalUsername = rawCandidate.length >= 3 ? rawCandidate : `${rawCandidate}_3x3`;
      let usernameLower = finalUsername.toLowerCase();

      const claimSnap = await getDoc(doc(db, 'usernames', usernameLower)).catch(() => null);
      if (claimSnap && claimSnap.exists() && claimSnap.data()?.uid !== uid && !profSnap.exists()) {
        finalUsername = `${finalUsername.slice(0, 22)}_${uid.slice(0, 6)}`;
        usernameLower = finalUsername.toLowerCase();
      }

      const displayName = (user.displayName || finalUsername).trim().slice(0, 64) || finalUsername;
      const safeEmail =
        user.email && user.email.length >= 3 && user.email.length <= 160
          ? user.email
          : `${uid}@phucrubikweb.local`;
      const safeAvatar = user.photoURL && user.photoURL.length <= 500 ? user.photoURL : '';
      const isBootstrapAdmin = user.email === BOOTSTRAP_ADMIN_EMAIL && user.emailVerified;

      const batch = writeBatch(db);
      let needsWrite = false;

      if (!accSnap.exists()) {
        needsWrite = true;
        batch.set(doc(db, 'users', uid), {
          uid,
          username: finalUsername,
          displayName,
          email: safeEmail,
          avatarUrl: safeAvatar,
          status: 'ACTIVE',
          role: isBootstrapAdmin ? 'ADMIN' : 'USER',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (!profSnap.exists()) {
        needsWrite = true;
        batch.set(doc(db, 'userProfiles', uid), {
          uid,
          username: finalUsername,
          displayName,
          avatarUrl: safeAvatar,
          totalSolves: 0,
          completedLessonsCount: 0,
          joinedAtMs: nowMs,
          updatedAt: serverTimestamp(),
        });
      }

      if (!walSnap.exists()) {
        needsWrite = true;
        batch.set(doc(db, 'walletBalances', uid), {
          userId: uid,
          balance: 0,
          totalDeposited: 0,
          totalSpent: 0,
          updatedAt: serverTimestamp(),
        });
      }

      const postCheckClaim = await getDoc(doc(db, 'usernames', usernameLower)).catch(() => null);
      if (!postCheckClaim || !postCheckClaim.exists()) {
        needsWrite = true;
        batch.set(doc(db, 'usernames', usernameLower), {
          usernameLower,
          username: finalUsername,
          uid,
          createdAt: serverTimestamp(),
        });
      }

      if (needsWrite) {
        await batch.commit();
        localStorage.removeItem(`pending_username_${uid}`);
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      if (user) {
        try {
          await ensureUserDocuments(user);
        } catch (err) {
          console.error('Failed to ensure user documents on auth change:', err);
        }
      } else {
        setUserAccount(null);
        setUserProfile(null);
        setActiveMembership(null);
        setWallet(null);
        setIsAdminDoc(false);
        setCompletedLessonIds([]);
        setNotifications([]);
      }
    });
    return unsub;
  }, [ensureUserDocuments]);

  // Auto-seed default plans/catalog once when Firebase Admin signs in
  useEffect(() => {
    if (isFirebaseAdmin) {
      void seedDefaultFirestoreData();
    }
  }, [isFirebaseAdmin, seedDefaultFirestoreData]);

  // Real-time listeners for signed-in user's account, profile, wallet, membership, progress, notifications
  useEffect(() => {
    if (!authReady || !firebaseUser) return;
    const uid = firebaseUser.uid;

    const unsubUser = onSnapshot(
      doc(db, 'users', uid),
      (snap) => {
        if (snap.exists()) setUserAccount(snap.data() as UserAccountDoc);
      },
      (err) => handleFirestoreError(err, OperationType.GET, `users/${uid}`)
    );

    const unsubProf = onSnapshot(
      doc(db, 'userProfiles', uid),
      (snap) => {
        if (snap.exists()) setUserProfile(snap.data() as UserProfileDoc);
      },
      (err) => handleFirestoreError(err, OperationType.GET, `userProfiles/${uid}`)
    );

    const unsubWal = onSnapshot(
      doc(db, 'walletBalances', uid),
      (snap) => {
        if (snap.exists()) setWallet(snap.data() as WalletBalanceDoc);
      },
      (err) => handleFirestoreError(err, OperationType.GET, `walletBalances/${uid}`)
    );

    const unsubMem = onSnapshot(
      doc(db, 'memberships', uid),
      (snap) => {
        if (snap.exists()) setActiveMembership(snap.data() as ActiveMembershipDoc);
        else setActiveMembership(null);
      },
      (err) => handleFirestoreError(err, OperationType.GET, `memberships/${uid}`)
    );

    const unsubProg = onSnapshot(
      query(collection(db, 'learningProgress'), where('userId', '==', uid), limit(100)),
      (snap) => {
        setCompletedLessonIds(
          snap.docs.filter((d) => d.data().completed === true).map((d) => d.data().lessonId as string)
        );
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'learningProgress')
    );

    const unsubNotifUser = onSnapshot(
      query(collection(db, 'notifications'), where('userId', '==', uid), limit(30)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as NotificationDoc);
        list.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        setNotifications(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'notifications')
    );

    return () => {
      unsubUser();
      unsubProf();
      unsubWal();
      unsubMem();
      unsubProg();
      unsubNotifUser();
    };
  }, [authReady, firebaseUser]);

  const isMembershipExpired = useMemo(() => {
    if (!activeMembership) return false;
    return activeMembership.status !== 'ACTIVE' || activeMembership.endDateMs <= serverTimeNowMs;
  }, [activeMembership, serverTimeNowMs]);

  const effectiveTierLevel = useMemo(() => {
    if (isFirebaseAdmin) return 4;
    if (!activeMembership || isMembershipExpired) return 0;
    return activeMembership.tierLevel;
  }, [isFirebaseAdmin, activeMembership, isMembershipExpired]);

  const loginWithEmail = useCallback(
    async (email: string, pw: string, remember: boolean) => {
      await setPersistence(auth, remember ? browserLocalPersistence : browserSessionPersistence);
      const cred = await signInWithEmailAndPassword(auth, email.trim(), pw);
      await ensureUserDocuments(cred.user);
    },
    [ensureUserDocuments]
  );

  const registerWithEmail = useCallback(
    async ({
      displayName,
      username,
      email,
      password,
    }: {
      displayName: string;
      username: string;
      email: string;
      password: string;
    }) => {
      const cleanDisplayName = displayName.trim().slice(0, 64);
      if (!cleanDisplayName) {
        throw new Error('Vui lòng nhập tên hiển thị.');
      }

      const cleanUsername = username.trim().replace(/[^a-zA-Z0-9_]/g, '');
      if (cleanUsername.length < 3 || cleanUsername.length > 32) {
        throw new Error('Tên tài khoản phải từ 3–32 ký tự chữ, số hoặc dấu gạch dưới.');
      }

      const usernameLower = cleanUsername.toLowerCase();
      const dupSnap = await getDoc(doc(db, 'usernames', usernameLower));
      if (dupSnap.exists()) {
        throw new Error(`Tên tài khoản "${cleanUsername}" đã tồn tại. Vui lòng chọn tên khác.`);
      }

      await setPersistence(auth, browserLocalPersistence);
      const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
      await updateProfile(cred.user, { displayName: cleanDisplayName });
      localStorage.setItem(`pending_username_${cred.user.uid}`, cleanUsername);
      await ensureUserDocuments(cred.user, cleanUsername);

      try {
        await sendEmailVerification(cred.user);
      } catch {
        // Non-blocking if email verification delivery fails or rate-limits
      }
    },
    [ensureUserDocuments]
  );

  const resendVerificationEmail = useCallback(async () => {
    if (auth.currentUser) {
      await sendEmailVerification(auth.currentUser);
    }
  }, []);

  const refreshAuthUser = useCallback(async () => {
    if (auth.currentUser) {
      await auth.currentUser.reload();
      const updated = auth.currentUser;
      setFirebaseUser({ ...updated } as User);
      await ensureUserDocuments(updated);
    }
  }, [ensureUserDocuments]);

  const sendResetPassword = useCallback(async (email: string) => {
    await sendPasswordResetEmail(auth, email.trim());
  }, []);

  const logout = useCallback(async () => {
    setGiamdocToken(null);
    setGiamdocMustChangePw(false);
    await signOut(auth);
  }, []);

  const markLessonCompleted = useCallback(
    async (lessonId: string, completed: boolean) => {
      if (!firebaseUser) return;
      const uid = firebaseUser.uid;
      const progressId = `${uid}_${lessonId}`;
      const batch = writeBatch(db);
      batch.set(
        doc(db, 'learningProgress', progressId),
        {
          id: progressId,
          userId: uid,
          lessonId,
          completed,
          completedAtMs: getAuthoritativeNowMs(),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      const nextCount = completed
        ? completedLessonIds.includes(lessonId)
          ? completedLessonIds.length
          : completedLessonIds.length + 1
        : Math.max(0, completedLessonIds.filter((id) => id !== lessonId).length);

      batch.update(doc(db, 'userProfiles', uid), {
        completedLessonsCount: nextCount,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    },
    [firebaseUser, completedLessonIds]
  );

  const markNotificationRead = useCallback(async (notifId: string) => {
    try {
      await setDoc(doc(db, 'notifications', notifId), { isRead: true }, { merge: true });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `notifications/${notifId}`);
    }
  }, []);

  return (
    <AppContext.Provider
      value={{
        authReady,
        firebaseUser,
        userAccount,
        userProfile,
        activeMembership,
        effectiveTierLevel,
        isMembershipExpired,
        wallet,
        isFirebaseAdmin,
        giamdocToken,
        giamdocMustChangePw,
        setGiamdocSession,
        plans,
        bankSettings,
        courses,
        lessons,
        algorithms,
        notifications,
        completedLessonIds,
        serverTimeNowMs,
        refreshCatalog,
        seedDefaultFirestoreData,
        loginWithEmail,
        registerWithEmail,
        resendVerificationEmail,
        refreshAuthUser,
        sendResetPassword,
        logout,
        markLessonCompleted,
        markNotificationRead,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error.message };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F8FAFC] text-slate-800 flex items-center justify-center p-6">
          <div className="max-w-lg w-full rounded-2xl border border-rose-200 bg-white p-6 space-y-4 shadow-sm">
            <h2 className="text-xl font-bold text-rose-600">Đã xảy ra lỗi hệ thống</h2>
            <p className="text-sm text-slate-700 break-words font-mono bg-slate-50 p-3 rounded-lg border border-slate-200">
              {this.state.message}
            </p>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 text-sm font-semibold text-white transition-colors"
            >
              Tải lại trang
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
