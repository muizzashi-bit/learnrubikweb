import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Trophy,
  Plus,
  Printer,
  FileDown,
  Users,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  Eye,
  X,
  Calendar,
  MapPin,
  Clock,
  Newspaper,
  UserPlus,
  Save,
} from 'lucide-react';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  limit,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { useApp } from '../context/AppContext';
import { computeTrimmedAverage, formatSolveTime, SolvePenalty } from '../lib/rubikEngine';
import { CompetitionPdfTicketData, generateCompetitionScoreSheetsPdf } from '../lib/pdfGenerator';
import {
  formatVietnamDate,
  formatVietnamDateTime,
  parseVietnamDatetimeLocalToMs,
  toVietnamDatetimeLocalValue,
} from '../lib/vietnamTime';
import { NavRoute } from './LandingPage';

interface CompetitionDoc {
  id: string;
  organizerId: string;
  name: string;
  eventDate: string;
  location: string;
  eventType: 'Rubik 3x3';
  chiefJudge: string;
  newsSummary?: string;
  registrationOpenMs?: number;
  registrationCloseMs?: number;
  status: 'UPCOMING' | 'ONGOING' | 'COMPLETED';
  participantCount: number;
}

interface ParticipantDoc {
  id: string;
  competitionId: string;
  organizerId: string;
  userId?: string;
  candidateCode: string;
  fullName: string;
  judgeName: string;
  roundName: string;
  solvesMs: (number | null)[];
  penalties: SolvePenalty[];
  bestSingleMs?: number | null;
  ao5Ms?: number | null;
  registeredAtMs?: number;
}

function parseTimeInput(raw: string): { ms: number | null; penalty: SolvePenalty } {
  const s = raw.trim().toUpperCase();
  if (!s) return { ms: null, penalty: 'OK' };
  if (s === 'DNF') return { ms: -1, penalty: 'DNF' };
  const hasPlus = s.endsWith('+');
  const numStr = hasPlus ? s.slice(0, -1) : s;
  const num = Number(numStr);
  if (!Number.isFinite(num) || num <= 0) return { ms: null, penalty: 'OK' };
  const baseMs = Math.round(num * 1000);
  return {
    ms: hasPlus ? baseMs + 2000 : baseMs,
    penalty: hasPlus ? '+2' : 'OK',
  };
}

function getRegistrationWindowState(
  comp: CompetitionDoc | null,
  nowMs: number
): {
  state: 'OPEN' | 'NOT_YET' | 'CLOSED';
  label: string;
  detail: string;
} {
  if (!comp) {
    return { state: 'CLOSED', label: 'Chưa có cuộc thi', detail: '' };
  }
  if (comp.status === 'COMPLETED') {
    return { state: 'CLOSED', label: 'Giải đấu đã kết thúc', detail: 'Cuộc thi đã hoàn thành.' };
  }
  const openMs = Number(comp.registrationOpenMs || 0);
  const closeMs = Number(comp.registrationCloseMs || 0);
  if (openMs > 0 && nowMs < openMs) {
    return {
      state: 'NOT_YET',
      label: 'Chưa mở đăng ký',
      detail: `Mở đăng ký lúc ${formatVietnamDateTime(openMs)} (UTC+7)`,
    };
  }
  if (closeMs > 0 && nowMs > closeMs) {
    return {
      state: 'CLOSED',
      label: 'Đã đóng đăng ký',
      detail: `Đã đóng lúc ${formatVietnamDateTime(closeMs)} (UTC+7)`,
    };
  }
  if (closeMs > 0) {
    return {
      state: 'OPEN',
      label: 'Đang mở đăng ký',
      detail: `Hạn chót: ${formatVietnamDateTime(closeMs)} (UTC+7)`,
    };
  }
  return {
    state: 'OPEN',
    label: 'Đang mở đăng ký',
    detail: 'Đang tiếp nhận thí sinh đăng ký trực tuyến',
  };
}

export function CompetitionPage({ onNavigate }: { onNavigate: (r: NavRoute) => void }) {
  const { firebaseUser, userProfile, isFirebaseAdmin, serverTimeNowMs } = useApp();

  const [competitions, setCompetitions] = useState<CompetitionDoc[]>([]);
  const [selectedCompId, setSelectedCompId] = useState<string>('');
  const [participants, setParticipants] = useState<ParticipantDoc[]>([]);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null);
  const [previewPageIdx, setPreviewPageIdx] = useState<number>(0);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const printIframeRef = useRef<HTMLIFrameElement | null>(null);

  // Admin: Create competition form
  const [compName, setCompName] = useState('Giải Vô Địch Rubik 3x3 PHUCRUBIKWEB Open');
  const [compDate, setCompDate] = useState('15/12/2026');
  const [compLocation, setCompLocation] = useState('TP. Hồ Chí Minh');
  const [chiefJudge, setChiefJudge] = useState('Nguyễn Hoàng Phúc');
  const [newsSummary, setNewsSummary] = useState(
    'Giải đấu Rubik 3x3 chính thức áp dụng luật WCA, thi đấu 5 lượt tính Best Single và Average of 5 (Ao5). Thí sinh vui lòng đăng ký đúng khung giờ quy định để được xếp Số báo danh.'
  );
  const [regOpenInput, setRegOpenInput] = useState<string>(() =>
    toVietnamDatetimeLocalValue(Date.now())
  );
  const [regCloseInput, setRegCloseInput] = useState<string>(() =>
    toVietnamDatetimeLocalValue(Date.now() + 7 * 86400000)
  );

  // Admin: Edit selected competition schedule & news
  const [editNewsSummary, setEditNewsSummary] = useState('');
  const [editRegOpenInput, setEditRegOpenInput] = useState('');
  const [editRegCloseInput, setEditRegCloseInput] = useState('');
  const [editStatus, setEditStatus] = useState<'UPCOMING' | 'ONGOING' | 'COMPLETED'>('UPCOMING');
  const [savingComp, setSavingComp] = useState(false);

  // Admin: Add participant form
  const [candidateCode, setCandidateCode] = useState('SBD-001');
  const [fullName, setFullName] = useState('');
  const [judgeName, setJudgeName] = useState('Giám khảo Bàn 1');
  const [solveInputs, setSolveInputs] = useState<string[]>(['', '', '', '', '']);

  // Regular user: Self-registration & Practice Demo Sheet name
  const [regFullName, setRegFullName] = useState('');
  const [regSubmitting, setRegSubmitting] = useState(false);
  const [demoPlayerName, setDemoPlayerName] = useState('');

  useEffect(() => {
    const defaultName =
      userProfile?.displayName || firebaseUser?.displayName || userProfile?.username || '';
    if (defaultName && !regFullName) {
      setRegFullName(defaultName);
    }
    if (defaultName && !demoPlayerName) {
      setDemoPlayerName(defaultName);
    }
  }, [userProfile, firebaseUser, regFullName, demoPlayerName]);

  // Listen to all competitions (public competition news for users, full management for Admin)
  useEffect(() => {
    const unsub = onSnapshot(
      query(collection(db, 'competitions'), where('eventType', '==', 'Rubik 3x3'), limit(50)),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as CompetitionDoc);
        const orderRank = { ONGOING: 0, UPCOMING: 1, COMPLETED: 2 };
        list.sort((a, b) => (orderRank[a.status] ?? 9) - (orderRank[b.status] ?? 9));
        setCompetitions(list);
        if (list.length > 0 && (!selectedCompId || !list.some((c) => c.id === selectedCompId))) {
          setSelectedCompId(list[0].id);
        }
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'competitions')
    );
    return unsub;
  }, [selectedCompId]);

  // Listen to participants for selected competition
  useEffect(() => {
    if (!selectedCompId) {
      setParticipants([]);
      return;
    }
    const unsub = onSnapshot(
      query(
        collection(db, 'competitionParticipants'),
        where('competitionId', '==', selectedCompId),
        limit(300)
      ),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as ParticipantDoc);
        list.sort((a, b) => a.candidateCode.localeCompare(b.candidateCode));
        setParticipants(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'competitionParticipants')
    );
    return unsub;
  }, [selectedCompId]);

  const activeComp = useMemo(
    () => competitions.find((c) => c.id === selectedCompId) || null,
    [competitions, selectedCompId]
  );

  // Sync Admin edit fields when activeComp changes
  useEffect(() => {
    if (!activeComp) return;
    setEditNewsSummary(activeComp.newsSummary || '');
    setEditRegOpenInput(
      activeComp.registrationOpenMs ? toVietnamDatetimeLocalValue(activeComp.registrationOpenMs) : ''
    );
    setEditRegCloseInput(
      activeComp.registrationCloseMs ? toVietnamDatetimeLocalValue(activeComp.registrationCloseMs) : ''
    );
    setEditStatus(activeComp.status);
  }, [activeComp]);

  const myRegistration = useMemo(() => {
    if (!firebaseUser) return null;
    return participants.find((p) => p.userId === firebaseUser.uid) || null;
  }, [participants, firebaseUser]);

  const regStatus = useMemo(
    () => getRegistrationWindowState(activeComp, serverTimeNowMs),
    [activeComp, serverTimeNowMs]
  );

  // Admin: Create competition with registration time window
  const handleCreateCompetition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !isFirebaseAdmin) return;
    setFeedback(null);

    const openMs = parseVietnamDatetimeLocalToMs(regOpenInput);
    const closeMs = parseVietnamDatetimeLocalToMs(regCloseInput);
    if (openMs > 0 && closeMs > 0 && closeMs < openMs) {
      setFeedback({
        type: 'err',
        msg: 'Giờ đóng đăng ký phải sau hoặc bằng giờ mở đăng ký.',
      });
      return;
    }

    const id = `comp_${firebaseUser.uid.slice(0, 6)}_${Date.now()}`;
    try {
      await setDoc(doc(db, 'competitions', id), {
        id,
        organizerId: firebaseUser.uid,
        name: compName.trim().slice(0, 140),
        eventDate: compDate.trim().slice(0, 40),
        location: compLocation.trim().slice(0, 160),
        eventType: 'Rubik 3x3',
        chiefJudge: chiefJudge.trim().slice(0, 80),
        newsSummary: newsSummary.trim().slice(0, 1000),
        registrationOpenMs: openMs,
        registrationCloseMs: closeMs,
        status: 'UPCOMING',
        participantCount: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setSelectedCompId(id);
      setFeedback({ type: 'ok', msg: 'Đã tạo cuộc thi Rubik 3x3 mới kèm lịch mở/đóng đăng ký.' });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'competitions');
    }
  };

  // Admin: Update schedule & news of selected competition
  const handleUpdateCompetitionSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !isFirebaseAdmin || !activeComp) return;
    setFeedback(null);

    const openMs = parseVietnamDatetimeLocalToMs(editRegOpenInput);
    const closeMs = parseVietnamDatetimeLocalToMs(editRegCloseInput);
    if (openMs > 0 && closeMs > 0 && closeMs < openMs) {
      setFeedback({
        type: 'err',
        msg: 'Giờ đóng đăng ký phải sau hoặc bằng giờ mở đăng ký.',
      });
      return;
    }

    setSavingComp(true);
    try {
      await updateDoc(doc(db, 'competitions', activeComp.id), {
        newsSummary: editNewsSummary.trim().slice(0, 1000),
        registrationOpenMs: openMs,
        registrationCloseMs: closeMs,
        status: editStatus,
        updatedAt: serverTimestamp(),
      });
      setFeedback({
        type: 'ok',
        msg: `Đã cập nhật lịch đăng ký & tin tức cho "${activeComp.name}".`,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `competitions/${activeComp.id}`);
    } finally {
      setSavingComp(false);
    }
  };

  // Admin: Delete competition
  const handleDeleteCompetition = async (comp: CompetitionDoc) => {
    if (!isFirebaseAdmin) return;
    try {
      await deleteDoc(doc(db, 'competitions', comp.id));
      setFeedback({ type: 'ok', msg: `Đã xóa cuộc thi "${comp.name}".` });
      if (selectedCompId === comp.id) {
        setSelectedCompId('');
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `competitions/${comp.id}`);
    }
  };

  // Admin: Add participant & 5-solve scores manually
  const handleAddParticipant = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !isFirebaseAdmin || !activeComp || !fullName.trim()) return;
    const parsed = solveInputs.map(parseTimeInput);
    const solvesMs = parsed.map((p) => (p.ms === null ? 0 : p.ms));
    const penalties = parsed.map((p) => p.penalty);
    const hasAll5 = parsed.every((p) => p.ms !== null);
    const validTimes = parsed.map((p) => p.ms).filter((m): m is number => m !== null && m > 0);
    const bestSingleMs = validTimes.length > 0 ? Math.min(...validTimes) : 0;
    const ao5Val = hasAll5 ? computeTrimmedAverage(solvesMs, 5) : 0;

    const pid = `part_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    try {
      await setDoc(doc(db, 'competitionParticipants', pid), {
        id: pid,
        competitionId: activeComp.id,
        organizerId: activeComp.organizerId,
        candidateCode: candidateCode.trim().slice(0, 32),
        fullName: fullName.trim().slice(0, 80),
        judgeName: (judgeName.trim() || activeComp.chiefJudge).slice(0, 80),
        roundName: 'Vòng 1',
        solvesMs,
        penalties,
        bestSingleMs,
        ao5Ms: ao5Val ?? 0,
        registeredAtMs: Math.round(serverTimeNowMs),
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'competitions', activeComp.id), {
        participantCount: participants.length + 1,
        updatedAt: serverTimestamp(),
      });
      setFullName('');
      setCandidateCode(`SBD-${String(participants.length + 2).padStart(3, '0')}`);
      setSolveInputs(['', '', '', '', '']);
      setFeedback({ type: 'ok', msg: 'Đã thêm thí sinh vào danh sách thi đấu.' });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'competitionParticipants');
    }
  };

  const handleDeleteParticipant = async (pid: string) => {
    if (!activeComp || !isFirebaseAdmin) return;
    try {
      await deleteDoc(doc(db, 'competitionParticipants', pid));
      await updateDoc(doc(db, 'competitions', activeComp.id), {
        participantCount: Math.max(0, participants.length - 1),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `competitionParticipants/${pid}`);
    }
  };

  // Regular user: Register for selected competition within Admin's open window
  const handleUserRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firebaseUser || !activeComp) return;
    const cleanName = regFullName.trim().slice(0, 80);
    if (!cleanName) {
      setFeedback({ type: 'err', msg: 'Vui lòng nhập họ và tên thi đấu của bạn.' });
      return;
    }

    setRegSubmitting(true);
    setFeedback(null);
    try {
      const compSnap = await getDoc(doc(db, 'competitions', activeComp.id));
      if (!compSnap.exists()) {
        setFeedback({ type: 'err', msg: 'Cuộc thi này không còn tồn tại.' });
        return;
      }
      const freshComp = compSnap.data() as CompetitionDoc;
      const pid = `${activeComp.id}_${firebaseUser.uid}`;
      const existingReg = await getDoc(doc(db, 'competitionParticipants', pid));
      if (existingReg.exists()) {
        setFeedback({ type: 'err', msg: 'Bạn đã đăng ký tham gia cuộc thi này rồi.' });
        return;
      }

      // Compute next SBD code
      const nextNum = Math.max(participants.length + 1, Number(freshComp.participantCount || 0) + 1);
      const sbd = `SBD-${String(nextNum).padStart(3, '0')}`;

      const batch = writeBatch(db);
      batch.set(doc(db, 'competitionParticipants', pid), {
        id: pid,
        competitionId: activeComp.id,
        organizerId: freshComp.organizerId,
        userId: firebaseUser.uid,
        candidateCode: sbd,
        fullName: cleanName,
        judgeName: freshComp.chiefJudge.slice(0, 80),
        roundName: 'Vòng 1',
        solvesMs: [0, 0, 0, 0, 0],
        penalties: ['OK', 'OK', 'OK', 'OK', 'OK'],
        bestSingleMs: 0,
        ao5Ms: 0,
        registeredAtMs: Math.round(Date.now()),
        updatedAt: serverTimestamp(),
      });
      batch.update(doc(db, 'competitions', activeComp.id), {
        participantCount: Number(freshComp.participantCount || 0) + 1,
        updatedAt: serverTimestamp(),
      });
      await batch.commit();

      setFeedback({
        type: 'ok',
        msg: `Đăng ký thi đấu thành công! Số báo danh của bạn là ${sbd}. Tên bạn đã được hiển thị trong danh sách thí sinh.`,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('Missing or insufficient permissions')) {
        setFeedback({
          type: 'err',
          msg: 'Hiện không nằm trong khung giờ mở đăng ký do Admin quy định hoặc cuộc thi đã đóng nhận hồ sơ.',
        });
      } else {
        setFeedback({ type: 'err', msg: msg || 'Không thể đăng ký thi đấu lúc này.' });
      }
    } finally {
      setRegSubmitting(false);
    }
  };

  // Regular user: Cancel own registration while open
  const handleUserCancelRegistration = async () => {
    if (!firebaseUser || !activeComp || !myRegistration) return;
    setRegSubmitting(true);
    setFeedback(null);
    try {
      const compSnap = await getDoc(doc(db, 'competitions', activeComp.id));
      const curCount = compSnap.exists() ? Number(compSnap.data().participantCount || 0) : participants.length;
      const batch = writeBatch(db);
      batch.delete(doc(db, 'competitionParticipants', myRegistration.id));
      batch.update(doc(db, 'competitions', activeComp.id), {
        participantCount: Math.max(0, curCount - 1),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      setFeedback({ type: 'ok', msg: 'Đã hủy đăng ký tham gia cuộc thi.' });
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `competitionParticipants/${myRegistration.id}`);
    } finally {
      setRegSubmitting(false);
    }
  };

  // Build normalized tickets for Admin A4 Preview & PDF
  const tickets: CompetitionPdfTicketData[] = useMemo(() => {
    const baseTickets: CompetitionPdfTicketData[] =
      participants.length > 0
        ? participants.map((p) => ({
            competitionName: activeComp?.name || compName,
            eventDate: activeComp?.eventDate || compDate,
            location: activeComp?.location || compLocation,
            candidateCode: p.candidateCode,
            fullName: p.fullName,
            judgeName: p.judgeName || activeComp?.chiefJudge || chiefJudge,
            roundName: p.roundName || 'Vòng 1',
            solvesMs: p.solvesMs?.map((v) => (v === 0 ? null : v)),
            penalties: p.penalties,
            bestSingleMs: p.bestSingleMs && p.bestSingleMs !== 0 ? p.bestSingleMs : null,
            ao5Ms: p.ao5Ms && p.ao5Ms !== 0 ? p.ao5Ms : null,
          }))
        : Array.from({ length: 5 }, (_, i) => ({
            competitionName: activeComp?.name || compName,
            eventDate: activeComp?.eventDate || compDate,
            location: activeComp?.location || compLocation,
            candidateCode: `SBD-${String(i + 1).padStart(3, '0')}`,
            fullName: '',
            judgeName: activeComp?.chiefJudge || chiefJudge,
            roundName: 'Vòng 1',
          }));

    const pageCount = Math.max(1, Math.ceil(baseTickets.length / 5));
    const totalSlots = pageCount * 5;
    while (baseTickets.length < totalSlots) {
      const n = baseTickets.length + 1;
      baseTickets.push({
        competitionName: activeComp?.name || compName,
        eventDate: activeComp?.eventDate || compDate,
        location: activeComp?.location || compLocation,
        candidateCode: `SBD-${String(n).padStart(3, '0')}`,
        fullName: '',
        judgeName: activeComp?.chiefJudge || chiefJudge,
        roundName: 'Vòng 1',
      });
    }
    return baseTickets;
  }, [participants, activeComp, compName, compDate, compLocation, chiefJudge]);

  // Practice Demo tickets (1 A4 page = 5 practice tickets for regular users)
  const practiceTickets: CompetitionPdfTicketData[] = useMemo(() => {
    const todayVn = formatVietnamDate(serverTimeNowMs);
    const cleanPlayer = demoPlayerName.trim().slice(0, 80);
    return Array.from({ length: 5 }, (_, i) => ({
      competitionName: 'Phiếu Luyện Tập Rubik 3x3 (Bản Demo)',
      eventDate: todayVn,
      location: 'Tự luyện tập',
      candidateCode: `DEMO-${String(i + 1).padStart(3, '0')}`,
      fullName: i === 0 ? cleanPlayer : '',
      judgeName: 'Tự chấm / Luyện tập',
      roundName: 'Demo',
      isPracticeDemo: true,
    }));
  }, [demoPlayerName, serverTimeNowMs]);

  const activePrintTickets = isFirebaseAdmin ? tickets : practiceTickets;

  const handleDownloadPdf = async () => {
    const isDemo = !isFirebaseAdmin;
    generateCompetitionScoreSheetsPdf(activePrintTickets, {
      filename: isDemo
        ? `RUBIK_TIMER_DEMO_LUYEN_TAP_A4_${Date.now()}.pdf`
        : `RUBIK_TIMER_A4_${Date.now()}.pdf`,
      autoDownload: true,
      isPracticeDemo: isDemo,
    });
    if (firebaseUser && activeComp && isFirebaseAdmin) {
      const sid = `sheet_${Date.now()}`;
      void setDoc(doc(db, 'scoreSheets', sid), {
        id: sid,
        competitionId: activeComp.id,
        organizerId: firebaseUser.uid,
        title: `Phiếu thi ${activeComp.name}`.slice(0, 120),
        ticketCount: tickets.length,
        pageCount: Math.ceil(tickets.length / 5),
        createdAt: serverTimestamp(),
      }).catch(() => {});
    }
  };

  const pages = useMemo(() => {
    const out: CompetitionPdfTicketData[][] = [];
    for (let i = 0; i < tickets.length; i += 5) {
      out.push(tickets.slice(i, i + 5));
    }
    return out;
  }, [tickets]);

  const activePrintPages = useMemo(
    () => (isFirebaseAdmin ? pages : [practiceTickets]),
    [isFirebaseAdmin, pages, practiceTickets]
  );

  useEffect(() => {
    if (previewPageIdx >= pages.length) {
      setPreviewPageIdx(0);
    }
  }, [pages.length, previewPageIdx]);

  useEffect(() => {
    return () => {
      if (pdfPreviewUrl) {
        URL.revokeObjectURL(pdfPreviewUrl);
      }
    };
  }, [pdfPreviewUrl]);

  const handlePrintA4 = () => {
    try {
      window.print();
    } catch {
      handleOpenPrintPdfModal();
    }
  };

  const handleOpenPrintPdfModal = () => {
    const isDemo = !isFirebaseAdmin;
    const docPdf = generateCompetitionScoreSheetsPdf(activePrintTickets, {
      autoDownload: false,
      isPracticeDemo: isDemo,
    });
    const blob = docPdf.output('blob');
    const url = URL.createObjectURL(blob);
    if (pdfPreviewUrl) {
      URL.revokeObjectURL(pdfPreviewUrl);
    }
    setPdfPreviewUrl(url);
  };

  const handleClosePrintPdfModal = () => {
    if (pdfPreviewUrl) {
      URL.revokeObjectURL(pdfPreviewUrl);
    }
    setPdfPreviewUrl(null);
  };

  const handleTriggerIframePrint = () => {
    try {
      const win = printIframeRef.current?.contentWindow;
      if (win) {
        win.focus();
        win.print();
      } else {
        window.print();
      }
    } catch {
      window.print();
    }
  };

  return (
    <>
      <div className="max-w-7xl mx-auto py-10 px-4 sm:px-6 space-y-8 no-print">
        {/* Top Heading */}
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div className="space-y-1.5">
            <h1 className="font-display text-3xl font-bold text-slate-900 flex items-center gap-2.5">
              {isFirebaseAdmin ? (
                <Trophy className="w-7 h-7 text-amber-500" />
              ) : (
                <Newspaper className="w-7 h-7 text-violet-600" />
              )}
              {isFirebaseAdmin
                ? 'Hệ thống thi đấu Rubik 3x3 & Phiếu thi PDF A4'
                : 'Tin tức thi đấu & Đăng ký giải Rubik 3x3'}
            </h1>
            <p className="text-xs text-slate-500">
              {isFirebaseAdmin
                ? 'Tạo giải đấu, cài đặt ngày giờ mở/đóng đăng ký (UTC+7), quản lý thí sinh và xuất phiếu RUBIK TIMER chuẩn A4.'
                : 'Theo dõi thông báo các giải Rubik 3x3 mới nhất, kiểm tra khung giờ mở đăng ký và ghi danh trực tuyến để tên bạn xuất hiện trong danh sách thi đấu.'}
            </p>
          </div>

          {isFirebaseAdmin && (
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleDownloadPdf()}
                className="px-4 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white inline-flex items-center gap-2 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
              >
                <FileDown className="w-4 h-4" />
                Tải PDF A4 (5 phiếu/trang)
              </button>
              <button
                type="button"
                onClick={handleOpenPrintPdfModal}
                className="px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 hover:border-violet-300 text-xs font-semibold text-slate-800 inline-flex items-center gap-2 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
              >
                <Eye className="w-4 h-4 text-violet-600" />
                Mở bản PDF để in
              </button>
              <button
                type="button"
                onClick={handlePrintA4}
                className="px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white inline-flex items-center gap-2 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
              >
                <Printer className="w-4 h-4" />
                In trực tiếp A4
              </button>
            </div>
          )}
        </div>

        {feedback && (
          <div
            className={`rounded-xl border p-3.5 text-xs flex items-center gap-2 ${
              feedback.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                : 'border-rose-200 bg-rose-50 text-rose-900'
            }`}
          >
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
            )}
            <span>{feedback.msg}</span>
          </div>
        )}

        {/* ==================== ADMIN VIEW: CREATE, SCHEDULE, MANAGE & A4 PRINT ==================== */}
        {isFirebaseAdmin && firebaseUser ? (
          <>
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              {/* Admin Left Column: Create & Schedule Registration Hours */}
              <div className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white p-6 space-y-5 shadow-xs">
                <h2 className="font-display text-lg font-bold text-slate-900">
                  Thông tin cuộc thi Rubik 3x3
                </h2>

                {competitions.length > 0 && (
                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-slate-600">
                        Chọn cuộc thi đang quản lý
                      </label>
                      <select
                        value={selectedCompId}
                        onChange={(e) => setSelectedCompId(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900"
                      >
                        {competitions.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name} ({c.eventDate})
                          </option>
                        ))}
                      </select>
                    </div>

                    {activeComp && (
                      <form
                        onSubmit={(e) => void handleUpdateCompetitionSchedule(e)}
                        className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                            <Clock className="w-3.5 h-3.5 text-violet-600" />
                            Điều chỉnh giờ đăng ký & tin tức
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleDeleteCompetition(activeComp)}
                            className="text-[11px] text-rose-600 hover:underline cursor-pointer"
                          >
                            Xóa giải
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                          <label className="space-y-1 block">
                            <span className="text-slate-600">Mở đăng ký (Giờ VN)</span>
                            <input
                              type="datetime-local"
                              value={editRegOpenInput}
                              onChange={(e) => setEditRegOpenInput(e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-900 font-mono"
                            />
                          </label>
                          <label className="space-y-1 block">
                            <span className="text-slate-600">Đóng đăng ký (Giờ VN)</span>
                            <input
                              type="datetime-local"
                              value={editRegCloseInput}
                              onChange={(e) => setEditRegCloseInput(e.target.value)}
                              className="w-full px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-900 font-mono"
                            />
                          </label>
                        </div>

                        <div className="flex flex-wrap gap-1.5 text-[11px]">
                          <button
                            type="button"
                            onClick={() => {
                              const now = Date.now();
                              setEditRegOpenInput(toVietnamDatetimeLocalValue(now));
                              setEditRegCloseInput(toVietnamDatetimeLocalValue(now + 86400000));
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-700 hover:border-violet-300 cursor-pointer"
                          >
                            Mở ngay 24h
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const now = Date.now();
                              setEditRegOpenInput(toVietnamDatetimeLocalValue(now));
                              setEditRegCloseInput(toVietnamDatetimeLocalValue(now + 7 * 86400000));
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-700 hover:border-violet-300 cursor-pointer"
                          >
                            Mở ngay 7 ngày
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditRegOpenInput('');
                              setEditRegCloseInput('');
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-600 hover:border-slate-300 cursor-pointer"
                          >
                            Không giới hạn giờ
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                          <label className="space-y-1 block">
                            <span className="text-slate-600">Trạng thái giải</span>
                            <select
                              value={editStatus}
                              onChange={(e) =>
                                setEditStatus(e.target.value as 'UPCOMING' | 'ONGOING' | 'COMPLETED')
                              }
                              className="w-full px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-900"
                            >
                              <option value="UPCOMING">Sắp diễn ra</option>
                              <option value="ONGOING">Đang diễn ra</option>
                              <option value="COMPLETED">Đã kết thúc</option>
                            </select>
                          </label>
                          <div className="flex items-end">
                            <span className="text-[11px] text-slate-500">
                              Hiện tại: <strong className="text-slate-800">{regStatus.label}</strong>
                            </span>
                          </div>
                        </div>

                        <textarea
                          rows={2}
                          value={editNewsSummary}
                          onChange={(e) => setEditNewsSummary(e.target.value)}
                          placeholder="Thông báo / tin tức cuộc thi cho thí sinh..."
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-xs text-slate-900"
                        />

                        <button
                          type="submit"
                          disabled={savingComp}
                          className="w-full py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <Save className="w-3.5 h-3.5" />
                          {savingComp ? 'Đang lưu...' : 'Lưu giờ đăng ký & tin tức'}
                        </button>
                      </form>
                    )}
                  </div>
                )}

                <form
                  onSubmit={(e) => void handleCreateCompetition(e)}
                  className="space-y-3 pt-3 border-t border-slate-200"
                >
                  <div className="text-xs font-semibold text-violet-700">Tạo cuộc thi mới</div>
                  <input
                    type="text"
                    required
                    value={compName}
                    onChange={(e) => setCompName(e.target.value)}
                    placeholder="Tên cuộc thi"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                  />
                  <div className="grid grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      required
                      value={compDate}
                      onChange={(e) => setCompDate(e.target.value)}
                      placeholder="Ngày thi (DD/MM/YYYY)"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                    />
                    <input
                      type="text"
                      required
                      value={compLocation}
                      onChange={(e) => setCompLocation(e.target.value)}
                      placeholder="Địa điểm"
                      className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                    />
                  </div>
                  <input
                    type="text"
                    required
                    value={chiefJudge}
                    onChange={(e) => setChiefJudge(e.target.value)}
                    placeholder="Tên giám khảo trưởng"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                  />
                  <textarea
                    rows={2}
                    value={newsSummary}
                    onChange={(e) => setNewsSummary(e.target.value)}
                    placeholder="Tin tức / Thể lệ tóm tắt hiển thị cho thí sinh"
                    className="w-full px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-[11px]">
                    <label className="space-y-1 block">
                      <span className="text-slate-600">Mở đăng ký (Giờ VN UTC+7)</span>
                      <input
                        type="datetime-local"
                        value={regOpenInput}
                        onChange={(e) => setRegOpenInput(e.target.value)}
                        className="w-full px-2.5 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs font-mono text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                      />
                    </label>
                    <label className="space-y-1 block">
                      <span className="text-slate-600">Đóng đăng ký (Giờ VN UTC+7)</span>
                      <input
                        type="datetime-local"
                        value={regCloseInput}
                        onChange={(e) => setRegCloseInput(e.target.value)}
                        className="w-full px-2.5 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs font-mono text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                      />
                    </label>
                  </div>
                  <button
                    type="submit"
                    className="w-full py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    Tạo cuộc thi Rubik 3x3
                  </button>
                </form>
              </div>

              {/* Admin Right Column: Contestants (Online Registrations + Manual Entry) */}
              <div className="lg:col-span-7 rounded-2xl border border-slate-200 bg-white p-6 space-y-5 shadow-xs">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
                    <Users className="w-4 h-4 text-violet-600" />
                    Danh sách thí sinh ({participants.length})
                  </h2>
                  <span className="text-xs text-slate-500">
                    Tổng trang A4: <strong className="text-slate-900 font-mono tabular-nums">{pages.length}</strong>
                  </span>
                </div>

                {activeComp ? (
                  <>
                    <form
                      onSubmit={(e) => void handleAddParticipant(e)}
                      className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <input
                          type="text"
                          required
                          value={candidateCode}
                          onChange={(e) => setCandidateCode(e.target.value)}
                          placeholder="Mã thí sinh (SBD-001)"
                          className="px-3 py-2 rounded-lg bg-white border border-slate-200 text-xs font-mono text-slate-900"
                        />
                        <input
                          type="text"
                          required
                          value={fullName}
                          onChange={(e) => setFullName(e.target.value)}
                          placeholder="Họ và tên thí sinh"
                          className="px-3 py-2 rounded-lg bg-white border border-slate-200 text-xs text-slate-900"
                        />
                        <input
                          type="text"
                          value={judgeName}
                          onChange={(e) => setJudgeName(e.target.value)}
                          placeholder="Tên giám khảo"
                          className="px-3 py-2 rounded-lg bg-white border border-slate-200 text-xs text-slate-900"
                        />
                      </div>
                      <div className="grid grid-cols-5 gap-2">
                        {solveInputs.map((val, i) => (
                          <input
                            key={i}
                            type="text"
                            value={val}
                            onChange={(e) => {
                              const next = [...solveInputs];
                              next[i] = e.target.value;
                              setSolveInputs(next);
                            }}
                            placeholder={`Lần ${i + 1} (VD: 9.85)`}
                            className="px-2 py-1.5 rounded-lg bg-white border border-slate-200 text-xs font-mono text-slate-900"
                          />
                        ))}
                      </div>
                      <button
                        type="submit"
                        className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-semibold text-white cursor-pointer"
                      >
                        Thêm thí sinh vào giải
                      </button>
                    </form>

                    <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 text-xs">
                      {participants.length === 0 ? (
                        <div className="py-6 text-center text-slate-500">
                          Chưa có thí sinh nào đăng ký hoặc được thêm vào giải này.
                        </div>
                      ) : (
                        participants.map((p) => (
                          <div key={p.id} className="py-2.5 flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <span className="font-mono text-violet-700 font-bold mr-2 tabular-nums">
                                {p.candidateCode}
                              </span>
                              <span className="font-semibold text-slate-900">{p.fullName}</span>
                              <span className="text-slate-500 ml-2">
                                · GK: {p.judgeName}
                                {p.userId ? ' · Tự đăng ký' : ''}
                              </span>
                            </div>
                            <div className="flex items-center gap-3 font-mono tabular-nums shrink-0">
                              <span className="text-emerald-700">
                                Best: {p.bestSingleMs ? formatSolveTime(p.bestSingleMs) : '—'}
                              </span>
                              <span className="text-sky-700">
                                Ao5: {p.ao5Ms ? formatSolveTime(p.ao5Ms) : '—'}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleDeleteParticipant(p.id)}
                                className="text-slate-400 hover:text-rose-600 cursor-pointer"
                                aria-label={`Xóa thí sinh ${p.fullName}`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </>
                ) : (
                  <div className="py-6 text-xs text-slate-500 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-600" />
                    Hãy tạo cuộc thi ở cột bên trái để bắt đầu tiếp nhận đăng ký và thêm thí sinh.
                  </div>
                )}
              </div>
            </div>

            {/* Admin Only: On-Screen A4 Preview & Print */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="font-display text-lg font-bold text-slate-900">
                    Xem trước bản in A4 (Chính xác 5 phiếu RUBIK TIMER / trang)
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Đang hiển thị Trang {previewPageIdx + 1}/{pages.length} · Tổng {tickets.length} phiếu sẵn sàng in khổ A4 dọc.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {pages.length > 1 && (
                    <div className="flex items-center gap-1 p-1 rounded-xl bg-white border border-slate-200 text-xs">
                      {pages.map((_, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setPreviewPageIdx(idx)}
                          className={`px-2.5 py-1 rounded-lg font-mono font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                            previewPageIdx === idx
                              ? 'bg-violet-600 text-white'
                              : 'text-slate-600 hover:bg-slate-50'
                          }`}
                        >
                          Trang {idx + 1}
                        </button>
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={handlePrintA4}
                    className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    In bản A4 này
                  </button>
                  <button
                    type="button"
                    onClick={handleOpenPrintPdfModal}
                    className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 hover:border-violet-300 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
                  >
                    <Eye className="w-3.5 h-3.5 text-violet-600" />
                    Xem & In PDF
                  </button>
                </div>
              </div>

              <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-slate-100 p-4 sm:p-6">
                <div className="mx-auto bg-white text-slate-900 w-[794px] p-5 shadow-md border border-slate-200 space-y-0">
                  {pages[previewPageIdx]?.map((t, idx) => (
                    <div
                      key={idx}
                      className={idx > 0 ? 'pt-2.5 mt-2.5 border-t-2 border-dashed border-slate-400' : ''}
                    >
                      <div className="border-2 border-slate-900">
                        <div className="bg-slate-900 text-white px-3 py-1.5 flex items-center justify-between text-xs">
                          <div className="flex items-center gap-3">
                            <span className="font-display font-bold text-sm tracking-wide">RUBIK TIMER</span>
                            <span className="text-violet-300 font-semibold">NỘI DUNG: RUBIK 3x3</span>
                          </div>
                          <span className="text-slate-200 truncate max-w-[340px]">
                            {t.competitionName} | Phiếu #{previewPageIdx * 5 + idx + 1}
                          </span>
                        </div>
                        <div className="p-2.5 space-y-2 text-[11px]">
                          <div className="flex items-center justify-between font-semibold">
                            <span>Thí sinh: {t.fullName || '..............................................'}</span>
                            <span>SBD: {t.candidateCode}</span>
                            <span>
                              {t.eventDate} · {t.location}
                            </span>
                          </div>
                          <div className="grid grid-cols-7 border border-slate-800 text-center font-mono">
                            {['LẦN 1', 'LẦN 2', 'LẦN 3', 'LẦN 4', 'LẦN 5', 'SINGLE', 'AO5'].map((lbl, c) => (
                              <div key={lbl} className="border-r last:border-r-0 border-slate-400">
                                <div
                                  className={`py-0.5 text-[10px] font-bold ${
                                    c >= 5 ? 'bg-violet-100 text-violet-950' : 'bg-slate-100'
                                  }`}
                                >
                                  {lbl}
                                </div>
                                <div className="h-7 flex items-center justify-center font-bold text-xs">
                                  {c < 5 && t.solvesMs?.[c]
                                    ? formatSolveTime(t.solvesMs[c], t.penalties?.[c])
                                    : c === 5 && t.bestSingleMs
                                    ? formatSolveTime(t.bestSingleMs)
                                    : c === 6 && t.ao5Ms
                                    ? formatSolveTime(t.ao5Ms)
                                    : ''}
                                </div>
                              </div>
                            ))}
                          </div>
                          <div className="flex items-center justify-between pt-1 text-[10px] text-slate-700">
                            <span>Giám khảo: {t.judgeName}</span>
                            <span>Chữ ký thí sinh: ____________________</span>
                            <span>Chữ ký giám khảo: ____________________</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
          {/* ==================== REGULAR USER VIEW: COMPETITION NEWS & REGISTRATION ==================== */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left Column: Tin tức cuộc thi */}
            <div className="lg:col-span-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-lg font-bold text-slate-900">
                  Tin tức cuộc thi ({competitions.length})
                </h2>
                <span className="text-xs text-slate-500">Giờ Việt Nam (UTC+7)</span>
              </div>

              {competitions.length === 0 ? (
                <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center space-y-2 shadow-xs">
                  <Newspaper className="w-7 h-7 text-slate-400 mx-auto" />
                  <div className="text-sm font-semibold text-slate-800">
                    Chưa có thông báo giải đấu mới
                  </div>
                  <p className="text-xs text-slate-500">
                    Admin chưa công bố giải Rubik 3x3 nào. Vui lòng quay lại sau khi có thông báo mới.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {competitions.map((comp) => {
                    const winState = getRegistrationWindowState(comp, serverTimeNowMs);
                    const isSelected = comp.id === activeComp?.id;
                    return (
                      <button
                        key={comp.id}
                        type="button"
                        onClick={() => setSelectedCompId(comp.id)}
                        className={`w-full text-left rounded-2xl border p-5 transition-colors cursor-pointer space-y-2.5 ${
                          isSelected
                            ? 'border-violet-400 bg-white shadow-sm ring-1 ring-violet-100'
                            : 'border-slate-200 bg-white hover:border-slate-300'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <h3 className="font-display text-base font-bold text-slate-900 leading-snug">
                            {comp.name}
                          </h3>
                          <span
                            className={`text-[11px] font-semibold shrink-0 whitespace-nowrap ${
                              winState.state === 'OPEN'
                                ? 'text-emerald-700'
                                : winState.state === 'NOT_YET'
                                ? 'text-amber-700'
                                : 'text-slate-500'
                            }`}
                          >
                            {winState.label}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
                          <span className="inline-flex items-center gap-1">
                            <Calendar className="w-3.5 h-3.5 text-slate-400" />
                            {comp.eventDate}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-1">
                            <MapPin className="w-3.5 h-3.5 text-slate-400" />
                            {comp.location}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {isSelected ? participants.length : comp.participantCount} thí sinh
                          </span>
                        </div>

                        {comp.newsSummary && (
                          <p className="text-xs text-slate-600 line-clamp-2 leading-relaxed">
                            {comp.newsSummary}
                          </p>
                        )}

                        {(comp.registrationOpenMs || comp.registrationCloseMs) ? (
                          <div className="pt-2 border-t border-slate-100 text-[11px] text-slate-500 font-mono tabular-nums space-y-0.5">
                            {comp.registrationOpenMs ? (
                              <div>Mở đăng ký: {formatVietnamDateTime(comp.registrationOpenMs)}</div>
                            ) : null}
                            {comp.registrationCloseMs ? (
                              <div>Đóng đăng ký: {formatVietnamDateTime(comp.registrationCloseMs)}</div>
                            ) : null}
                          </div>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right Column: Chi tiết tin tức, Đăng ký thi & Danh sách tên thí sinh */}
            <div className="lg:col-span-7 space-y-6">
              {activeComp ? (
                <>
                  {/* News Details & Registration Box */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5 shadow-xs">
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                        <span>Rubik 3x3</span>
                        <span aria-hidden="true">·</span>
                        <span>Ngày thi: {activeComp.eventDate}</span>
                        <span aria-hidden="true">·</span>
                        <span>Giám khảo trưởng: {activeComp.chiefJudge}</span>
                      </div>
                      <h2 className="font-display text-2xl font-bold text-slate-900">
                        {activeComp.name}
                      </h2>
                      <p className="text-sm text-slate-600 leading-relaxed">
                        {activeComp.newsSummary ||
                          'Giải đấu Rubik 3x3 chính thức trên hệ thống PHUCRUBIKWEB.'}
                      </p>
                    </div>

                    {/* Registration Schedule Info */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-slate-100 text-xs">
                      <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-1">
                        <span className="text-slate-500 block">Trạng thái đăng ký</span>
                        <span
                          className={`font-semibold text-sm block ${
                            regStatus.state === 'OPEN'
                              ? 'text-emerald-700'
                              : regStatus.state === 'NOT_YET'
                              ? 'text-amber-700'
                              : 'text-rose-700'
                          }`}
                        >
                          {regStatus.label}
                        </span>
                        <span className="text-[11px] text-slate-500 block font-mono tabular-nums">
                          {regStatus.detail}
                        </span>
                      </div>

                      <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-1">
                        <span className="text-slate-500 block">Khung giờ mở/đóng (UTC+7)</span>
                        <div className="font-mono text-[11px] text-slate-800 tabular-nums space-y-0.5">
                          <div>
                            Mở:{' '}
                            {activeComp.registrationOpenMs
                              ? formatVietnamDateTime(activeComp.registrationOpenMs)
                              : 'Mở tự do'}
                          </div>
                          <div>
                            Đóng:{' '}
                            {activeComp.registrationCloseMs
                              ? formatVietnamDateTime(activeComp.registrationCloseMs)
                              : 'Cho đến khi Admin đóng'}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Registration Action */}
                    <div className="pt-3 border-t border-slate-100">
                      {!firebaseUser ? (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <p className="text-xs text-slate-600">
                            Đăng nhập tài khoản thành viên để đăng ký tham gia giải đấu này.
                          </p>
                          <button
                            type="button"
                            onClick={() => onNavigate('login')}
                            className="px-4 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                          >
                            Đăng nhập để đăng ký thi
                          </button>
                        </div>
                      ) : myRegistration ? (
                        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 flex flex-wrap items-center justify-between gap-3">
                          <div className="space-y-0.5">
                            <div className="text-xs font-semibold text-emerald-900 flex items-center gap-1.5">
                              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                              Bạn đã đăng ký tham gia cuộc thi này
                            </div>
                            <div className="text-xs text-emerald-800 font-mono tabular-nums">
                              Số báo danh: <strong>{myRegistration.candidateCode}</strong> · Tên thi đấu:{' '}
                              <strong>{myRegistration.fullName}</strong>
                            </div>
                          </div>
                          {regStatus.state === 'OPEN' && (
                            <button
                              type="button"
                              disabled={regSubmitting}
                              onClick={() => void handleUserCancelRegistration()}
                              className="px-3 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-xs font-semibold text-rose-700 cursor-pointer"
                            >
                              {regSubmitting ? 'Đang hủy...' : 'Hủy đăng ký'}
                            </button>
                          )}
                        </div>
                      ) : regStatus.state !== 'OPEN' ? (
                        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 flex items-start gap-2.5">
                          <Clock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                          <div>
                            <div className="font-semibold">{regStatus.label}</div>
                            <p className="mt-0.5 text-amber-800">
                              {regStatus.detail || 'Hiện chưa thể đăng ký vào cuộc thi này.'}
                            </p>
                          </div>
                        </div>
                      ) : (
                        <form onSubmit={(e) => void handleUserRegister(e)} className="space-y-3">
                          <div className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                            <UserPlus className="w-4 h-4 text-violet-600" />
                            Đăng ký thi đấu trực tuyến
                          </div>
                          <div className="flex flex-col sm:flex-row gap-2.5">
                            <input
                              type="text"
                              required
                              maxLength={80}
                              value={regFullName}
                              onChange={(e) => setRegFullName(e.target.value)}
                              placeholder="Nhập họ và tên thi đấu của bạn..."
                              className="flex-1 px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
                            />
                            <button
                              type="submit"
                              disabled={regSubmitting}
                              className="px-5 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white whitespace-nowrap cursor-pointer disabled:opacity-60"
                            >
                              {regSubmitting ? 'Đang đăng ký...' : 'Đăng ký tham gia thi'}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  </div>

                  {/* Live Registered Contestants Name List */}
                  <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4 shadow-xs">
                    <div className="flex items-center justify-between">
                      <h3 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
                        <Users className="w-4 h-4 text-violet-600" />
                        Danh sách thí sinh đã đăng ký ({participants.length})
                      </h3>
                      <span className="text-xs text-slate-500">Cập nhật trực tiếp</span>
                    </div>

                    {participants.length === 0 ? (
                      <div className="py-8 text-center text-xs text-slate-500">
                        Chưa có thí sinh nào đăng ký. Hãy là người đầu tiên ghi danh!
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-slate-200 text-slate-500">
                            <tr>
                              <th className="py-2 pr-3 font-medium">Số báo danh</th>
                              <th className="py-2 pr-3 font-medium">Họ và tên thí sinh</th>
                              <th className="py-2 pr-3 font-medium">Bảng / Vòng</th>
                              <th className="py-2 text-right font-medium">Best / Ao5</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {participants.map((p) => {
                              const isMe = Boolean(firebaseUser && p.userId === firebaseUser.uid);
                              return (
                                <tr key={p.id} className={isMe ? 'bg-violet-50/70' : 'hover:bg-slate-50'}>
                                  <td className="py-2.5 pr-3 font-mono font-semibold text-violet-700 tabular-nums">
                                    {p.candidateCode}
                                  </td>
                                  <td className="py-2.5 pr-3 font-semibold text-slate-900">
                                    {p.fullName}
                                    {isMe ? (
                                      <span className="ml-2 text-[11px] font-medium text-violet-700">
                                        (Bạn)
                                      </span>
                                    ) : null}
                                  </td>
                                  <td className="py-2.5 pr-3 text-slate-600">{p.roundName || 'Vòng 1'}</td>
                                  <td className="py-2.5 text-right font-mono tabular-nums text-slate-700">
                                    {p.bestSingleMs ? formatSolveTime(p.bestSingleMs) : '—'} /{' '}
                                    {p.ao5Ms ? formatSolveTime(p.ao5Ms) : '—'}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500 shadow-xs">
                  Chọn một cuộc thi bên trái để xem thông tin chi tiết và đăng ký tham gia.
                </div>
              )}
            </div>
          </div>

          {/* Regular User: Practice Demo A4 Score Sheet Preview & Print */}
          <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5 shadow-xs">
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
              <div className="space-y-1">
                <h2 className="font-display text-lg font-bold text-slate-900 flex items-center gap-2">
                  <Printer className="w-5 h-5 text-violet-600" />
                  In giấy thi Demo luyện tập (Khổ A4 · 5 phiếu/trang)
                </h2>
                <p className="text-xs text-slate-500">
                  Bản phiếu luyện tập tại nhà có dấu <strong className="text-slate-700">BẢN DEMO LUYỆN TẬP</strong> (không có giá trị sử dụng trong giải đấu chính thức).
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleDownloadPdf()}
                  className="px-3.5 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  Tải PDF A4 Demo
                </button>
                <button
                  type="button"
                  onClick={handleOpenPrintPdfModal}
                  className="px-3.5 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 hover:border-violet-300 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
                >
                  <Eye className="w-3.5 h-3.5 text-violet-600" />
                  Xem & In PDF Demo
                </button>
                <button
                  type="button"
                  onClick={handlePrintA4}
                  className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer shadow-xs transition-colors"
                >
                  <Printer className="w-3.5 h-3.5" />
                  In trực tiếp A4
                </button>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <label className="text-xs font-medium text-slate-600 shrink-0">
                Tên in sẵn trên phiếu #1 (tuỳ chọn):
              </label>
              <input
                type="text"
                maxLength={80}
                value={demoPlayerName}
                onChange={(e) => setDemoPlayerName(e.target.value)}
                placeholder="Để trống để tự viết tay sau khi in..."
                className="w-full sm:max-w-xs px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-900 focus:bg-white focus:outline-none focus:border-violet-500"
              />
            </div>

            <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-slate-100 p-4 sm:p-6">
              <div className="mx-auto bg-white text-slate-900 w-[794px] p-5 shadow-md border border-slate-200 space-y-0">
                {practiceTickets.map((t, idx) => (
                  <div
                    key={idx}
                    className={idx > 0 ? 'pt-2.5 mt-2.5 border-t-2 border-dashed border-slate-400' : ''}
                  >
                    <div className="relative border-2 border-slate-900 overflow-hidden">
                      <div className="bg-slate-800 text-white px-3 py-1.5 flex items-center justify-between text-xs">
                        <div className="flex items-center gap-3">
                          <span className="font-display font-bold text-sm tracking-wide">RUBIK TIMER</span>
                          <span className="text-amber-200 font-semibold">BẢN DEMO LUYỆN TẬP · RUBIK 3x3</span>
                        </div>
                        <span className="text-slate-200 truncate max-w-[300px]">
                          {t.competitionName} | Phiếu #{idx + 1}
                        </span>
                      </div>

                      <div className="p-2.5 space-y-2 text-[11px] relative">
                        <div
                          aria-hidden="true"
                          className="pointer-events-none select-none absolute inset-0 flex items-center justify-center"
                        >
                          <span className="-rotate-6 text-2xl font-display font-extrabold tracking-widest text-slate-400/20">
                            BẢN DEMO LUYỆN TẬP
                          </span>
                        </div>
                        <div className="flex items-center justify-between font-semibold relative">
                          <span>Thí sinh: {t.fullName || '..............................................'}</span>
                          <span>SBD: {t.candidateCode}</span>
                          <span>
                            {t.eventDate} · {t.location}
                          </span>
                        </div>
                        <div className="grid grid-cols-7 border border-slate-800 text-center font-mono relative bg-white/80">
                          {['LẦN 1', 'LẦN 2', 'LẦN 3', 'LẦN 4', 'LẦN 5', 'SINGLE', 'AO5'].map((lbl, c) => (
                            <div key={lbl} className="border-r last:border-r-0 border-slate-400">
                              <div
                                className={`py-0.5 text-[10px] font-bold ${
                                  c >= 5 ? 'bg-violet-100 text-violet-950' : 'bg-slate-100'
                                }`}
                              >
                                {lbl}
                              </div>
                              <div className="h-7 flex items-center justify-center font-bold text-xs" />
                            </div>
                          ))}
                        </div>
                        <div className="flex items-center justify-between pt-1 text-[10px] text-slate-700 relative">
                          <span>Giám khảo: {t.judgeName}</span>
                          <span>Chữ ký thí sinh: ____________________</span>
                          <span>Chữ ký giám khảo: ____________________</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
        )}
      </div>

      {/* Embedded PDF Print Preview Modal (Admin Official or User Practice Demo) */}
      {pdfPreviewUrl && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 no-print">
          <div className="w-full max-w-5xl h-[88vh] rounded-2xl border border-slate-200 bg-white shadow-xl flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-bold text-slate-900">
                  {isFirebaseAdmin
                    ? `Bản in PDF A4 — Phiếu thi RUBIK TIMER (${activePrintPages.length} trang)`
                    : 'Bản in PDF A4 — Phiếu Demo Luyện Tập (1 trang · 5 phiếu)'}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Nhấn "In từ PDF" hoặc dùng biểu tượng máy in ngay trên thanh công cụ PDF bên dưới để in khổ A4 chuẩn.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleTriggerIframePrint}
                  className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  In từ PDF
                </button>
                <button
                  type="button"
                  onClick={() => void handleDownloadPdf()}
                  className="px-3.5 py-2 rounded-xl bg-violet-600 hover:bg-violet-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  Tải PDF
                </button>
                <button
                  type="button"
                  onClick={handleClosePrintPdfModal}
                  className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-600 cursor-pointer"
                  aria-label="Đóng bản xem trước PDF"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <iframe
              ref={printIframeRef}
              src={pdfPreviewUrl}
              title="Bản in PDF A4 Phiếu thi Rubik 3x3"
              className="w-full flex-1 bg-slate-100 border-0"
            />
          </div>
        </div>
      )}

      {/* Dedicated A4 Print DOM (Admin Official or User Practice Demo) */}
      <div className="print-only-sheets">
        {activePrintPages.map((pageTickets, pIdx) => (
          <div key={pIdx} className="a4-print-page p-[7mm] flex flex-col justify-between box-border">
            {pageTickets.map((t, sIdx) => (
              <div
                key={sIdx}
                className={`h-[54mm] flex flex-col justify-center ${
                  sIdx > 0 ? 'border-t border-dashed border-slate-500 pt-[2mm]' : ''
                }`}
              >
                <div className="relative border-2 border-black h-full flex flex-col justify-between bg-white overflow-hidden">
                  <div className="bg-black text-white border-b-2 border-black px-3 py-1 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-3 shrink-0">
                      <span className="font-bold text-sm">RUBIK TIMER</span>
                      <span>
                        {t.isPracticeDemo
                          ? 'BẢN DEMO LUYỆN TẬP · RUBIK 3x3'
                          : 'NỘI DUNG: RUBIK 3x3'}
                      </span>
                    </div>
                    <span className="truncate max-w-[340px]">
                      {t.competitionName} | Phiếu #{pIdx * 5 + sIdx + 1}
                    </span>
                  </div>
                  <div className="px-3 py-1.5 space-y-1.5 text-[11px] flex-1 flex flex-col justify-between relative">
                    {t.isPracticeDemo && (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none select-none absolute inset-0 flex items-center justify-center"
                      >
                        <span className="-rotate-6 text-xl font-extrabold tracking-widest text-slate-400/25">
                          BẢN DEMO LUYỆN TẬP
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between font-bold gap-2 relative">
                      <span className="truncate">Thí sinh: {t.fullName || '..............................................'}</span>
                      <span className="shrink-0">Số báo danh: {t.candidateCode}</span>
                      <span className="shrink-0">
                        Ngày: {t.eventDate} · {t.location}
                      </span>
                    </div>
                    <div className="grid grid-cols-7 border border-black text-center font-mono relative bg-white/85">
                      {['LẦN 1', 'LẦN 2', 'LẦN 3', 'LẦN 4', 'LẦN 5', 'BEST SINGLE', 'AVERAGE OF 5'].map((lbl, c) => (
                        <div key={lbl} className="border-r last:border-r-0 border-black">
                          <div className="bg-slate-200 border-b border-black py-0.5 text-[9px] font-bold">{lbl}</div>
                          <div className="h-7 flex items-center justify-center font-bold text-xs">
                            {c < 5 && t.solvesMs?.[c]
                              ? formatSolveTime(t.solvesMs[c], t.penalties?.[c])
                              : c === 5 && t.bestSingleMs
                              ? formatSolveTime(t.bestSingleMs)
                              : c === 6 && t.ao5Ms
                              ? formatSolveTime(t.ao5Ms)
                              : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="flex justify-between text-[10px] relative">
                      <span>Giám khảo: {t.judgeName}</span>
                      <span>Chữ ký thí sinh: ____________________</span>
                      <span>Chữ ký giám khảo: ____________________</span>
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
