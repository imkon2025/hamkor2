import { useEffect, useRef, useState } from 'react';
import { multiFactor, onAuthStateChanged, signOut, User } from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { LogOut, AlertTriangle, RefreshCw } from 'lucide-react';
import {
  auth,
  BOOTSTRAP_SUPER_ADMIN_EMAIL,
  buildFirestoreErrorInfo,
  db,
  OperationType,
  testConnection,
} from './firebase';
import { Center, Student, Teacher, UserAccount } from './types';
import { LanguageProvider, useTranslation } from './i18n/LanguageContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ThemeToggle } from './components/ThemeToggle';
import { LanguageSwitcher } from './components/LanguageSwitcher';
import { HamkorLogo } from './components/HamkorLogo';
import { LoginChoiceRole, LoginView } from './components/LoginView';
import { SuperAdminAuthView, SuperAdminTotpEnrollView } from './components/SuperAdminAuthView';
import { PendingLinkView } from './components/PendingLinkView';
import { ForcePasswordModal } from './components/ForcePasswordModal';
import { SuperAdminPanel } from './components/SuperAdminPanel';
import { AdminPanel } from './components/AdminPanel';
import { TeacherPanel } from './components/TeacherPanel';
import { StudentPanel } from './components/StudentPanel';

// Set to true to require TOTP 2FA for Super Admin (needs Identity Platform TOTP enabled).
const MFA_REQUIRED = false as boolean;

function AppShell() {
  const { t, syncLanguageFromProfile } = useTranslation();
      const isSuperRoute =
    typeof window !== 'undefined' &&
    (window.location.hostname.startsWith('hamkor-admin') ||
      window.location.pathname === '/super' ||
      window.location.pathname === '/super/');
  const [isDark, setIsDark] = useState<boolean>(() => {
    const saved = localStorage.getItem('ca_theme');
    return saved === 'dark';
  });

  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [userAccount, setUserAccount] = useState<UserAccount | null>(null);
  const [center, setCenter] = useState<Center | null>(null);
  const [selectedAdminCenter, setSelectedAdminCenter] = useState<Center | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [mfaEnrolledOverride, setMfaEnrolledOverride] = useState(false);

  const expectedRoleRef = useRef<LoginChoiceRole | null>(
    (() => {
      try {
        const stored = sessionStorage.getItem('hamkor_expected_role');
        if (stored === 'student' || stored === 'teacher' || stored === 'admin') return stored;
      } catch {
        // ignore storage errors
      }
      return null;
    })()
  );

  const handleSelectExpectedRole = (role: LoginChoiceRole) => {
    expectedRoleRef.current = role;
  };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
    localStorage.setItem('ca_theme', isDark ? 'dark' : 'light');
  }, [isDark]);

  useEffect(() => {
    testConnection();
  }, []);

  const tryAutoLinkVerifiedUser = async (user: User, normalizedEmail: string) => {
    if (!user.emailVerified || !normalizedEmail) return;

    // 1. Bootstrap Super Admin (only allowed when authenticating at /super)
    if (isSuperRoute && normalizedEmail === BOOTSTRAP_SUPER_ADMIN_EMAIL) {
      const newSuperAdmin: UserAccount = {
        uid: user.uid,
        email: normalizedEmail,
        fullName: user.displayName || 'Super Admin',
        phone: '',
        role: 'super_admin',
        centerId: 'global',
        isActive: true,
        mustChangePassword: false,
        language: 'tj',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(doc(db, 'users', user.uid), newSuperAdmin);
      return;
    }

    // 2. Center Admin auto-link by verified adminEmail
    try {
      const centerSnap = await getDocs(
        query(collection(db, 'centers'), where('adminEmail', '==', normalizedEmail))
      );
      const activeCenter = centerSnap.docs
        .map((d) => d.data() as Center)
        .find((c) => c.isActive && c.archived !== true);
      if (activeCenter) {
        const newAdmin: UserAccount = {
          uid: user.uid,
          email: normalizedEmail,
          fullName: user.displayName || activeCenter.name,
          phone: '',
          role: 'admin',
          centerId: activeCenter.id,
          isActive: true,
          mustChangePassword: false,
          language: 'tj',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        await setDoc(doc(db, 'users', user.uid), newAdmin);
        return;
      }
    } catch {
      // Ignore if no matching center admin permissions exist
    }

    // 3. Teacher auto-link by verified email
    try {
      const teacherSnap = await getDocs(
        query(collection(db, 'teachers'), where('email', '==', normalizedEmail))
      );
      const activeTeacher = teacherSnap.docs
        .map((d) => d.data() as Teacher)
        .find((tr) => tr.isActive && tr.archived !== true);
      if (activeTeacher) {
        const batch = writeBatch(db);
        batch.set(doc(db, 'users', user.uid), {
          uid: user.uid,
          email: normalizedEmail,
          fullName: activeTeacher.fullName,
          phone: activeTeacher.phone || '',
          role: 'teacher',
          centerId: activeTeacher.centerId,
          isActive: true,
          mustChangePassword: false,
          language: 'tj',
          linkedRecordId: activeTeacher.id,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        if (/^(demo_|pending_|teacher_)/.test(activeTeacher.uid)) {
          batch.update(doc(db, 'teachers', activeTeacher.id), {
            uid: user.uid,
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
        return;
      }
    } catch {
      // Ignore if no matching teacher record permissions exist
    }

    // 4. Student auto-link by verified email
    try {
      const studentSnap = await getDocs(
        query(collection(db, 'students'), where('email', '==', normalizedEmail))
      );
      const activeStudent = studentSnap.docs
        .map((d) => d.data() as Student)
        .find((s) => s.isActive && s.archived !== true);
      if (activeStudent) {
        const batch = writeBatch(db);
        batch.set(doc(db, 'users', user.uid), {
          uid: user.uid,
          email: normalizedEmail,
          fullName: activeStudent.fullName,
          phone: activeStudent.phone || '',
          role: 'student',
          centerId: activeStudent.centerId,
          isActive: true,
          mustChangePassword: false,
          language: 'tj',
          linkedRecordId: activeStudent.id,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        if (/^(demo_|pending_|student_)/.test(activeStudent.uid)) {
          batch.update(doc(db, 'students', activeStudent.id), {
            uid: user.uid,
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      }
    } catch {
      // Ignore if no matching student record permissions exist
    }
  };

  const clearExpectedRole = () => {
    expectedRoleRef.current = null;
    try {
      sessionStorage.removeItem('hamkor_expected_role');
    } catch {
      // ignore storage errors
    }
  };

  const loadUserProfileAndCenter = async (user: User) => {
    setLoadingProfile(true);
    setAuthNotice(null);
    setProfileError(null);
    try {
      const normalizedEmail = (user.email || '').trim().toLowerCase();
      const userRef = doc(db, 'users', user.uid);
      let userSnap = await getDoc(userRef);

      if (!userSnap.exists()) {
        await tryAutoLinkVerifiedUser(user, normalizedEmail);
        userSnap = await getDoc(userRef);
      }

      if (!userSnap.exists()) {
        setUserAccount(null);
        setCenter(null);
        return;
      }

      const account = userSnap.data() as UserAccount;

      // Enforce route & selected-role rules from Firestore profile (never trust client button)
      if (isSuperRoute) {
        if (account.role !== 'super_admin') {
          clearExpectedRole();
          await signOut(auth);
          setAuthNotice(t.auth.superAdminOnlyError);
          setUserAccount(null);
          setCenter(null);
          return;
        }
      } else {
        if (account.role === 'super_admin') {
          clearExpectedRole();
          await signOut(auth);
          setAuthNotice(t.auth.wrongRoleError);
          setUserAccount(null);
          setCenter(null);
          return;
        }
        const chosenRole = expectedRoleRef.current;
        if (chosenRole && account.role !== chosenRole) {
          clearExpectedRole();
          await signOut(auth);
          setAuthNotice(t.auth.wrongRoleError);
          setUserAccount(null);
          setCenter(null);
          return;
        }
      }

      if (account.language) {
        syncLanguageFromProfile(account.language);
      }
      setUserAccount(account);

      if (account.role !== 'super_admin' && account.centerId && account.centerId !== 'global') {
        const centerSnap = await getDoc(doc(db, 'centers', account.centerId));
        if (centerSnap.exists()) {
          setCenter(centerSnap.data() as Center);
        } else {
          setCenter(null);
        }
      } else {
        setCenter(null);
      }
    } catch (err) {
      const info = buildFirestoreErrorInfo(err, OperationType.GET, `users/${user.uid}`);
      console.error('Firestore profile load error:', JSON.stringify(info));
      setProfileError(t.auth.profileErrorDesc);
      setUserAccount(null);
      setCenter(null);
    } finally {
      setLoadingProfile(false);
    }
  };

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      try {
        setFirebaseUser(user);
        setMfaEnrolledOverride(false);
        if (user) {
          await loadUserProfileAndCenter(user);
        } else {
          setUserAccount(null);
          setCenter(null);
          setSelectedAdminCenter(null);
          setProfileError(null);
        }
      } finally {
        setAuthReady(true);
      }
    });
    return () => unsub();
  }, []);

  const handleSignOut = async () => {
    clearExpectedRole();
    await signOut(auth);
  };

  if (!authReady || loadingProfile) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC] dark:bg-[#070B14] p-4">
        <div className="text-center space-y-4">
          <div className="flex justify-center">
            <HamkorLogo variant="auto" className="h-9 sm:h-10" alt="HAMKOR" />
          </div>
          <p className="text-sm font-medium text-slate-600 dark:text-slate-400">
            {t.brand.loading}
          </p>
        </div>
      </div>
    );
  }

  if (!firebaseUser) {
    if (isSuperRoute) {
      return (
        <SuperAdminAuthView
          isDark={isDark}
          onToggleTheme={() => setIsDark((prev) => !prev)}
          authNotice={authNotice}
          onClearNotice={() => setAuthNotice(null)}
        />
      );
    }
    return (
      <LoginView
        isDark={isDark}
        onToggleTheme={() => setIsDark((prev) => !prev)}
        authNotice={authNotice}
        onClearNotice={() => setAuthNotice(null)}
        onSelectExpectedRole={handleSelectExpectedRole}
      />
    );
  }

  if (profileError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC] dark:bg-[#070B14] p-4">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] p-6 text-center space-y-4">
          <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-white">
            {t.auth.profileErrorTitle}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">{profileError}</p>
          <div className="flex flex-col sm:flex-row gap-2.5 justify-center pt-1">
            <button
              type="button"
              onClick={() => loadUserProfileAndCenter(firebaseUser)}
              className="min-h-[42px] inline-flex items-center justify-center gap-2 px-5 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              {t.common.retry}
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="min-h-[42px] px-5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-sm font-semibold"
            >
              {t.common.logout}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!userAccount) {
    return (
      <PendingLinkView
        firebaseUser={firebaseUser}
        onLinked={async () => {
          await loadUserProfileAndCenter(firebaseUser);
        }}
      />
    );
  }

  if (!userAccount.isActive) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC] dark:bg-[#070B14] p-4">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] p-6 text-center space-y-4">
          <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-white">
            {t.auth.accountDisabledTitle}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {t.auth.accountDisabledDesc}
          </p>
          <button
            type="button"
            onClick={handleSignOut}
            className="min-h-[42px] px-5 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold transition-colors"
          >
            {t.common.logout}
          </button>
        </div>
      </div>
    );
  }

  // First login forced password change
  if (userAccount.mustChangePassword) {
    return (
      <ForcePasswordModal
        userAccount={userAccount}
        onCompleted={() =>
          setUserAccount((prev) => (prev ? { ...prev, mustChangePassword: false } : prev))
        }
      />
    );
  }

  // Mandatory 2FA (TOTP) for Super Admin on /super
  if (userAccount.role === 'super_admin') {
    const enrolledFactors = multiFactor(firebaseUser).enrolledFactors || [];
    if (MFA_REQUIRED && enrolledFactors.length === 0 && !mfaEnrolledOverride) {
      return (
        <SuperAdminTotpEnrollView
          firebaseUser={firebaseUser}
          onEnrolled={() => setMfaEnrolledOverride(true)}
        />
      );
    }
  }

  // Missing center check for non-super_admin
  if (userAccount.role !== 'super_admin' && !center) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC] dark:bg-[#070B14] p-4">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] p-6 text-center space-y-4">
          <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-white">
            {t.auth.centerNotFoundTitle}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            {t.auth.centerNotFoundDesc} ({userAccount.centerId})
          </p>
          <div className="flex flex-col sm:flex-row gap-2.5 justify-center pt-1">
            <button
              type="button"
              onClick={() => loadUserProfileAndCenter(firebaseUser)}
              className="min-h-[42px] inline-flex items-center justify-center gap-2 px-5 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold transition-colors"
            >
              <RefreshCw className="w-4 h-4" />
              {t.common.retry}
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="min-h-[42px] px-5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-sm font-semibold"
            >
              {t.common.logout}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Center inactive or archived check for non-super_admin
  if (userAccount.role !== 'super_admin' && center && (!center.isActive || center.archived === true)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F7F9FC] dark:bg-[#070B14] p-4">
        <div className="max-w-md w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] p-6 text-center space-y-4">
          <AlertTriangle className="w-10 h-10 text-amber-500 mx-auto" />
          <h2 className="text-lg font-bold text-slate-900 dark:text-white">
            {t.auth.centerDisabledError}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-400">{center.name}</p>
          <button
            type="button"
            onClick={handleSignOut}
            className="min-h-[42px] px-5 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold transition-colors"
          >
            {t.common.logout}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F9FC] dark:bg-[#070B14] text-slate-900 dark:text-slate-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 dark:border-slate-800/80 bg-white/95 dark:bg-[#0B1120]/95 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 sm:px-8 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center min-w-0 gap-3">
            {center?.logoUrl ? (
              <img
                src={center.logoUrl}
                alt={center.name}
                className="h-8 w-8 rounded-lg object-cover border border-slate-200 dark:border-slate-700 shrink-0"
              />
            ) : null}
            <HamkorLogo variant="auto" className="h-7 sm:h-8" alt="HAMKOR Group" />
          </div>

          <div className="hidden md:flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 truncate">
            <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">
              {userAccount.fullName}
            </span>
            <span aria-hidden="true">·</span>
            <span className="whitespace-nowrap">{t.roles[userAccount.role]}</span>
            {center && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{center.name}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <LanguageSwitcher />
            <ThemeToggle isDark={isDark} onToggle={() => setIsDark((prev) => !prev)} />
            <button
              type="button"
              onClick={handleSignOut}
              className="min-h-[40px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F172A] hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors whitespace-nowrap shrink-0"
            >
              <LogOut className="w-4 h-4" />
              <span className="hidden sm:inline">{t.common.logout}</span>
            </button>
          </div>
        </div>
      </header>

      {/* Role Workspace Routing */}
      <main className="flex-1">
        {userAccount.role === 'super_admin' && !selectedAdminCenter && (
          <SuperAdminPanel
            currentUser={userAccount}
            onEnterCenterAdmin={(c) => setSelectedAdminCenter(c)}
          />
        )}

        {userAccount.role === 'super_admin' && selectedAdminCenter && (
          <AdminPanel
            currentUser={userAccount}
            center={selectedAdminCenter}
            onBackToSuperAdmin={() => setSelectedAdminCenter(null)}
          />
        )}

        {userAccount.role === 'admin' && center && (
          <AdminPanel currentUser={userAccount} center={center} />
        )}

        {userAccount.role === 'teacher' && center && (
          <TeacherPanel currentUser={userAccount} center={center} />
        )}

        {userAccount.role === 'student' && center && (
          <StudentPanel currentUser={userAccount} center={center} />
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <LanguageProvider>
        <AppShell />
      </LanguageProvider>
    </ErrorBoundary>
  );
}


