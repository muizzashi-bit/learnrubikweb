import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Wallet,
  ArrowUpRight,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Copy,
  RefreshCw,
  Building2,
} from 'lucide-react';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  onSnapshot,
  query,
  serverTimestamp,
  where,
  limit,
  writeBatch,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { useApp } from '../context/AppContext';
import { MembershipPlanData } from '../data/curriculum3x3';
import { formatVietnamDateTime, formatVnd, getAuthoritativeNowMs, getDaysRemaining } from '../lib/vietnamTime';
import { NavRoute } from './LandingPage';

export function PricingMembershipPage({ onNavigate }: { onNavigate: (r: NavRoute) => void }) {
  const {
    firebaseUser,
    isFirebaseAdmin,
    plans,
    wallet,
    activeMembership,
    isMembershipExpired,
    serverTimeNowMs,
    userProfile,
  } = useApp();
  const [confirmPlan, setConfirmPlan] = useState<MembershipPlanData | null>(null);
  const [adminDurationDays, setAdminDurationDays] = useState<number>(30);
  const [purchasing, setPurchasing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);

  const handleConfirmPurchase = async () => {
    if (!confirmPlan || !firebaseUser) return;

    if (!isFirebaseAdmin) {
      const currentBalance = wallet?.balance ?? 0;
      if (currentBalance < confirmPlan.priceVnd) {
        setConfirmPlan(null);
        onNavigate('wallet');
        return;
      }
    }

    setPurchasing(true);
    setFeedback(null);
    try {
      const uid = firebaseUser.uid;
      const [memSnap, profSnap, planSnap] = await Promise.all([
        getDoc(doc(db, 'memberships', uid)),
        getDoc(doc(db, 'userProfiles', uid)),
        getDoc(doc(db, 'membershipPlans', confirmPlan.id)).catch(() => null),
      ]);

      const authoritativePlan: MembershipPlanData =
        planSnap && planSnap.exists()
          ? ({ ...confirmPlan, ...(planSnap.data() as Partial<MembershipPlanData>) } as MembershipPlanData)
          : confirmPlan;

      // Sync exact Firestore request.time so client/container clock skew can never fail startDateMs validation
      let nowMs = Math.round(getAuthoritativeNowMs());
      if (profSnap.exists()) {
        try {
          await updateDoc(doc(db, 'userProfiles', uid), { updatedAt: serverTimestamp() });
          const syncedProf = await getDocFromServer(doc(db, 'userProfiles', uid));
          const tsMs = syncedProf.data()?.updatedAt?.toMillis?.();
          if (typeof tsMs === 'number' && Number.isFinite(tsMs) && tsMs > 0) {
            nowMs = Math.round(tsMs);
          }
        } catch {
          // Keep fallback clock if server timestamp sync is skipped
        }
      }

      const profData = profSnap.exists() ? profSnap.data() : null;
      const canSyncProfile = Boolean(
        profData &&
        typeof profData.uid === 'string' &&
        typeof profData.username === 'string' &&
        typeof profData.displayName === 'string' &&
        typeof profData.totalSolves === 'number' &&
        typeof profData.joinedAtMs === 'number' &&
        profData.joinedAtMs > 0
      );

      const batch = writeBatch(db);

      if (isFirebaseAdmin) {
        const chosenDays = Math.max(1, Math.min(3650, Math.round(Number(adminDurationDays) || authoritativePlan.durationDays || 30)));
        const durationMs = chosenDays * 86400000;
        const startDateMs = nowMs;
        const endDateMs = startDateMs + durationMs;

        if (memSnap.exists() && memSnap.data()?.createdAt) {
          batch.update(doc(db, 'memberships', uid), {
            planId: authoritativePlan.id,
            planCode: authoritativePlan.code,
            planName: authoritativePlan.name,
            tierLevel: authoritativePlan.tierLevel,
            priceVnd: 0,
            startDateMs,
            endDateMs,
            status: 'ACTIVE',
            grantedByAdmin: true,
            grantedByName: 'Admin',
            grantReason: 'Admin tự chọn gói (0 VNĐ)',
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(doc(db, 'memberships', uid), {
            id: uid,
            userId: uid,
            planId: authoritativePlan.id,
            planCode: authoritativePlan.code,
            planName: authoritativePlan.name,
            tierLevel: authoritativePlan.tierLevel,
            priceVnd: 0,
            startDateMs,
            endDateMs,
            status: 'ACTIVE',
            grantedByAdmin: true,
            grantedByName: 'Admin',
            grantReason: 'Admin tự chọn gói (0 VNĐ)',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        if (canSyncProfile) {
          batch.update(doc(db, 'userProfiles', uid), {
            currentPlanId: authoritativePlan.id,
            currentPlanName: authoritativePlan.name,
            membershipEndMs: endDateMs,
            updatedAt: serverTimestamp(),
          });
        }

        await batch.commit();
        setConfirmPlan(null);
        setFeedback({
          type: 'ok',
          msg: `Admin đã kích hoạt miễn phí gói ${authoritativePlan.name} (${chosenDays} ngày)! Hạn đến ${formatVietnamDateTime(endDateMs)}.`,
        });
        return;
      }

      if (!authoritativePlan.isActive) {
        setFeedback({ type: 'err', msg: 'Gói thành viên này hiện đang tạm ngưng mở bán.' });
        return;
      }

      const walSnap = await getDoc(doc(db, 'walletBalances', uid));
      if (!walSnap.exists()) {
        setConfirmPlan(null);
        onNavigate('wallet');
        return;
      }

      const walData = walSnap.data();
      const currentBalance = Number(walData.balance ?? 0);
      const currentSpent = Number(walData.totalSpent ?? 0);
      if (currentBalance < authoritativePlan.priceVnd) {
        setConfirmPlan(null);
        onNavigate('wallet');
        return;
      }

      const txId = `tx_${uid.slice(0, 8)}_${Math.floor(Date.now())}_${Math.random().toString(36).slice(2, 6)}`;
      const durationDays = Math.round(Number(authoritativePlan.durationDays) || 30);
      const durationMs = durationDays * 86400000;
      const existingMem = memSnap.exists() ? memSnap.data() : null;

      // Determine renewal vs fresh purchase
      const isSamePlanRenewal = Boolean(
        existingMem &&
        existingMem.status === 'ACTIVE' &&
        Number(existingMem.endDateMs) > nowMs &&
        existingMem.planId === authoritativePlan.id
      );

      const startDateMs = nowMs;
      const endDateMs = isSamePlanRenewal && existingMem
        ? Number(existingMem.endDateMs) + durationMs
        : startDateMs + durationMs;

      const nextBalance = currentBalance - authoritativePlan.priceVnd;
      const nextSpent = currentSpent + authoritativePlan.priceVnd;

      // 1. Deduct wallet balance
      batch.update(doc(db, 'walletBalances', uid), {
        balance: nextBalance,
        totalSpent: nextSpent,
        updatedAt: serverTimestamp(),
      });

      // 2. Create immutable PURCHASE wallet transaction
      batch.set(doc(db, 'walletTransactions', txId), {
        id: txId,
        userId: uid,
        type: 'PURCHASE',
        amount: authoritativePlan.priceVnd,
        balanceAfter: nextBalance,
        description: `${isSamePlanRenewal ? 'Gia hạn' : 'Đăng ký'} gói ${authoritativePlan.name} (${durationDays} ngày)`.slice(0, 240),
        referenceCode: txId.toUpperCase().slice(0, 64),
        planId: authoritativePlan.id,
        createdAt: serverTimestamp(),
      });

      // 3. Activate or renew canonical membership
      if (memSnap.exists()) {
        batch.update(doc(db, 'memberships', uid), {
          planId: authoritativePlan.id,
          planCode: authoritativePlan.code,
          planName: authoritativePlan.name,
          tierLevel: authoritativePlan.tierLevel,
          priceVnd: authoritativePlan.priceVnd,
          startDateMs,
          endDateMs,
          status: 'ACTIVE',
          grantedByAdmin: false,
          walletTxId: txId,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(doc(db, 'memberships', uid), {
          id: uid,
          userId: uid,
          planId: authoritativePlan.id,
          planCode: authoritativePlan.code,
          planName: authoritativePlan.name,
          tierLevel: authoritativePlan.tierLevel,
          priceVnd: authoritativePlan.priceVnd,
          startDateMs,
          endDateMs,
          status: 'ACTIVE',
          grantedByAdmin: false,
          walletTxId: txId,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      // 4. Sync summary onto public userProfile
      if (canSyncProfile) {
        batch.update(doc(db, 'userProfiles', uid), {
          currentPlanId: authoritativePlan.id,
          currentPlanName: authoritativePlan.name,
          membershipEndMs: endDateMs,
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();
      setConfirmPlan(null);
      setFeedback({
        type: 'ok',
        msg: `Kích hoạt thành công gói ${authoritativePlan.name}! Hạn sử dụng đến ${formatVietnamDateTime(endDateMs)}.`,
      });
    } catch (err: unknown) {
      console.error('Membership purchase error:', err);
      const msg = err instanceof Error ? err.message : 'Giao dịch thất bại.';
      if (msg.includes('Missing or insufficient permissions')) {
        setFeedback({
          type: 'err',
          msg: `Không thể hoàn tất kích hoạt gói (${msg}). Nếu bạn đang dùng tài khoản Admin cục bộ (GIAMDOC), vui lòng liên kết thêm Email Admin ở mục Quản trị hoặc kiểm tra lại trạng thái tài khoản.`,
        });
      } else {
        setFeedback({ type: 'err', msg });
      }
    } finally {
      setPurchasing(false);
    }
  };

  const daysLeft = activeMembership ? getDaysRemaining(activeMembership.endDateMs, serverTimeNowMs) : 0;

  return (
    <div className="max-w-7xl mx-auto py-12 px-4 sm:px-6 space-y-10">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-2 max-w-2xl">
          <h1 className="font-display text-3xl sm:text-4xl font-bold text-slate-900">
            Bảng giá gói thành viên Rubik 3x3
          </h1>
          <p className="text-sm text-slate-600">
            Mỗi gói có thời hạn mặc định 1 tháng (30 ngày), tính bằng VNĐ. Không tự động trừ tiền gia hạn khi chưa được bạn xác nhận.
          </p>
        </div>

        {firebaseUser && (
          <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 flex items-center gap-4 text-xs shadow-xs">
            <div>
              <span className="text-slate-500 block">
                {isFirebaseAdmin ? 'Số dư ví Admin' : 'Số dư ví hiện tại'}
              </span>
              <span className="font-mono text-base font-bold text-emerald-700 tabular-nums">
                {isFirebaseAdmin ? 'Vô hạn (∞ VNĐ)' : formatVnd(wallet?.balance ?? 0)}
              </span>
            </div>
            {isFirebaseAdmin ? (
              <span className="px-3 py-1.5 rounded-lg bg-violet-50 border border-violet-200 font-semibold text-violet-700">
                Admin tự chọn mọi gói
              </span>
            ) : (
              <button
                onClick={() => onNavigate('wallet')}
                className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 font-semibold text-white cursor-pointer"
              >
                Nạp tiền
              </button>
            )}
          </div>
        )}
      </div>

      {activeMembership && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 flex flex-wrap items-center justify-between gap-4 text-xs shadow-xs">
          <div className="flex items-center gap-3 text-slate-600">
            <Clock className="w-4 h-4 text-violet-600" />
            <span>
              Gói của bạn: <strong className="text-slate-900">{activeMembership.planName}</strong> · Bắt đầu:{' '}
              <span className="font-mono">{formatVietnamDateTime(activeMembership.startDateMs)}</span> · Hết hạn:{' '}
              <span className="font-mono">{formatVietnamDateTime(activeMembership.endDateMs)}</span>
            </span>
          </div>
          <span className={isMembershipExpired ? 'text-rose-600 font-semibold' : 'text-emerald-700 font-semibold'}>
            {isMembershipExpired ? 'Đã hết hạn' : `Đang hoạt động · Còn ${daysLeft} ngày`}
          </span>
        </div>
      )}

      {feedback && (
        <div
          className={`rounded-xl border p-4 text-sm flex items-start gap-2.5 ${
            feedback.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-rose-200 bg-rose-50 text-rose-900'
          }`}
        >
          {feedback.type === 'ok' ? <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" /> : <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />}
          <span>{feedback.msg}</span>
        </div>
      )}

      {/* Plans Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-6">
        {plans
          .filter((p) => p.isActive)
          .map((plan) => {
            const isCurrent = activeMembership?.planId === plan.id && !isMembershipExpired;
            const insufficient = !isFirebaseAdmin && Boolean(firebaseUser) && (wallet?.balance ?? 0) < plan.priceVnd;
            return (
              <div
                key={plan.id}
                className={`rounded-2xl border bg-white p-6 flex flex-col justify-between space-y-6 shadow-xs ${
                  plan.tierLevel === 3 ? 'border-violet-400 ring-1 ring-violet-100' : 'border-slate-200'
                }`}
              >
                <div className="space-y-4">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-display text-lg font-bold text-slate-900">{plan.name}</span>
                    <span className="text-slate-500">{plan.durationDays} ngày</span>
                  </div>
                  <div className="font-mono text-2xl font-bold text-violet-700 tabular-nums">
                    {isFirebaseAdmin ? 'Miễn phí (Admin)' : formatVnd(plan.priceVnd)}
                  </div>
                  <p className="text-xs text-slate-600 leading-relaxed min-h-[2.5rem]">{plan.subtitle}</p>

                  <ul className="space-y-2.5 pt-4 border-t border-slate-100">
                    {plan.benefits.map((b, idx) => (
                      <li key={idx} className="text-xs text-slate-700 flex items-start gap-2 leading-relaxed">
                        <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                        <span>{b}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <button
                  onClick={() => {
                    if (!firebaseUser) {
                      onNavigate('login');
                      return;
                    }
                    if (insufficient) {
                      onNavigate('wallet');
                      return;
                    }
                    setAdminDurationDays(plan.durationDays || 30);
                    setConfirmPlan(plan);
                  }}
                  className={`w-full py-2.5 px-4 rounded-xl text-xs font-semibold transition-colors cursor-pointer ${
                    isCurrent
                      ? 'bg-emerald-50 border border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                      : insufficient
                      ? 'bg-amber-50 border border-amber-200 text-amber-900 hover:bg-amber-100'
                      : 'bg-violet-600 hover:bg-violet-700 text-white'
                  }`}
                >
                  {!firebaseUser
                    ? 'Đăng nhập để mua gói'
                    : isFirebaseAdmin
                    ? isCurrent
                      ? `Đang dùng · Gia hạn/Đổi lại (0 VNĐ)`
                      : `Chọn gói ${plan.name} (0 VNĐ)`
                    : isCurrent
                    ? `Gia hạn thêm ${plan.durationDays} ngày`
                    : insufficient
                    ? 'Không đủ số dư — Nạp tiền ngay'
                    : `Mua gói ${plan.name}`}
                </button>
              </div>
            );
          })}
      </div>

      {/* Purchase Confirmation Modal */}
      {confirmPlan && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-2xl border border-slate-200 bg-white p-6 space-y-5 shadow-xl">
            <h3 className="font-display text-xl font-bold text-slate-900">
              {isFirebaseAdmin ? 'Kích hoạt gói với đặc quyền Admin' : 'Xác nhận thanh toán bằng ví'}
            </h3>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-2.5 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500">Gói thành viên</span>
                <span className="font-semibold text-slate-900">{confirmPlan.name}</span>
              </div>
              {isFirebaseAdmin ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-500">Thời hạn tùy chọn (ngày)</span>
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={adminDurationDays}
                    onChange={(e) => setAdminDurationDays(Number(e.target.value) || 30)}
                    className="w-24 px-2.5 py-1 rounded-lg bg-white border border-slate-200 font-mono text-right text-slate-900 focus:outline-none focus:border-violet-500"
                  />
                </div>
              ) : (
                <div className="flex justify-between">
                  <span className="text-slate-500">Thời hạn</span>
                  <span className="font-mono text-slate-900">{confirmPlan.durationDays} ngày</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-slate-500">Giá thanh toán</span>
                <span className="font-mono font-bold text-violet-700">
                  {isFirebaseAdmin ? '0 VNĐ (Miễn phí Admin)' : formatVnd(confirmPlan.priceVnd)}
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t border-slate-200">
                <span className="text-slate-500">Số dư ví sau giao dịch</span>
                <span className="font-mono font-bold text-emerald-700">
                  {isFirebaseAdmin ? 'Vô hạn (∞ VNĐ)' : formatVnd((wallet?.balance ?? 0) - confirmPlan.priceVnd)}
                </span>
              </div>
            </div>
            {feedback && feedback.type === 'err' && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span>{feedback.msg}</span>
              </div>
            )}
            <div className="flex gap-3">
              <button
                onClick={() => setConfirmPlan(null)}
                disabled={purchasing}
                className="flex-1 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Hủy
              </button>
              <button
                onClick={() => void handleConfirmPurchase()}
                disabled={purchasing}
                className="flex-1 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white cursor-pointer"
              >
                {purchasing ? 'Đang xử lý...' : isFirebaseAdmin ? 'Kích hoạt gói ngay' : 'Xác nhận trừ tiền'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface WalletTxDoc {
  id: string;
  userId: string;
  type: 'DEPOSIT' | 'PURCHASE' | 'ADMIN_CREDIT' | 'ADMIN_DEBIT' | 'ADMIN_ADJUST';
  amount: number;
  balanceAfter: number;
  description: string;
  referenceCode?: string;
  createdAt?: { toMillis?: () => number };
}

interface PaymentReqDoc {
  id: string;
  userId: string;
  amount: number;
  transactionCode: string;
  transferContent: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewNote?: string;
  createdAt?: { toMillis?: () => number };
}

export function WalletPage({
  onNavigate,
  initialTab = 'wallet',
}: {
  onNavigate: (r: NavRoute) => void;
  initialTab?: 'wallet' | 'transactions';
}) {
  const { firebaseUser, isFirebaseAdmin, userProfile, wallet, bankSettings } = useApp();
  const [tab, setTab] = useState<'wallet' | 'transactions'>(initialTab);
  const [amountInput, setAmountInput] = useState<string>('500000');
  const [txCode, setTxCode] = useState<string>('');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [step, setStep] = useState<'input' | 'transfer'>('input');
  const [submitting, setSubmitting] = useState(false);
  const [copiedField, setCopiedField] = useState<'acc' | 'content' | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [transactions, setTransactions] = useState<WalletTxDoc[]>([]);
  const [paymentRequests, setPaymentRequests] = useState<PaymentReqDoc[]>([]);

  const handleCopyText = async (value: string, field: 'acc' | 'content') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 2000);
    } catch {
      // Ignore clipboard errors in restricted iframes
    }
  };

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (!firebaseUser) return;
    const uid = firebaseUser.uid;

    const unsubTx = onSnapshot(
      query(collection(db, 'walletTransactions'), where('userId', '==', uid), limit(60)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as WalletTxDoc);
        list.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        setTransactions(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'walletTransactions')
    );

    const unsubReq = onSnapshot(
      query(collection(db, 'paymentRequests'), where('userId', '==', uid), limit(40)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as PaymentReqDoc);
        list.sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
        setPaymentRequests(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'paymentRequests')
    );

    return () => {
      unsubTx();
      unsubReq();
    };
  }, [firebaseUser]);

  const numericAmount = Math.max(0, Math.round(Number(amountInput) || 0));
  const transferContent = `${bankSettings.transferPrefix} ${txCode}`;

  const handleGenerateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    if (numericAmount < 10000 || numericAmount > 100000000) {
      setFeedback({ type: 'err', msg: 'Số tiền nạp tối thiểu 10.000 VNĐ và tối đa 100.000.000 VNĐ.' });
      return;
    }
    const randomPart = Math.random().toString(36).substring(2, 7).toUpperCase();
    const code = `PR${Date.now().toString().slice(-6)}${randomPart}`;
    setTxCode(code);

    const qrPayload = `BANK:${bankSettings.bankName}|ACC:${bankSettings.accountNumber}|HOLDER:${bankSettings.accountHolder}|AMOUNT:${numericAmount}|CONTENT:${bankSettings.transferPrefix} ${code}`;
    try {
      const url = await QRCode.toDataURL(qrPayload, { width: 220, margin: 1 });
      setQrDataUrl(url);
    } catch {
      setQrDataUrl('');
    }
    setStep('transfer');
  };

  const handleConfirmTransfer = async () => {
    if (!firebaseUser || !txCode) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const reqId = `pay_${firebaseUser.uid.slice(0, 8)}_${Date.now()}`;
      const safeUsername = (userProfile?.username || firebaseUser.email || 'user').trim().slice(0, 64) || 'user';
      const safeContent = (transferContent || `PHUCRUBIK ${txCode}`).trim().slice(0, 128);
      const safeBankName = (bankSettings.bankName || 'MB Bank').trim().slice(0, 100);
      const safeAccNum = (bankSettings.accountNumber || '').trim().slice(0, 64);

      await setDoc(doc(db, 'paymentRequests', reqId), {
        id: reqId,
        userId: firebaseUser.uid,
        username: safeUsername,
        amount: numericAmount,
        transactionCode: txCode,
        transferContent: safeContent,
        ...(safeBankName ? { bankName: safeBankName } : {}),
        ...(safeAccNum ? { accountNumber: safeAccNum } : {}),
        status: 'PENDING',
        userConfirmedTransfer: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      setStep('input');
      setTxCode('');
      setFeedback({
        type: 'ok',
        msg: 'Yêu cầu nạp tiền đã chuyển sang trạng thái CHỜ DUYỆT. Admin sẽ kiểm tra sao kê và cộng tiền vào ví cho bạn.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không thể gửi yêu cầu nạp tiền.';
      setFeedback({
        type: 'err',
        msg: msg.includes('Missing or insufficient permissions')
          ? 'Không đủ quyền gửi yêu cầu nạp tiền. Vui lòng thử đăng xuất rồi đăng nhập lại.'
          : `Gửi yêu cầu nạp tiền thất bại: ${msg}`,
      });
    } finally {
      setSubmitting(false);
    }
  };

  if (!firebaseUser) {
    return (
      <div className="max-w-xl mx-auto py-16 px-4 text-center space-y-4">
        <h2 className="font-display text-2xl font-bold text-slate-900">Ví điện tử PHUCRUBIKWEB</h2>
        <p className="text-sm text-slate-600">Vui lòng đăng nhập để xem số dư ví và nạp tiền.</p>
        <button
          onClick={() => onNavigate('login')}
          className="px-6 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-sm font-semibold text-white cursor-pointer"
        >
          Đăng nhập ngay
        </button>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto py-10 px-4 sm:px-6 space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl font-bold text-slate-900">Ví điện tử & Giao dịch</h1>
          <p className="text-xs text-slate-500 mt-1">
            Nạp tiền chuyển khoản an toàn · Chỉ cộng số dư sau khi Admin đối soát và duyệt giao dịch.
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-xl bg-white border border-slate-200 shadow-xs">
          <button
            onClick={() => setTab('wallet')}
            className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
              tab === 'wallet' ? 'bg-violet-600 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Ví & Nạp tiền
          </button>
          <button
            onClick={() => setTab('transactions')}
            className={`px-4 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
              tab === 'transactions' ? 'bg-violet-600 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Lịch sử giao dịch
          </button>
        </div>
      </div>

      {/* Wallet KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="text-xs text-slate-500 flex items-center justify-between">
            <span>{isFirebaseAdmin ? 'Số dư Admin (Vô hạn)' : 'Số dư khả dụng'}</span>
            <Wallet className="w-4 h-4 text-emerald-600" />
          </div>
          <div className="font-mono text-2xl font-bold text-emerald-700 mt-2 tabular-nums">
            {isFirebaseAdmin ? 'Vô hạn (∞ VNĐ)' : formatVnd(wallet?.balance ?? 0)}
          </div>
          {isFirebaseAdmin && (
            <div className="text-[11px] text-violet-700 mt-1 font-medium">
              Đặc quyền Admin · Tự chọn mọi gói miễn phí tại Bảng giá
            </div>
          )}
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="text-xs text-slate-500">Tổng tiền đã nạp</div>
          <div className="font-mono text-2xl font-bold text-slate-900 mt-2 tabular-nums">
            {formatVnd(wallet?.totalDeposited ?? 0)}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-6 flex items-center justify-between shadow-xs">
          <div>
            <div className="text-xs text-slate-500">Tổng tiền đã sử dụng</div>
            <div className="font-mono text-2xl font-bold text-violet-700 mt-2 tabular-nums">
              {formatVnd(wallet?.totalSpent ?? 0)}
            </div>
          </div>
          <button
            onClick={() => onNavigate('pricing')}
            className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            Mua gói <ArrowUpRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`rounded-xl border p-4 text-sm flex items-start gap-2.5 ${
            feedback.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-rose-200 bg-rose-50 text-rose-900'
          }`}
        >
          {feedback.type === 'ok' ? <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" /> : <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0" />}
          <span>{feedback.msg}</span>
        </div>
      )}

      {tab === 'wallet' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Deposit Flow */}
          <div className="lg:col-span-7 rounded-2xl border border-slate-200 bg-white p-6 space-y-6 shadow-xs">
            <h2 className="font-display text-xl font-bold text-slate-900">Nạp tiền qua chuyển khoản ngân hàng</h2>

            {step === 'input' ? (
              <div className="space-y-6">
                <form onSubmit={(e) => void handleGenerateOrder(e)} className="space-y-5">
                  <div className="space-y-2">
                    <label className="text-xs font-medium text-slate-700">Nhập số tiền cần nạp (VNĐ)</label>
                    <input
                      type="number"
                      min={10000}
                      step={10000}
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      className="w-full px-4 py-3 rounded-xl bg-slate-50 border border-slate-200 text-lg font-mono font-bold text-slate-900 focus:outline-none focus:border-violet-500 focus:bg-white"
                    />
                    <div className="flex flex-wrap gap-2 pt-1">
                      {[200000, 500000, 1000000, 2000000].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setAmountInput(String(preset))}
                          className="px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:border-violet-300 text-xs font-mono text-slate-700 cursor-pointer"
                        >
                          {formatVnd(preset)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <button
                    type="submit"
                    className="w-full py-3 rounded-xl bg-violet-600 hover:bg-violet-700 text-sm font-semibold text-white transition-colors cursor-pointer"
                  >
                    Tạo mã giao dịch & Hiển thị mã QR thanh toán
                  </button>
                </form>

                {/* Always-visible Bank Transfer Information Table */}
                <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
                  <div className="px-4 py-3 border-b border-slate-200 bg-slate-100/70 flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                      <Building2 className="w-4 h-4 text-violet-600" />
                      Bảng thông tin chuyển khoản ngân hàng
                    </span>
                    <span className="text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-md">
                      Cập nhật trực tiếp
                    </span>
                  </div>
                  <table className="w-full text-left text-xs border-collapse">
                    <tbody className="divide-y divide-slate-200/80">
                      <tr>
                        <th className="py-2.5 px-4 font-medium text-slate-500 w-36 bg-white/60">Ngân hàng</th>
                        <td className="py-2.5 px-4 font-semibold text-slate-900 bg-white">{bankSettings.bankName}</td>
                      </tr>
                      <tr>
                        <th className="py-2.5 px-4 font-medium text-slate-500 bg-white/60">Chủ tài khoản</th>
                        <td className="py-2.5 px-4 font-semibold text-slate-900 bg-white">{bankSettings.accountHolder}</td>
                      </tr>
                      <tr>
                        <th className="py-2.5 px-4 font-medium text-slate-500 bg-white/60">Số tài khoản</th>
                        <td className="py-2.5 px-4 bg-white">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-sm font-bold text-sky-700">{bankSettings.accountNumber}</span>
                            <button
                              type="button"
                              onClick={() => void handleCopyText(bankSettings.accountNumber, 'acc')}
                              className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11px] font-medium text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                              {copiedField === 'acc' ? 'Đã chép' : 'Sao chép'}
                            </button>
                          </div>
                        </td>
                      </tr>
                      <tr>
                        <th className="py-2.5 px-4 font-medium text-slate-500 bg-white/60">Chi nhánh</th>
                        <td className="py-2.5 px-4 text-slate-700 bg-white">{bankSettings.branch || 'Toàn quốc'}</td>
                      </tr>
                      <tr>
                        <th className="py-2.5 px-4 font-medium text-slate-500 bg-white/60">Cú pháp nội dung</th>
                        <td className="py-2.5 px-4 font-mono font-semibold text-violet-700 bg-white">
                          {bankSettings.transferPrefix} [Mã giao dịch]
                        </td>
                      </tr>
                      <tr>
                        <th className="py-2.5 px-4 font-medium text-slate-500 bg-white/60 align-top">Lưu ý</th>
                        <td className="py-2.5 px-4 text-slate-600 leading-relaxed bg-white">{bankSettings.instructions}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-5 items-center rounded-xl border border-slate-200 bg-slate-50 p-5">
                  <div className="sm:col-span-5 flex flex-col items-center space-y-2">
                    {bankSettings.qrCodeUrl ? (
                      <img
                        src={bankSettings.qrCodeUrl}
                        alt="QR Chuyển khoản"
                        referrerPolicy="no-referrer"
                        className="w-44 h-44 rounded-lg bg-white border border-slate-200 p-2 object-contain"
                      />
                    ) : qrDataUrl ? (
                      <img src={qrDataUrl} alt="QR Chuyển khoản" className="w-44 h-44 rounded-lg bg-white border border-slate-200 p-2" />
                    ) : null}
                    <span className="text-[11px] text-slate-500">Quét mã QR để điền nhanh thông tin</span>
                  </div>

                  <div className="sm:col-span-7 rounded-xl border border-slate-200 bg-white overflow-hidden text-xs">
                    <table className="w-full text-left border-collapse">
                      <tbody className="divide-y divide-slate-200/80">
                        <tr>
                          <th className="py-2 px-3 font-medium text-slate-500 w-28 bg-slate-50/70">Ngân hàng</th>
                          <td className="py-2 px-3 font-semibold text-slate-900">{bankSettings.bankName}</td>
                        </tr>
                        <tr>
                          <th className="py-2 px-3 font-medium text-slate-500 bg-slate-50/70">Chủ TK</th>
                          <td className="py-2 px-3 font-semibold text-slate-900">{bankSettings.accountHolder}</td>
                        </tr>
                        <tr>
                          <th className="py-2 px-3 font-medium text-slate-500 bg-slate-50/70">Số TK</th>
                          <td className="py-2 px-3">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono text-sm font-bold text-sky-700">{bankSettings.accountNumber}</span>
                              <button
                                type="button"
                                onClick={() => void handleCopyText(bankSettings.accountNumber, 'acc')}
                                className="px-2 py-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-slate-100 text-[11px] text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                                title="Sao chép số tài khoản"
                              >
                                <Copy className="w-3 h-3" />
                                {copiedField === 'acc' ? 'Đã chép' : 'Chép'}
                              </button>
                            </div>
                          </td>
                        </tr>
                        <tr>
                          <th className="py-2 px-3 font-medium text-slate-500 bg-slate-50/70">Số tiền</th>
                          <td className="py-2 px-3 font-mono text-sm font-bold text-emerald-700">{formatVnd(numericAmount)}</td>
                        </tr>
                        <tr>
                          <th className="py-2 px-3 font-medium text-slate-500 bg-slate-50/70">Nội dung CK</th>
                          <td className="py-2 px-3 bg-violet-50/40">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-mono font-bold text-violet-700">{transferContent}</span>
                              <button
                                type="button"
                                onClick={() => void handleCopyText(transferContent, 'content')}
                                className="px-2 py-1 rounded-md border border-violet-200 bg-white hover:bg-violet-50 text-[11px] text-violet-700 inline-flex items-center gap-1 cursor-pointer shrink-0"
                                title="Sao chép nội dung"
                              >
                                <Copy className="w-3 h-3" />
                                {copiedField === 'content' ? 'Đã chép' : 'Chép'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>

                <p className="text-xs text-slate-600 leading-relaxed">{bankSettings.instructions}</p>

                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => setStep('input')}
                    className="px-4 py-2.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                  >
                    Đổi số tiền
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void handleConfirmTransfer()}
                    className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white cursor-pointer"
                  >
                    {submitting ? 'Đang gửi yêu cầu...' : 'Tôi đã chuyển khoản — Gửi xác nhận chờ duyệt'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Pending Payment Requests */}
          <div className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white p-6 space-y-4 shadow-xs">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-lg font-bold text-slate-900">Yêu cầu nạp tiền gần đây</h2>
              <RefreshCw className="w-4 h-4 text-slate-400" />
            </div>
            {paymentRequests.length === 0 ? (
              <p className="text-xs text-slate-500 py-8 text-center">Chưa có yêu cầu nạp tiền nào.</p>
            ) : (
              <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
                {paymentRequests.map((req) => (
                  <div key={req.id} className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-1.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold text-slate-900">{req.transactionCode}</span>
                      <span
                        className={`font-semibold ${
                          req.status === 'APPROVED'
                            ? 'text-emerald-700'
                            : req.status === 'REJECTED'
                            ? 'text-rose-600'
                            : 'text-amber-700'
                        }`}
                      >
                        {req.status === 'PENDING' ? 'CHỜ DUYỆT' : req.status === 'APPROVED' ? 'ĐÃ DUYỆT' : 'TỪ CHỐI'}
                      </span>
                    </div>
                    <div className="font-mono text-sm font-bold text-violet-700">{formatVnd(req.amount)}</div>
                    <div className="text-slate-600">
                      Nội dung: <span className="font-mono text-slate-800">{req.transferContent}</span>
                    </div>
                    <div className="text-slate-500 flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      <span>{formatVietnamDateTime(req.createdAt?.toMillis?.() || 0)}</span>
                    </div>
                    {req.reviewNote && <div className="text-slate-600 pt-1">Ghi chú Admin: {req.reviewNote}</div>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Full Transaction Ledger */
        <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-xs">
          <div className="p-5 border-b border-slate-200 flex items-center justify-between">
            <h2 className="font-display text-lg font-bold text-slate-900">Lịch sử giao dịch ví VNĐ</h2>
            <span className="text-xs text-slate-500 font-mono">{transactions.length} giao dịch</span>
          </div>
          {transactions.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">Chưa phát sinh giao dịch nào trong ví của bạn.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] text-slate-500 bg-slate-50">
                    <th className="py-3 px-4">Thời gian (UTC+7)</th>
                    <th className="py-3 px-4">Loại</th>
                    <th className="py-3 px-4">Mô tả</th>
                    <th className="py-3 px-4 text-right">Số tiền</th>
                    <th className="py-3 px-4 text-right">Số dư sau GD</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {transactions.map((tx) => {
                    const isPositive = tx.type === 'DEPOSIT' || tx.type === 'ADMIN_CREDIT';
                    return (
                      <tr key={tx.id} className="hover:bg-slate-50/80">
                        <td className="py-3 px-4 font-mono text-slate-500 whitespace-nowrap">
                          {formatVietnamDateTime(tx.createdAt?.toMillis?.() || 0)}
                        </td>
                        <td className="py-3 px-4 font-semibold text-slate-800 whitespace-nowrap">{tx.type}</td>
                        <td className="py-3 px-4 text-slate-600">{tx.description}</td>
                        <td
                          className={`py-3 px-4 text-right font-mono font-bold whitespace-nowrap ${
                            isPositive ? 'text-emerald-700' : 'text-rose-600'
                          }`}
                        >
                          {isPositive ? '+' : '-'}
                          {formatVnd(tx.amount)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-slate-900 whitespace-nowrap">
                          {formatVnd(tx.balanceAfter)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
