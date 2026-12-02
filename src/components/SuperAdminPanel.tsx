import React, { useEffect, useMemo, useState } from 'react';
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { multiFactor } from 'firebase/auth';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowRight,
  Building2,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  History,
  ImagePlus,
  KeyRound,
  Plus,
  Power,
  Shield,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  auth,
  buildFirestoreErrorInfo,
  createSecondaryAuthUser,
  db,
  generateInviteCode,
  OperationType,
} from '../firebase';
import {
  AttendanceRecord,
  AuditLogEntry,
  AuthInvite,
  BLUEPRINT_LIMITS,
  Center,
  DEFAULT_COURSES,
  GradeRecord,
  Group,
  Student,
  Teacher,
  TestSubmission,
  UserAccount,
} from '../types';
import { DEMO_DEFAULT_PASSWORD, seedCambridgeDemoData } from '../utils/demoData';
import { HamkorLogo } from './HamkorLogo';
import { useTranslation } from '../i18n/LanguageContext';
import {
  callCreateCenterAndAdmin,
  callResetUserTempPassword,
  extractCloudFunctionError,
} from '../services/cloudFunctions';
import { daysRemainingUntilPurge, logAuditEvent } from '../utils/auditLog';
import { formatLocalDateTime, toTimestampMillis } from '../utils/date';
import { TempPasswordModal } from './TempPasswordModal';
import { ConfirmArchiveModal } from './ConfirmArchiveModal';
import { SuperAdminTotpEnrollView } from './SuperAdminAuthView';
import { exportCenterFullArchiveToExcel } from '../utils/excelExport';
import { SuperAdminAiView } from './SuperAdminAiView';

interface SuperAdminPanelProps {
  currentUser: UserAccount;
  onEnterCenterAdmin: (center: Center) => void;
}

type SuperTab = 'centers' | 'super_ai' | 'archive' | 'audit';

function generateClientRandomPassword(length = 14): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%&*?';
  const all = upper + lower + digits + symbols;
  const pick = (pool: string) => pool[Math.floor(Math.random() * pool.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < length) {
    chars.push(pick(all));
  }
  return chars.sort(() => Math.random() - 0.5).join('');
}

async function compressLogoFileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('File read failed'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image'));
      img.onload = () => {
        const maxDim = 256;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const pngUrl = canvas.toDataURL('image/png');
        if (pngUrl.length <= 220000) {
          resolve(pngUrl);
          return;
        }
        const jpgUrl = canvas.toDataURL('image/jpeg', 0.82);
        resolve(jpgUrl.slice(0, BLUEPRINT_LIMITS.LOGO_URL_MAX));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function formatAuditTime(ts: unknown): string {
  return formatLocalDateTime(ts);
}

export function SuperAdminPanel({
  currentUser,
  onEnterCenterAdmin,
}: SuperAdminPanelProps) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<SuperTab>('centers');

  const [centers, setCenters] = useState<Center[]>([]);
  const [admins, setAdmins] = useState<UserAccount[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [invites, setInvites] = useState<AuthInvite[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);

  // Create Center + Admin Modal
  const [showCreateCenter, setShowCreateCenter] = useState(false);
  const [centerName, setCenterName] = useState('');
  const [coursesInput, setCoursesInput] = useState(DEFAULT_COURSES.join(', '));
  const [logoUrl, setLogoUrl] = useState('');
  const [newAdminFullName, setNewAdminFullName] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminPhone, setNewAdminPhone] = useState('');
  const [savingCenter, setSavingCenter] = useState(false);
  const [centerModalError, setCenterModalError] = useState<string | null>(null);

  // Assign additional admin modal
  const [adminModalCenter, setAdminModalCenter] = useState<Center | null>(null);
  const [adminFullName, setAdminFullName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPhone, setAdminPhone] = useState('');
  const [adminUidInput, setAdminUidInput] = useState('');
  const [savingAdmin, setSavingAdmin] = useState(false);
  const [adminModalError, setAdminModalError] = useState<string | null>(null);

  // Temp password one-time modal
  const [tempPwdModal, setTempPwdModal] = useState<{
    fullName?: string;
    email: string;
    tempPassword: string;
  } | null>(null);

  // Archive & permanent delete confirm modals
  const [archiveConfirmCenter, setArchiveConfirmCenter] = useState<Center | null>(null);
  const [permDeleteCenter, setPermDeleteCenter] = useState<Center | null>(null);
  const [busyConfirm, setBusyConfirm] = useState(false);
  const [exportingCenterId, setExportingCenterId] = useState<string | null>(null);
  const [resettingUid, setResettingUid] = useState<string | null>(null);

  // Optional MFA enrollment modal from Super Admin header
  const [showMfaModal, setShowMfaModal] = useState(false);
  const [mfaEnrolled, setMfaEnrolled] = useState<boolean>(() => {
    const user = auth.currentUser;
    return user ? multiFactor(user).enrolledFactors.length > 0 : Boolean(currentUser.mfaEnabled);
  });

  const [seeding, setSeeding] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    const logErr = (err: unknown, path: string) => {
      console.error(
        'Firestore Error:',
        JSON.stringify(buildFirestoreErrorInfo(err, OperationType.LIST, path))
      );
      setFeedback({ type: 'error', text: t.errors.noPermission });
    };

    const unsubCenters = onSnapshot(
      collection(db, 'centers'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as Center);
        list.sort((a, b) => a.name.localeCompare(b.name));
        setCenters(list);
        setLoading(false);
      },
      (err) => {
        setLoading(false);
        logErr(err, 'centers');
      }
    );

    const unsubAdmins = onSnapshot(
      query(collection(db, 'users'), where('role', '==', 'admin')),
      (snap) => {
        setAdmins(snap.docs.map((d) => d.data() as UserAccount));
      },
      (err) => logErr(err, 'users')
    );

    const unsubStudents = onSnapshot(
      collection(db, 'students'),
      (snap) => setStudents(snap.docs.map((d) => d.data() as Student)),
      () => {}
    );

    const unsubTeachers = onSnapshot(
      collection(db, 'teachers'),
      (snap) => setTeachers(snap.docs.map((d) => d.data() as Teacher)),
      () => {}
    );

    const unsubGroups = onSnapshot(
      collection(db, 'groups'),
      (snap) => setGroups(snap.docs.map((d) => d.data() as Group)),
      () => {}
    );

    const unsubInvites = onSnapshot(
      query(collection(db, 'auth_invites'), where('used', '==', false)),
      (snap) => {
        setInvites(snap.docs.map((d) => d.data() as AuthInvite));
      },
      (err) => logErr(err, 'auth_invites')
    );

    const unsubAudit = onSnapshot(
      collection(db, 'auditLog'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as AuditLogEntry);
        list.sort(
          (a, b) => toTimestampMillis(b.createdAt) - toTimestampMillis(a.createdAt)
        );
        setAuditLogs(list.slice(0, 150));
      },
      () => {}
    );

    return () => {
      unsubCenters();
      unsubAdmins();
      unsubStudents();
      unsubTeachers();
      unsubGroups();
      unsubInvites();
      unsubAudit();
    };
  }, [t.errors.noPermission]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showCreateCenter && !savingCenter) {
        setShowCreateCenter(false);
      } else if (adminModalCenter && !savingAdmin) {
        setAdminModalCenter(null);
      } else if (showMfaModal) {
        setShowMfaModal(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showCreateCenter, savingCenter, adminModalCenter, savingAdmin, showMfaModal]);

  const activeCenters = useMemo(
    () => centers.filter((c) => c.archived !== true),
    [centers]
  );

  const archivedCenters = useMemo(
    () => centers.filter((c) => c.archived === true),
    [centers]
  );

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCenterModalError(null);
    try {
      const dataUrl = await compressLogoFileToDataUrl(file);
      setLogoUrl(dataUrl);
    } catch {
      setCenterModalError(t.errors.unexpected);
    }
  };

  const handleCreateCenterAndAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setCenterModalError(null);

    const trimmedName = centerName.trim().slice(0, BLUEPRINT_LIMITS.NAME_MAX);
    const adminName = newAdminFullName.trim().slice(0, BLUEPRINT_LIMITS.NAME_MAX);
    const adminMail = newAdminEmail.trim().toLowerCase().slice(0, BLUEPRINT_LIMITS.EMAIL_MAX);
    const adminTel = newAdminPhone.trim().slice(0, BLUEPRINT_LIMITS.PHONE_MAX);

    const courses = coursesInput
      .split(',')
      .map((c) => c.trim())
      .filter((c) => c.length > 0)
      .slice(0, BLUEPRINT_LIMITS.COURSES_MAX);

    if (trimmedName.length < 2) {
      setCenterModalError(t.auth.invalidCenterName);
      return;
    }
    if (courses.length === 0) {
      setCenterModalError(t.auth.selectCourseRequired);
      return;
    }
    if (adminName.length < 2) {
      setCenterModalError(t.auth.invalidFullName);
      return;
    }
    if (!adminMail.includes('@')) {
      setCenterModalError(t.auth.invalidEmailFormat);
      return;
    }

    setSavingCenter(true);
    try {
      const res = await callCreateCenterAndAdmin({
        centerName: trimmedName,
        courses,
        ...(logoUrl ? { logoUrl } : {}),
        adminFullName: adminName,
        adminEmail: adminMail,
        adminPhone: adminTel,
      });

      await logAuditEvent({
        actor: currentUser,
        centerId: res.centerId,
        action: 'create_center',
        entityType: 'center',
        entityId: res.centerId,
        entityName: trimmedName,
        details: `Admin: ${res.email}`,
      });

      setCenterName('');
      setCoursesInput(DEFAULT_COURSES.join(', '));
      setLogoUrl('');
      setNewAdminFullName('');
      setNewAdminEmail('');
      setNewAdminPhone('');
      setShowCreateCenter(false);
      setTempPwdModal({
        fullName: adminName,
        email: res.email,
        tempPassword: res.tempPassword,
      });
    } catch (err) {
      const parsed = extractCloudFunctionError(err);
      setCenterModalError(parsed.message || t.errors.unexpected);
    } finally {
      setSavingCenter(false);
    }
  };

  const handleToggleCenterActive = async (center: Center) => {
    setFeedback(null);
    const nextActive = !center.isActive;
    try {
      await updateDoc(doc(db, 'centers', center.id), {
        isActive: nextActive,
        updatedAt: serverTimestamp(),
      });
      await logAuditEvent({
        actor: currentUser,
        centerId: center.id,
        action: 'toggle_center',
        entityType: 'center',
        entityId: center.id,
        entityName: center.name,
        details: nextActive ? 'active' : 'inactive',
      });
    } catch (err) {
      console.error(
        'Firestore Error:',
        JSON.stringify(buildFirestoreErrorInfo(err, OperationType.UPDATE, `centers/${center.id}`))
      );
      setFeedback({ type: 'error', text: t.errors.noPermission });
    }
  };

  const handleSoftDeleteCenter = async () => {
    if (!archiveConfirmCenter) return;
    setBusyConfirm(true);
    setFeedback(null);
    try {
      await updateDoc(doc(db, 'centers', archiveConfirmCenter.id), {
        archived: true,
        isActive: false,
        deletedAt: serverTimestamp(),
        deletedBy: currentUser.uid,
        updatedAt: serverTimestamp(),
      });
      await logAuditEvent({
        actor: currentUser,
        centerId: archiveConfirmCenter.id,
        action: 'archive',
        entityType: 'center',
        entityId: archiveConfirmCenter.id,
        entityName: archiveConfirmCenter.name,
      });
      setFeedback({ type: 'success', text: t.superAdmin.archivedCenterMsg });
      setArchiveConfirmCenter(null);
    } catch (err) {
      console.error(
        'Firestore Error:',
        JSON.stringify(
          buildFirestoreErrorInfo(err, OperationType.UPDATE, `centers/${archiveConfirmCenter.id}`)
        )
      );
      throw new Error(t.errors.noPermission);
    } finally {
      setBusyConfirm(false);
    }
  };

  const handleRestoreCenter = async (center: Center) => {
    setFeedback(null);
    try {
      await updateDoc(doc(db, 'centers', center.id), {
        archived: false,
        isActive: true,
        deletedAt: null,
        deletedBy: '',
        updatedAt: serverTimestamp(),
      });
      await logAuditEvent({
        actor: currentUser,
        centerId: center.id,
        action: 'restore',
        entityType: 'center',
        entityId: center.id,
        entityName: center.name,
      });
      setFeedback({ type: 'success', text: t.superAdmin.restoredCenterMsg });
    } catch (err) {
      console.error(
        'Firestore Error:',
        JSON.stringify(buildFirestoreErrorInfo(err, OperationType.UPDATE, `centers/${center.id}`))
      );
      setFeedback({ type: 'error', text: t.errors.noPermission });
    }
  };

  const handleExportCenterArchive = async (center: Center) => {
    setExportingCenterId(center.id);
    setFeedback(null);
    try {
      const [stSnap, attSnap, grSnap, subSnap] = await Promise.all([
        getDocs(query(collection(db, 'students'), where('centerId', '==', center.id))),
        getDocs(query(collection(db, 'attendance'), where('centerId', '==', center.id))),
        getDocs(query(collection(db, 'grades'), where('centerId', '==', center.id))),
        getDocs(query(collection(db, 'test_submissions'), where('centerId', '==', center.id))),
      ]);
      await exportCenterFullArchiveToExcel({
        centerName: center.name,
        students: stSnap.docs.map((d) => d.data() as Student),
        attendanceRecords: attSnap.docs.map((d) => d.data() as AttendanceRecord),
        gradeRecords: grSnap.docs.map((d) => d.data() as GradeRecord),
        submissions: subSnap.docs.map((d) => d.data() as TestSubmission),
      });
    } catch (err) {
      console.error('Center export error:', err);
      setFeedback({ type: 'error', text: t.errors.unexpected });
    } finally {
      setExportingCenterId(null);
    }
  };

  const handlePermanentDeleteCenter = async () => {
    if (!permDeleteCenter) return;
    setBusyConfirm(true);
    setFeedback(null);
    try {
      await deleteDoc(doc(db, 'centers', permDeleteCenter.id));
      await logAuditEvent({
        actor: currentUser,
        centerId: permDeleteCenter.id,
        action: 'delete',
        entityType: 'center',
        entityId: permDeleteCenter.id,
        entityName: permDeleteCenter.name,
      });
      setFeedback({ type: 'success', text: t.superAdmin.permanentDeletedCenterMsg });
      setPermDeleteCenter(null);
    } catch (err) {
      console.error(
        'Firestore Error:',
        JSON.stringify(
          buildFirestoreErrorInfo(err, OperationType.DELETE, `centers/${permDeleteCenter.id}`)
        )
      );
      throw new Error(t.errors.noPermission);
    } finally {
      setBusyConfirm(false);
    }
  };

  const handleResetAdminTempPassword = async (adm: UserAccount) => {
    setResettingUid(adm.uid);
    setFeedback(null);
    try {
      const res = await callResetUserTempPassword(adm.uid);
      await logAuditEvent({
        actor: currentUser,
        centerId: adm.centerId,
        action: 'reset_password',
        entityType: 'user',
        entityId: adm.uid,
        entityName: adm.fullName,
      });
      setTempPwdModal({
        fullName: res.fullName || adm.fullName,
        email: res.email || adm.email,
        tempPassword: res.tempPassword,
      });
    } catch (err) {
      const parsed = extractCloudFunctionError(err);
      setFeedback({ type: 'error', text: parsed.message || t.errors.unexpected });
    } finally {
      setResettingUid(null);
    }
  };

  const handleAssignAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminModalCenter) return;
    setAdminModalError(null);

    const fullName = adminFullName.trim().slice(0, BLUEPRINT_LIMITS.NAME_MAX);
    const email = adminEmail.trim().toLowerCase().slice(0, BLUEPRINT_LIMITS.EMAIL_MAX);
    const phone = adminPhone.trim().slice(0, BLUEPRINT_LIMITS.PHONE_MAX);
    const manualUid = adminUidInput.trim();

    if (fullName.length < 2) {
      setAdminModalError(t.auth.invalidFullName);
      return;
    }
    if (!email.includes('@')) {
      setAdminModalError(t.auth.invalidEmailFormat);
      return;
    }

    if (manualUid && !/^[a-zA-Z0-9_-]{4,128}$/.test(manualUid)) {
      setAdminModalError(t.auth.invalidUidFormat);
      return;
    }

    setSavingAdmin(true);
    try {
      let resolvedUid: string | null = manualUid || null;
      let alreadyExisted = false;
      const generatedTempPassword = generateClientRandomPassword(14);

      if (!resolvedUid) {
        const authRes = await createSecondaryAuthUser(email, generatedTempPassword);
        resolvedUid = authRes.uid;
        alreadyExisted = Boolean(authRes.alreadyExisted);

        if (!resolvedUid && authRes.errorCode === 'auth/operation-not-allowed') {
          setAdminModalError(t.auth.emailDisabledError);
          return;
        }

        if (!resolvedUid && authRes.errorCode === 'auth/email-already-in-use') {
          const inviteCode = generateInviteCode('CA');
          const batch = writeBatch(db);
          batch.set(doc(db, 'auth_invites', inviteCode), {
            inviteCode,
            centerId: adminModalCenter.id,
            centerName: adminModalCenter.name,
            role: 'admin',
            fullName,
            targetEmail: email,
            used: false,
            createdBy: currentUser.uid,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          batch.update(doc(db, 'centers', adminModalCenter.id), {
            adminEmail: email,
            updatedAt: serverTimestamp(),
          });
          await batch.commit();

          setAdminModalCenter(null);
          setAdminFullName('');
          setAdminEmail('');
          setAdminPhone('');
          setAdminUidInput('');
          setFeedback({ type: 'success', text: `${inviteCode} (${email})` });
          return;
        }

        if (!resolvedUid) {
          setAdminModalError(t.errors.unexpected);
          return;
        }
      }

      const batch = writeBatch(db);
      batch.set(doc(db, 'users', resolvedUid), {
        uid: resolvedUid,
        email,
        fullName,
        phone,
        role: 'admin',
        centerId: adminModalCenter.id,
        isActive: true,
        mustChangePassword: !manualUid && !alreadyExisted,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'centers', adminModalCenter.id), {
        adminEmail: email,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();

      await logAuditEvent({
        actor: currentUser,
        centerId: adminModalCenter.id,
        action: 'create_user',
        entityType: 'user',
        entityId: resolvedUid,
        entityName: fullName,
        details: email,
      });

      const showPwd = !manualUid && !alreadyExisted;
      setAdminModalCenter(null);
      setAdminFullName('');
      setAdminEmail('');
      setAdminPhone('');
      setAdminUidInput('');

      if (showPwd) {
        setTempPwdModal({ fullName, email, tempPassword: generatedTempPassword });
      } else {
        setFeedback({ type: 'success', text: `${fullName} (${email})` });
      }
    } catch (err) {
      console.error(
        'Firestore Error:',
        JSON.stringify(buildFirestoreErrorInfo(err, OperationType.CREATE, 'users'))
      );
      setAdminModalError(t.errors.noPermission);
    } finally {
      setSavingAdmin(false);
    }
  };

  const handleDeleteInvite = async (inviteCode: string) => {
    setFeedback(null);
    try {
      await deleteDoc(doc(db, 'auth_invites', inviteCode));
    } catch (err) {
      console.error(
        'Firestore Error:',
        JSON.stringify(
          buildFirestoreErrorInfo(err, OperationType.DELETE, `auth_invites/${inviteCode}`)
        )
      );
      setFeedback({ type: 'error', text: t.errors.noPermission });
    }
  };

  const handleSeedDemo = async () => {
    setSeeding(true);
    setFeedback(null);
    try {
      const res = await seedCambridgeDemoData(currentUser.uid);
      setFeedback({
        type: 'success',
        text: res.emailPasswordDisabled
          ? t.auth.emailDisabledError
          : `Cambridge Academy (${res.createdAuthUsers}, ${DEMO_DEFAULT_PASSWORD})`,
      });
    } catch (err) {
      console.error('Seed demo error:', err);
      setFeedback({ type: 'error', text: t.errors.unexpected });
    } finally {
      setSeeding(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-8 py-6 sm:py-8 space-y-6">
      {/* Header Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2.5 text-xs font-medium text-[#0943FF] dark:text-[#60A5FA]">
            <HamkorLogo variant="auto" className="h-5" alt={t.brand.name} />
            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">|</span>
            <Shield className="w-3.5 h-3.5" />
            <span>{t.superAdmin.systemBadge}</span>
          </div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-white">
            {t.superAdmin.title}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {mfaEnrolled ? (
            <span className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
              <ShieldCheck className="w-4 h-4" />
              <span>{t.superAdmin.mfaStatusActive}</span>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setShowMfaModal(true)}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 text-xs font-semibold"
            >
              <Shield className="w-4 h-4" />
              <span>{t.superAdmin.mfaSetupBtn}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleSeedDemo}
            disabled={seeding}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F172A] hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs font-medium transition-colors whitespace-nowrap"
          >
            <Database className="w-4 h-4 text-[#0943FF] dark:text-[#60A5FA]" />
            <span>{seeding ? t.superAdmin.seeding : t.superAdmin.seedDemoBtn}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setCenterModalError(null);
              setShowCreateCenter(true);
            }}
            className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-xs font-semibold transition-colors whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>{t.superAdmin.newCenterBtn}</span>
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-200/70 dark:bg-slate-800/70">
        <button
          type="button"
          onClick={() => setActiveTab('centers')}
          className={`min-h-[38px] inline-flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
            activeTab === 'centers'
              ? 'bg-white dark:bg-[#0F172A] text-slate-900 dark:text-white shadow-sm'
              : 'text-slate-600 dark:text-slate-300'
          }`}
        >
          <Building2 className="w-3.5 h-3.5" />
          <span>{t.superAdmin.tabCenters} ({activeCenters.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('super_ai')}
          className={`min-h-[38px] inline-flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
            activeTab === 'super_ai'
              ? 'bg-[#0943FF] text-white shadow-sm'
              : 'text-[#0132AB] dark:text-[#60A5FA] hover:bg-white/60 dark:hover:bg-slate-800'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{t.superAdmin.tabSuperAi}</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('archive')}
          className={`min-h-[38px] inline-flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
            activeTab === 'archive'
              ? 'bg-white dark:bg-[#0F172A] text-slate-900 dark:text-white shadow-sm'
              : 'text-slate-600 dark:text-slate-300'
          }`}
        >
          <Archive className="w-3.5 h-3.5" />
          <span>{t.superAdmin.tabArchive} ({archivedCenters.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('audit')}
          className={`min-h-[38px] inline-flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
            activeTab === 'audit'
              ? 'bg-white dark:bg-[#0F172A] text-slate-900 dark:text-white shadow-sm'
              : 'text-slate-600 dark:text-slate-300'
          }`}
        >
          <History className="w-3.5 h-3.5" />
          <span>{t.superAdmin.tabAudit}</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`p-4 rounded-xl border text-sm flex items-start justify-between gap-3 ${
            feedback.type === 'success'
              ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200'
              : 'border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200'
          }`}
        >
          <div className="flex items-start gap-3">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <AlertCircle className="w-5 h-5 shrink-0 text-red-600 dark:text-red-400" />
            )}
            <span className="leading-relaxed">{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label={t.common.dismiss}
            className="shrink-0 p-1 rounded-lg opacity-70 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* TAB: ACTIVE CENTERS */}
      {activeTab === 'centers' && (
        <>
          {loading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-52 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] animate-pulse"
                />
              ))}
            </div>
          ) : activeCenters.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] p-10 text-center space-y-4">
              <div className="w-12 h-12 rounded-xl bg-[#EEF4FF] dark:bg-slate-800 text-[#0943FF] dark:text-[#60A5FA] flex items-center justify-center mx-auto">
                <Building2 className="w-6 h-6" />
              </div>
              <h2 className="text-lg font-semibold text-slate-900 dark:text-white">
                {t.superAdmin.noCenters}
              </h2>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={handleSeedDemo}
                  disabled={seeding}
                  className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold transition-colors"
                >
                  <Database className="w-4 h-4" />
                  <span>{t.superAdmin.seedDemoBtn}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
              {activeCenters.map((center) => {
                const centerAdmins = admins.filter((a) => a.centerId === center.id);
                const cStudents = students.filter((s) => s.centerId === center.id && s.archived !== true).length;
                const cTeachers = teachers.filter((tr) => tr.centerId === center.id && tr.archived !== true).length;
                const cGroups = groups.filter((g) => g.centerId === center.id && g.archived !== true).length;

                return (
                  <div
                    key={center.id}
                    className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] p-6 flex flex-col justify-between gap-5"
                  >
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          {center.logoUrl && (
                            <img
                              src={center.logoUrl}
                              alt={center.name}
                              className="w-10 h-10 rounded-xl object-contain border border-slate-200 dark:border-slate-700 bg-white shrink-0"
                            />
                          )}
                          <div className="space-y-0.5 min-w-0">
                            <h2 className="text-lg font-bold text-slate-900 dark:text-white truncate">
                              {center.name}
                            </h2>
                            <p className="text-xs text-slate-500 dark:text-slate-400 font-mono-tabular truncate">
                              ID: {center.id}
                            </p>
                          </div>
                        </div>
                        <span
                          className={`text-xs font-semibold shrink-0 ${
                            center.isActive
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {center.isActive ? t.common.active : t.common.inactive}
                        </span>
                      </div>

                      <div className="grid grid-cols-3 gap-2 text-center py-2 px-3 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-100 dark:border-slate-800">
                        <div>
                          <div className="text-sm font-bold font-mono-tabular text-slate-900 dark:text-white">
                            {cStudents}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t.superAdmin.studentsCount}
                          </div>
                        </div>
                        <div>
                          <div className="text-sm font-bold font-mono-tabular text-slate-900 dark:text-white">
                            {cTeachers}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t.superAdmin.teachersCount}
                          </div>
                        </div>
                        <div>
                          <div className="text-sm font-bold font-mono-tabular text-slate-900 dark:text-white">
                            {cGroups}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {t.superAdmin.groupsCount}
                          </div>
                        </div>
                      </div>

                      <div className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                        <span className="font-medium text-slate-800 dark:text-slate-200">
                          {t.superAdmin.coursesLabel}{' '}
                        </span>
                        {center.courses.join(' · ')}
                      </div>

                      <div className="pt-2 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400 space-y-1.5">
                        <div className="font-medium text-slate-700 dark:text-slate-300">
                          {t.superAdmin.adminsLabel} ({centerAdmins.length}):
                        </div>
                        {centerAdmins.length === 0 ? (
                          <div className="text-slate-400">{t.superAdmin.noAdminAssigned}</div>
                        ) : (
                          centerAdmins.map((adm) => (
                            <div key={adm.uid} className="flex items-center justify-between gap-2">
                              <span className="truncate">
                                {adm.fullName} · {adm.email}
                              </span>
                              {!adm.uid.startsWith('demo_') && !adm.uid.startsWith('pending_') && (
                                <button
                                  type="button"
                                  disabled={resettingUid === adm.uid}
                                  onClick={() => handleResetAdminTempPassword(adm)}
                                  title={t.admin.newTempPasswordBtn}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-medium text-[#0943FF] dark:text-[#60A5FA] shrink-0"
                                >
                                  <KeyRound className="w-3 h-3" />
                                  <span>{t.admin.newTempPasswordBtn}</span>
                                </button>
                              )}
                            </div>
                          ))
                        )}

                        {invites
                          .filter((inv) => inv.centerId === center.id && inv.role === 'admin')
                          .map((inv) => (
                            <div
                              key={inv.inviteCode}
                              className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[#0943FF] dark:text-[#60A5FA] font-mono-tabular"
                            >
                              <span className="inline-flex items-center gap-1 truncate">
                                <KeyRound className="w-3 h-3 shrink-0" />
                                <span>{inv.inviteCode} ({inv.targetEmail})</span>
                              </span>
                              <button
                                type="button"
                                onClick={() => handleDeleteInvite(inv.inviteCode)}
                                className="text-slate-400 hover:text-red-500 shrink-0"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => onEnterCenterAdmin(center)}
                        className="flex-1 min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-xs font-semibold transition-colors whitespace-nowrap"
                      >
                        <span>{t.superAdmin.manageCenter}</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setAdminModalError(null);
                          setAdminModalCenter(center);
                        }}
                        title={t.superAdmin.assignAdminTitle}
                        className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-medium"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleToggleCenterActive(center)}
                        title={center.isActive ? t.superAdmin.deactivateCenter : t.superAdmin.activateCenter}
                        className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
                      >
                        <Power className="w-4 h-4" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setArchiveConfirmCenter(center)}
                        title={t.superAdmin.softDeleteCenter}
                        className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-red-50 dark:hover:bg-red-950/40 text-slate-500 hover:text-red-600"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* TAB: HAMKOR SUPER AI */}
      {activeTab === 'super_ai' && <SuperAdminAiView currentUser={currentUser} />}

      {/* TAB: ARCHIVED CENTERS */}
      {activeTab === 'archive' && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] overflow-hidden">
          {archivedCenters.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              {t.superAdmin.archiveEmpty}
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {archivedCenters.map((center) => {
                const daysLeft = daysRemainingUntilPurge(center.deletedAt);
                return (
                  <div
                    key={center.id}
                    className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2.5">
                        <h3 className="text-base font-bold text-slate-900 dark:text-white">
                          {center.name}
                        </h3>
                        <span className="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 text-amber-800 dark:text-amber-300 text-[11px] font-mono-tabular font-semibold">
                          {daysLeft} {t.common.daysLeft}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 font-mono-tabular">
                        ID: {center.id} · {center.courses.join(', ')}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={exportingCenterId === center.id}
                        onClick={() => handleExportCenterArchive(center)}
                        className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-200"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                        <span>{t.superAdmin.exportBeforeDelete}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleRestoreCenter(center)}
                        className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                      >
                        <ArchiveRestore className="w-3.5 h-3.5" />
                        <span>{t.common.restore}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setPermDeleteCenter(center)}
                        className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>{t.common.permanentDelete}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB: AUDIT LOG */}
      {activeTab === 'audit' && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0F172A] overflow-hidden">
          {auditLogs.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              {t.admin.auditLogEmpty}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-900/40">
                    <th className="py-3 px-4 font-medium">{t.admin.auditActor}</th>
                    <th className="py-3 px-4 font-medium">{t.admin.auditAction}</th>
                    <th className="py-3 px-4 font-medium">{t.admin.auditTarget}</th>
                    <th className="py-3 px-4 font-medium">Center ID</th>
                    <th className="py-3 px-4 font-medium text-right">{t.admin.auditWhen}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {auditLogs.map((log) => (
                    <tr key={log.id}>
                      <td className="py-3 px-4 font-medium text-slate-900 dark:text-white">
                        {log.actorName}{' '}
                        <span className="text-[11px] text-slate-400">({log.actorRole})</span>
                      </td>
                      <td className="py-3 px-4 font-mono-tabular text-[#0943FF] dark:text-[#60A5FA] font-semibold">
                        {log.action}
                      </td>
                      <td className="py-3 px-4 text-slate-700 dark:text-slate-300">
                        [{log.entityType}] {log.entityName}
                        {log.details ? ` · ${log.details}` : ''}
                      </td>
                      <td className="py-3 px-4 font-mono-tabular text-slate-500">
                        {log.centerId}
                      </td>
                      <td className="py-3 px-4 text-right font-mono-tabular text-slate-500">
                        {formatAuditTime(log.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Modal: Create Center & Admin */}
      {showCreateCenter && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 p-6 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between gap-4">
              <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                {t.superAdmin.createCenterModalTitle}
              </h3>
              <button
                type="button"
                disabled={savingCenter}
                onClick={() => setShowCreateCenter(false)}
                aria-label={t.common.close}
                className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-400"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateCenterAndAdmin} className="space-y-4">
              {centerModalError && (
                <div className="p-3 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                  <span>{centerModalError}</span>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t.superAdmin.centerNameLabel}
                </label>
                <input
                  type="text"
                  required
                  maxLength={BLUEPRINT_LIMITS.NAME_MAX}
                  value={centerName}
                  onChange={(e) => setCenterName(e.target.value)}
                  placeholder={t.superAdmin.centerNamePlaceholder}
                  className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t.superAdmin.coursesInputLabel}
                </label>
                <input
                  type="text"
                  required
                  value={coursesInput}
                  onChange={(e) => setCoursesInput(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t.superAdmin.centerLogoLabel}
                </label>
                <div className="flex items-center gap-3">
                  <label className="min-h-[38px] inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium cursor-pointer text-slate-700 dark:text-slate-300">
                    <ImagePlus className="w-4 h-4 text-[#0943FF]" />
                    <span>{t.superAdmin.uploadLogo}</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={handleLogoFileChange}
                      className="hidden"
                    />
                  </label>
                  {logoUrl && (
                    <>
                      <img
                        src={logoUrl}
                        alt="Logo preview"
                        className="w-10 h-10 rounded-lg object-contain border border-slate-200 bg-white"
                      />
                      <button
                        type="button"
                        onClick={() => setLogoUrl('')}
                        className="text-xs text-red-600 hover:underline"
                      >
                        {t.superAdmin.removeLogo}
                      </button>
                    </>
                  )}
                </div>
                <p className="text-[11px] text-slate-500">{t.superAdmin.centerLogoHint}</p>
              </div>

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-3">
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    {t.superAdmin.adminFullNameLabel}
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={BLUEPRINT_LIMITS.NAME_MAX}
                    value={newAdminFullName}
                    onChange={(e) => setNewAdminFullName(e.target.value)}
                    className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      {t.superAdmin.adminEmailLabel}
                    </label>
                    <input
                      type="email"
                      required
                      maxLength={BLUEPRINT_LIMITS.EMAIL_MAX}
                      value={newAdminEmail}
                      onChange={(e) => setNewAdminEmail(e.target.value)}
                      className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      {t.superAdmin.adminPhoneLabel}
                    </label>
                    <input
                      type="text"
                      maxLength={BLUEPRINT_LIMITS.PHONE_MAX}
                      value={newAdminPhone}
                      onChange={(e) => setNewAdminPhone(e.target.value)}
                      placeholder="+992 ..."
                      className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm font-mono-tabular text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-slate-500">{t.admin.emailAutoNote}</p>
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  disabled={savingCenter}
                  onClick={() => setShowCreateCenter(false)}
                  className="min-h-[42px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-700 dark:text-slate-300"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  disabled={savingCenter}
                  className="min-h-[42px] px-5 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold disabled:opacity-60"
                >
                  {savingCenter ? t.admin.saving : t.superAdmin.createCenterSubmit}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Assign Additional Admin */}
      {adminModalCenter && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 p-6 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                  {t.superAdmin.assignAdminTitle}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {adminModalCenter.name}
                </p>
              </div>
              <button
                type="button"
                disabled={savingAdmin}
                onClick={() => setAdminModalCenter(null)}
                aria-label={t.common.close}
                className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-400"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleAssignAdmin} className="space-y-4">
              {adminModalError && (
                <div className="p-3 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                  <span>{adminModalError}</span>
                </div>
              )}

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t.superAdmin.adminFullNameLabel}
                </label>
                <input
                  type="text"
                  required
                  maxLength={BLUEPRINT_LIMITS.NAME_MAX}
                  value={adminFullName}
                  onChange={(e) => setAdminFullName(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t.superAdmin.adminEmailLabel}
                </label>
                <input
                  type="email"
                  required
                  maxLength={BLUEPRINT_LIMITS.EMAIL_MAX}
                  value={adminEmail}
                  onChange={(e) => setAdminEmail(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t.superAdmin.adminPhoneLabel}
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.PHONE_MAX}
                  value={adminPhone}
                  onChange={(e) => setAdminPhone(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm font-mono-tabular text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                  Firebase UID ({t.common.optional})
                </label>
                <input
                  type="text"
                  value={adminUidInput}
                  onChange={(e) => setAdminUidInput(e.target.value)}
                  className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm font-mono-tabular text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  disabled={savingAdmin}
                  onClick={() => setAdminModalCenter(null)}
                  className="min-h-[42px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-sm font-medium text-slate-700 dark:text-slate-300"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  disabled={savingAdmin}
                  className="min-h-[42px] px-5 py-2 rounded-xl bg-[#0943FF] hover:bg-[#0132AB] text-white text-sm font-semibold disabled:opacity-60"
                >
                  {savingAdmin ? t.admin.saving : t.common.save}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Setup 2FA TOTP */}
      {showMfaModal && auth.currentUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg max-h-[92vh] overflow-y-auto relative">
            <button
              type="button"
              onClick={() => setShowMfaModal(false)}
              className="absolute right-4 top-4 z-10 min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg bg-white/90 dark:bg-slate-800 text-slate-500"
            >
              <X className="w-5 h-5" />
            </button>
            <SuperAdminTotpEnrollView
              firebaseUser={auth.currentUser}
              onEnrolled={() => {
                setMfaEnrolled(true);
                setShowMfaModal(false);
              }}
            />
          </div>
        </div>
      )}

      {/* One-time Temp Password Modal */}
      {tempPwdModal && (
        <TempPasswordModal
          isOpen={true}
          fullName={tempPwdModal.fullName}
          email={tempPwdModal.email}
          tempPassword={tempPwdModal.tempPassword}
          onClose={() => setTempPwdModal(null)}
        />
      )}

      {/* Confirm Archive Center */}
      {archiveConfirmCenter && (
        <ConfirmArchiveModal
          isOpen={true}
          title={t.superAdmin.deleteCenterConfirmTitle}
          description={t.superAdmin.deleteCenterConfirmDesc}
          entityName={archiveConfirmCenter.name}
          requiredExactText={archiveConfirmCenter.name}
          confirmLabel={t.superAdmin.softDeleteCenter}
          busy={busyConfirm}
          onCancel={() => setArchiveConfirmCenter(null)}
          onConfirm={handleSoftDeleteCenter}
        />
      )}

      {/* Confirm Permanent Delete Center */}
      {permDeleteCenter && (
        <ConfirmArchiveModal
          isOpen={true}
          title={t.superAdmin.permanentDeleteCenter}
          description={t.superAdmin.deleteCenterConfirmDesc}
          entityName={permDeleteCenter.name}
          requiredExactText={permDeleteCenter.name}
          confirmLabel={t.common.permanentDelete}
          dangerPermanent={true}
          busy={busyConfirm}
          onCancel={() => setPermDeleteCenter(null)}
          onConfirm={handlePermanentDeleteCenter}
        />
      )}
    </div>
  );
}
