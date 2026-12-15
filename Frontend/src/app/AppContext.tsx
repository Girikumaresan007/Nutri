import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { addDays, format, parseISO, subDays } from 'date-fns';
import type { AppData, FoodEntry, MealCategory, WorkoutSession, WeightLog, UserProfile, NutritionGoal } from '@/types';
import { emptyAppData, repository } from '@/services/repository';
import {
  authApi,
  profileApi,
  goalsApi,
  foodApi,
  nutritionApi,
  workoutApi,
  weightApi,
  toFrontendProfile,
  toBackendProfileRequest,
  toFrontendGoal,
  toBackendGoalRequest,
  toFrontendFoodEntry,
  toBackendFoodEntryRequest,
  toFrontendWorkoutSession,
  toBackendWorkoutRequest,
  toFrontendWeightLog,
  toBackendWeightRequest,
  setOnSessionExpired,
  subscribeWakeState,
  getWakeState,
  pingHealth,
  isAccessTokenExpiringSoon,
  type WakeState,
  type LoginRequest,
  type RegisterRequest,
  type UserSummary,
  type BackendDailySummaryResponse,
} from '@/services/api';
import { makeId, todayISO } from '@/utils/nutrition';

interface AddFoodModalState { open: boolean; date: string; meal: MealCategory; entry?: FoodEntry | null }
interface AuthModalState { open: boolean; mode: 'login' | 'register' }
interface ConfirmState { title: string; message: string; confirmLabel?: string; onConfirm: () => void }
interface ToastMessage { id: string; title: string; detail?: string; tone: 'success' | 'error' | 'info' }

export type AuthStatus = 'INITIALIZING' | 'AUTHENTICATED' | 'UNAUTHENTICATED' | 'CONNECTION_ERROR';

interface AppContextValue {
  data: AppData;
  setData: (value: AppData | ((current: AppData) => AppData)) => void;
  selectedDate: string;
  setSelectedDate: (date: string) => void;
  dailySummary: BackendDailySummaryResponse | null;
  isFoodLoading: boolean;
  isWorkoutsLoading: boolean;
  isWeightsLoading: boolean;
  addFoodModal: AddFoodModalState;
  openFoodModal: (date?: string, meal?: MealCategory, entry?: FoodEntry | null) => void;
  closeFoodModal: () => void;
  authModal: AuthModalState;
  openAuthModal: (mode?: 'login' | 'register') => void;
  closeAuthModal: () => void;
  currentUser: UserSummary | null;
  authStatus: AuthStatus;
  isAuthenticated: boolean;
  isAuthLoading: boolean;
  isAutoReconnecting: boolean;
  syncError: string | null;
  wakeState: WakeState;
  retryConnection: () => Promise<void>;
  resyncAllData: () => Promise<void>;
  login: (credentials: LoginRequest) => Promise<void>;
  register: (data: RegisterRequest) => Promise<void>;
  logout: () => Promise<void>;
  saveProfile: (profile: UserProfile) => Promise<UserProfile>;
  saveGoal: (goal: Omit<NutritionGoal, 'id'>, existingId?: string) => Promise<NutritionGoal>;
  deleteGoal: (id: string) => Promise<void>;
  refreshProfileAndGoals: () => Promise<void>;
  refreshFoodAndSummary: (date?: string) => Promise<void>;
  refreshWorkouts: () => Promise<void>;
  refreshWeights: () => Promise<void>;
  saveFoodEntry: (entry: Omit<FoodEntry, 'id'>, existingId?: string) => Promise<FoodEntry>;
  duplicateFood: (id: string, date?: string, meal?: MealCategory) => Promise<FoodEntry>;
  removeFood: (id: string) => Promise<void>;
  addFood: (entry: FoodEntry) => void;
  confirm: ConfirmState | null;
  askConfirm: (value: ConfirmState) => void;
  closeConfirm: () => void;
  toasts: ToastMessage[];
  pushToast: (toast: Omit<ToastMessage, 'id'>) => void;
  removeToast: (id: string) => void;
  saveWorkout: (workout: WorkoutSession) => Promise<WorkoutSession>;
  removeWorkout: (id: string) => Promise<void>;
  saveWeight: (weight: Omit<WeightLog, 'id'>, existingId?: string) => Promise<WeightLog>;
  removeWeight: (id: string) => Promise<void>;
  addWeight: (weight: WeightLog) => void;
}

const Context = createContext<AppContextValue | null>(null);

const SESSION_CACHE_KEY = 'nutritrack.auth.session_hint.v1';

interface SessionHint {
  name: string;
  email: string;
}

function getStoredSessionHint(): SessionHint | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SESSION_CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSessionHint(hint: SessionHint | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (hint) {
      window.localStorage.setItem(SESSION_CACHE_KEY, JSON.stringify(hint));
    } else {
      window.localStorage.removeItem(SESSION_CACHE_KEY);
    }
  } catch {
    // ignore
  }
}

export function AppProvider({ children }: { children: ReactNode }) {
  // Guests without session hint start immediately in UNAUTHENTICATED mode with local repository data (0 cold start delay)
  const [currentUser, setCurrentUser] = useState<UserSummary | null>(() => {
    const hint = getStoredSessionHint();
    return hint ? { id: '', name: hint.name, email: hint.email } : null;
  });
  const [authStatus, setAuthStatusState] = useState<AuthStatus>(() => {
    const hint = getStoredSessionHint();
    return hint ? 'INITIALIZING' : 'UNAUTHENTICATED';
  });
  const [data, setData] = useState<AppData>(() => {
    const hint = getStoredSessionHint();
    if (!hint) {
      return repository.load() ?? emptyAppData;
    }
    return emptyAppData;
  });
  const [selectedDate, setSelectedDate] = useState(todayISO());
  const [dailySummary, setDailySummary] = useState<BackendDailySummaryResponse | null>(null);
  const [isFoodLoading, setIsFoodLoading] = useState(false);
  const [isWorkoutsLoading, setIsWorkoutsLoading] = useState(false);
  const [isWeightsLoading, setIsWeightsLoading] = useState(false);
  const [addFoodModal, setAddFoodModal] = useState<AddFoodModalState>({ open: false, date: todayISO(), meal: 'breakfast', entry: null });
  const [authModal, setAuthModal] = useState<AuthModalState>({ open: false, mode: 'login' });
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // Sequence ref to prevent out-of-order responses from overwriting newer dates
  const foodRequestSeq = useRef(0);
  const profileRequestSeq = useRef(0);
  const hasRestoredRef = useRef(false);
  const currentUserRef = useRef<UserSummary | null>(currentUser);
  const authStatusRef = useRef<AuthStatus>(authStatus);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [wakeState, setWakeState] = useState<WakeState>(() => getWakeState());
  const [isAutoReconnecting, setIsAutoReconnecting] = useState(false);
  const pendingCookieProbeRef = useRef(false);
  const autoReconnectAttemptsRef = useRef(0);
  const syncRetryCountRef = useRef(0);
  const hiddenAtRef = useRef<number | null>(null);

  const setCurrentUserSync = useCallback((nextUser: UserSummary | null) => {
    currentUserRef.current = nextUser;
    setCurrentUser(nextUser);
  }, []);

  const setAuthStatus = useCallback((nextStatus: AuthStatus) => {
    authStatusRef.current = nextStatus;
    setAuthStatusState(nextStatus);
  }, []);

  const isAuthenticated = authStatus === 'AUTHENTICATED' && Boolean(currentUser);
  const isAuthLoading = authStatus === 'INITIALIZING';

  useEffect(() => {
    return subscribeWakeState(setWakeState);
  }, []);

  // Preserve guest data in local storage ONLY when definitively unauthenticated
  useEffect(() => {
    if (authStatus === 'UNAUTHENTICATED' && !currentUser) {
      repository.save(data);
    }
  }, [data, currentUser, authStatus]);

  const pushToast = useCallback((toast: Omit<ToastMessage, 'id'>) => {
    const id = makeId();
    setToasts((current) => [...current, { ...toast, id }]);
    window.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== id)), 3600);
  }, []);

  const removeToast = useCallback((id: string) => setToasts((current) => current.filter((item) => item.id !== id)), []);

  // Synchronize Profile & Goals whenever user is authenticated
  const syncProfileAndGoalsInternal = useCallback(async (): Promise<boolean> => {
    if (!currentUserRef.current) return true;
    const currentSeq = ++profileRequestSeq.current;
    try {
      const [profRes, goalsRes] = await Promise.allSettled([
        profileApi.get(),
        goalsApi.list(),
      ]);

      if (currentSeq !== profileRequestSeq.current) {
        return true;
      }

      let fetchedProfile: UserProfile | null = null;
      let fetchedGoals: NutritionGoal[] | null = null;
      let failed = false;

      if (profRes.status === 'fulfilled' && profRes.value) {
        fetchedProfile = toFrontendProfile(profRes.value);
      } else if (profRes.status === 'rejected') {
        failed = true;
      }

      if (goalsRes.status === 'fulfilled' && goalsRes.value) {
        fetchedGoals = goalsRes.value.map(toFrontendGoal);
      } else if (goalsRes.status === 'rejected') {
        failed = true;
      }

      setData((current) => ({
        ...current,
        profile: fetchedProfile ?? current.profile,
        goals: fetchedGoals ?? current.goals,
      }));

      if (fetchedProfile) {
        const profileToSync = fetchedProfile;
        setCurrentUser((current) => {
          const updated = current ? { ...current, name: profileToSync.name, email: profileToSync.email || current.email } : null;
          currentUserRef.current = updated;
          return updated;
        });
      }
      return !failed;
    } catch {
      return false;
    }
  }, []);

  const refreshProfileAndGoals = useCallback(async () => {
    await syncProfileAndGoalsInternal();
  }, [syncProfileAndGoalsInternal]);

  // Synchronize Food Entries and Daily Nutrition Summary with out-of-order race protection
  const syncFoodAndSummaryInternal = useCallback(async (targetDate?: string): Promise<boolean> => {
    if (!currentUserRef.current) {
      setDailySummary(null);
      return true;
    }

    const date = targetDate ?? selectedDate;
    const currentSeq = ++foodRequestSeq.current;
    setIsFoodLoading(true);

    try {
      const weekStart = format(subDays(parseISO(`${date}T12:00:00`), 6), 'yyyy-MM-dd');
      const weekEnd = format(addDays(parseISO(`${date}T12:00:00`), 1), 'yyyy-MM-dd');

      const [listRes, sumRes] = await Promise.allSettled([
        foodApi.list({ from: weekStart, to: weekEnd, size: 100 }),
        nutritionApi.getDailySummary(date),
      ]);

      // If another request started while this was in flight, discard stale response
      if (currentSeq !== foodRequestSeq.current) {
        return true;
      }

      let failed = false;

      if (listRes.status === 'fulfilled' && listRes.value?.items) {
        const serverEntries = listRes.value.items.map(toFrontendFoodEntry);
        setData((current) => {
          const preserved = current.entries.filter((entry) => entry.date < weekStart || entry.date > weekEnd);
          return {
            ...current,
            entries: [...serverEntries, ...preserved],
          };
        });
      } else if (listRes.status === 'rejected') {
        failed = true;
      }

      if (sumRes.status === 'fulfilled' && sumRes.value && sumRes.value.date === date) {
        setDailySummary(sumRes.value);
      } else if (sumRes.status === 'rejected') {
        failed = true;
      }

      return !failed;
    } catch {
      return false;
    } finally {
      if (currentSeq === foodRequestSeq.current) {
        setIsFoodLoading(false);
      }
    }
  }, [selectedDate]);

  const refreshFoodAndSummary = useCallback(async (targetDate?: string) => {
    await syncFoodAndSummaryInternal(targetDate);
  }, [syncFoodAndSummaryInternal]);

  // Synchronize Workouts from backend
  const syncWorkoutsInternal = useCallback(async (): Promise<boolean> => {
    if (!currentUserRef.current) return true;
    setIsWorkoutsLoading(true);

    try {
      // Load recent workouts within maximum 366-day boundary allowed by backend
      const from = format(subDays(new Date(), 90), 'yyyy-MM-dd');
      const to = format(addDays(new Date(), 30), 'yyyy-MM-dd');

      const res = await workoutApi.list({ from, to, size: 500 });
      if (res?.items) {
        const workouts = res.items.map(toFrontendWorkoutSession);
        setData((current) => ({
          ...current,
          workouts,
        }));
      }
      return true;
    } catch {
      return false;
    } finally {
      setIsWorkoutsLoading(false);
    }
  }, []);

  const refreshWorkouts = useCallback(async () => {
    await syncWorkoutsInternal();
  }, [syncWorkoutsInternal]);

  // Synchronize Weights from backend
  const syncWeightsInternal = useCallback(async (): Promise<boolean> => {
    if (!currentUserRef.current) return true;
    setIsWeightsLoading(true);

    try {
      const res = await weightApi.list({ size: 500 });
      if (res?.items) {
        const weights = res.items.map(toFrontendWeightLog);
        setData((current) => ({
          ...current,
          weights,
        }));
      }
      return true;
    } catch {
      return false;
    } finally {
      setIsWeightsLoading(false);
    }
  }, []);

  const refreshWeights = useCallback(async () => {
    await syncWeightsInternal();
  }, [syncWeightsInternal]);

  const syncRetryTimerRef = useRef<number | null>(null);

  const runInitialCloudSync = useCallback(async (targetDate?: string, allowRetry = true) => {
    if (!currentUserRef.current) return;
    if (syncRetryTimerRef.current) {
      window.clearTimeout(syncRetryTimerRef.current);
      syncRetryTimerRef.current = null;
    }

    const results = await Promise.allSettled([
      syncProfileAndGoalsInternal(),
      syncFoodAndSummaryInternal(targetDate),
      syncWorkoutsInternal(),
      syncWeightsInternal(),
    ]);

    const anyFailed = results.some((r) => r.status === 'rejected' || r.value === false);
    if (!anyFailed) {
      syncRetryCountRef.current = 0;
      setSyncError(null);
      return;
    }

    if (allowRetry && syncRetryCountRef.current < 2 && authStatusRef.current === 'AUTHENTICATED') {
      syncRetryCountRef.current += 1;
      syncRetryTimerRef.current = window.setTimeout(() => {
        void runInitialCloudSync(targetDate, syncRetryCountRef.current < 2);
      }, 2500);
    } else if (authStatusRef.current === 'AUTHENTICATED') {
      setSyncError('Some cloud data could not be loaded yet. Tap Retry Sync.');
    }
  }, [syncProfileAndGoalsInternal, syncFoodAndSummaryInternal, syncWorkoutsInternal, syncWeightsInternal]);

  const resyncAllData = useCallback(async () => {
    syncRetryCountRef.current = 0;
    setSyncError(null);
    await runInitialCloudSync(selectedDate, true);
  }, [runInitialCloudSync, selectedDate]);

  useEffect(() => {
    return () => {
      if (syncRetryTimerRef.current) {
        window.clearTimeout(syncRetryTimerRef.current);
      }
    };
  }, []);

  const isRetryingRef = useRef(false);

  // Core deterministic session restoration flow
  const restoreSessionAndSync = useCallback(async (forceProbe = false) => {
    const hint = getStoredSessionHint();
    if (!hint && !forceProbe) {
      // First-time load or guests: load local data immediately without UI blocking
      setData(repository.load() ?? emptyAppData);
      // Quietly probe backend once in background (waking Render first) to restore session if a valid HttpOnly refresh cookie exists
      try {
        const result = await authApi.restoreSession();
        if (result.status === 'SUCCESS') {
          pendingCookieProbeRef.current = false;
          const user = result.data.user;
          setCurrentUserSync(user);
          saveSessionHint({ name: user.name, email: user.email });
          setAuthStatus('AUTHENTICATED');
          syncRetryCountRef.current = 0;
          setSyncError(null);
          void Promise.allSettled([runInitialCloudSync(selectedDate)]);
          return;
        }
        if (result.status === 'CONNECTION_ERROR') {
          pendingCookieProbeRef.current = true;
        } else {
          pendingCookieProbeRef.current = false;
        }
      } catch {
        pendingCookieProbeRef.current = true;
      }
      setAuthStatus('UNAUTHENTICATED');
      return;
    }

    try {
      const result = await authApi.restoreSession();
      if (result.status === 'SUCCESS') {
        pendingCookieProbeRef.current = false;
        autoReconnectAttemptsRef.current = 0;
        const user = result.data.user;
        setCurrentUserSync(user);
        saveSessionHint({ name: user.name, email: user.email });
        // Immediately promote to AUTHENTICATED so UI is responsive without waterfall delay
        setAuthStatus('AUTHENTICATED');
        syncRetryCountRef.current = 0;
        setSyncError(null);
        // Eagerly prefetch verified cloud data in parallel in the background
        void Promise.allSettled([runInitialCloudSync(selectedDate)]);
      } else if (result.status === 'UNAUTHENTICATED') {
        pendingCookieProbeRef.current = false;
        autoReconnectAttemptsRef.current = 0;
        saveSessionHint(null);
        setCurrentUserSync(null);
        setDailySummary(null);
        setSyncError(null);
        setData(repository.load() ?? emptyAppData);
        setAuthStatus('UNAUTHENTICATED');
      } else {
        // CONNECTION_ERROR: Server offline or timeout — PRESERVE STATE and do NOT wipe session!
        setAuthStatus('CONNECTION_ERROR');
        setIsFoodLoading(false);
        setData((current) => {
          if (current.entries.length === 0) {
            const cached = repository.load();
            if (cached && cached.entries.length > 0) {
              return cached;
            }
          }
          return current;
        });
        if (!isRetryingRef.current) {
          pushToast({
            tone: 'error',
            title: 'Cloud connection unavailable',
            detail: 'Trying to reconnect automatically in the background…',
          });
        }
      }
    } catch {
      setAuthStatus('CONNECTION_ERROR');
      setIsFoodLoading(false);
    }
  }, [runInitialCloudSync, selectedDate, pushToast, setAuthStatus, setCurrentUserSync]);

  // Run session restoration once on initial app mount
  useEffect(() => {
    if (hasRestoredRef.current) return;
    hasRestoredRef.current = true;
    void restoreSessionAndSync();
  }, [restoreSessionAndSync]);

  // Hook global session expiration handler (only for genuine 401s when authenticated)
  useEffect(() => {
    setOnSessionExpired(() => {
      pendingCookieProbeRef.current = false;
      autoReconnectAttemptsRef.current = 0;
      saveSessionHint(null);
      setCurrentUserSync(null);
      setDailySummary(null);
      setSyncError(null);
      repository.clear();
      setData(emptyAppData);
      setAuthStatus('UNAUTHENTICATED');
      pushToast({ tone: 'info', title: 'Session expired', detail: 'Please sign in again to sync with your account.' });
    });
    return () => setOnSessionExpired(null);
  }, [pushToast, setAuthStatus, setCurrentUserSync]);

  // Synchronize food entries ONLY when selectedDate actually changes in an authenticated session
  const prevSelectedDateRef = useRef(selectedDate);
  useEffect(() => {
    if (prevSelectedDateRef.current === selectedDate) {
      return;
    }
    prevSelectedDateRef.current = selectedDate;
    if (currentUserRef.current && authStatus === 'AUTHENTICATED') {
      void refreshFoodAndSummary(selectedDate);
    }
  }, [selectedDate, authStatus, refreshFoodAndSummary]);

  const retryConnection = useCallback(async (isAuto = false) => {
    if (isRetryingRef.current) return;
    isRetryingRef.current = true;
    if (isAuto) {
      setIsAutoReconnecting(true);
    } else {
      autoReconnectAttemptsRef.current = 0;
    }
    setAuthStatus('INITIALIZING');
    try {
      await restoreSessionAndSync(true);
    } finally {
      isRetryingRef.current = false;
      setIsAutoReconnecting(false);
    }
  }, [restoreSessionAndSync, setAuthStatus]);

  // Bounded automatic background recovery when CONNECTION_ERROR occurs (e.g., cold start > 120s or temporary drop)
  useEffect(() => {
    if (authStatus !== 'CONNECTION_ERROR' || !currentUserRef.current) {
      return;
    }
    const delays = [4000, 8000, 12000, 20000, 30000];
    if (autoReconnectAttemptsRef.current >= delays.length) {
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return;
    }

    const waitMs = delays[autoReconnectAttemptsRef.current];
    const timer = window.setTimeout(() => {
      if (document.visibilityState === 'hidden') return;
      autoReconnectAttemptsRef.current += 1;
      void retryConnection(true);
    }, waitMs);

    return () => window.clearTimeout(timer);
  }, [authStatus, retryConnection]);

  // Recover automatically on network restore, mobile PWA foreground switch, and foreground keep-alive
  useEffect(() => {
    const handleOnline = () => {
      if (authStatusRef.current === 'CONNECTION_ERROR' && currentUserRef.current) {
        autoReconnectAttemptsRef.current = 0;
        void retryConnection(true);
      } else if (authStatusRef.current === 'UNAUTHENTICATED' && pendingCookieProbeRef.current && !currentUserRef.current) {
        void restoreSessionAndSync();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        return;
      }

      const hiddenDuration = hiddenAtRef.current ? Date.now() - hiddenAtRef.current : 0;
      hiddenAtRef.current = null;

      if (authStatusRef.current === 'CONNECTION_ERROR' && currentUserRef.current) {
        autoReconnectAttemptsRef.current = 0;
        void retryConnection(true);
      } else if (authStatusRef.current === 'UNAUTHENTICATED' && pendingCookieProbeRef.current && !currentUserRef.current) {
        void restoreSessionAndSync();
      } else if (authStatusRef.current === 'AUTHENTICATED' && currentUserRef.current && hiddenDuration >= 120_000) {
        // Mobile PWA / tab returned from background after >= 2 min:
        // Ensure backend is awake & refresh token proactively if JWT is close to expiry
        void (async () => {
          if (isAccessTokenExpiringSoon(120_000)) {
            const refreshed = await authApi.restoreSession();
            if (refreshed.status === 'CONNECTION_ERROR') {
              setAuthStatus('CONNECTION_ERROR');
              return;
            }
            if (refreshed.status === 'UNAUTHENTICATED') {
              pendingCookieProbeRef.current = false;
              autoReconnectAttemptsRef.current = 0;
              saveSessionHint(null);
              setCurrentUserSync(null);
              setDailySummary(null);
              setSyncError(null);
              repository.clear();
              setData(emptyAppData);
              setAuthStatus('UNAUTHENTICATED');
              return;
            }
          }
          if (syncError || hiddenDuration >= 600_000) {
            void resyncAllData();
          }
        })();
      }
    };

    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [retryConnection, restoreSessionAndSync, resyncAllData, setAuthStatus, setCurrentUserSync, syncError]);

  // Active foreground keep-alive ping every 10 minutes so Render Free Tier stays awake while user has the app open
  useEffect(() => {
    if (authStatus !== 'AUTHENTICATED') return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void pingHealth();
      }
    }, 600_000);
    return () => window.clearInterval(interval);
  }, [authStatus]);

  const saveProfile = useCallback(async (profile: UserProfile): Promise<UserProfile> => {
    const currentSeq = ++profileRequestSeq.current;
    if (currentUser) {
      const req = toBackendProfileRequest(profile);
      const res = await profileApi.update(req);
      const updated = toFrontendProfile(res);
      if (currentSeq === profileRequestSeq.current) {
        setData((current) => ({ ...current, profile: updated }));
        setCurrentUser((current) => (current ? { ...current, name: updated.name, email: updated.email || current.email } : null));
      }
      return updated;
    } else {
      setData((current) => ({ ...current, profile }));
      return profile;
    }
  }, [currentUser]);

  const saveGoal = useCallback(async (goal: Omit<NutritionGoal, 'id'>, existingId?: string): Promise<NutritionGoal> => {
    if (currentUser) {
      const req = toBackendGoalRequest(goal);
      let res;
      if (existingId) {
        res = await goalsApi.update(existingId, req);
      } else {
        const found = data.goals.find((item) => item.effectiveFrom === goal.effectiveFrom);
        if (found) {
          res = await goalsApi.update(found.id, req);
        } else {
          res = await goalsApi.create(req);
        }
      }
      const savedGoal = toFrontendGoal(res);
      setData((current) => {
        const goals = [...current.goals.filter((item) => item.id !== savedGoal.id), savedGoal]
          .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
        return { ...current, goals };
      });
      return savedGoal;
    } else {
      const savedGoal: NutritionGoal = { ...goal, id: existingId || makeId() };
      setData((current) => {
        const goals = [...current.goals.filter((item) => item.id !== savedGoal.id), savedGoal]
          .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
        return { ...current, goals };
      });
      return savedGoal;
    }
  }, [currentUser, data.goals]);

  const deleteGoal = useCallback(async (id: string): Promise<void> => {
    if (currentUser) {
      await goalsApi.delete(id);
    }
    setData((current) => ({
      ...current,
      goals: current.goals.filter((item) => item.id !== id),
    }));
  }, [currentUser]);

  const saveFoodEntry = useCallback(async (entry: Omit<FoodEntry, 'id'>, existingId?: string): Promise<FoodEntry> => {
    if (currentUser) {
      const existingEntry = existingId ? data.entries.find((e) => e.id === existingId) : null;
      const oldDate = existingEntry?.date;

      const req = toBackendFoodEntryRequest(entry);
      const res = existingId
        ? await foodApi.update(existingId, req)
        : await foodApi.create(req);
      const saved = toFrontendFoodEntry(res);

      setData((current) => ({
        ...current,
        entries: [saved, ...current.entries.filter((item) => item.id !== saved.id)],
      }));

      try {
        if (saved.date === selectedDate) {
          const summaryRes = await nutritionApi.getDailySummary(saved.date);
          setDailySummary(summaryRes);
        } else if (oldDate === selectedDate) {
          const oldSummaryRes = await nutritionApi.getDailySummary(oldDate);
          setDailySummary(oldSummaryRes);
        }
      } catch {
        // Silently preserve local state
      }

      return saved;
    } else {
      const saved: FoodEntry = { ...entry, id: existingId || makeId() };
      setData((current) => ({
        ...current,
        entries: [saved, ...current.entries.filter((item) => item.id !== saved.id)],
      }));
      return saved;
    }
  }, [currentUser, selectedDate]);

  const duplicateFood = useCallback(async (id: string, date?: string, meal?: MealCategory): Promise<FoodEntry> => {
    if (currentUser) {
      const res = await foodApi.duplicate(id, { date, meal });
      const duplicated = toFrontendFoodEntry(res);

      setData((current) => ({
        ...current,
        entries: [duplicated, ...current.entries.filter((item) => item.id !== duplicated.id)],
      }));

      try {
        const summaryRes = await nutritionApi.getDailySummary(duplicated.date);
        if (duplicated.date === selectedDate) {
          setDailySummary(summaryRes);
        }
      } catch {
        // Silently preserve local state
      }

      return duplicated;
    } else {
      const target = data.entries.find((item) => item.id === id);
      const duplicated: FoodEntry = {
        ...(target ?? {
          date: date ?? selectedDate,
          meal: meal ?? 'breakfast',
          name: 'Food',
          quantity: 1,
          unit: 'serving',
          nutrition: { calories: 0, protein: 0, carbohydrates: 0, fat: 0, fiber: 0 },
          source: 'manual',
        }),
        id: makeId(),
        date: date ?? target?.date ?? selectedDate,
        meal: meal ?? target?.meal ?? 'breakfast',
        name: target ? `${target.name} (copy)` : 'Food (copy)',
        notes: target?.notes ? `Copied: ${target.notes}` : undefined,
      };

      setData((current) => ({
        ...current,
        entries: [duplicated, ...current.entries],
      }));
      return duplicated;
    }
  }, [currentUser, data.entries, selectedDate]);

  const removeFood = useCallback(async (id: string): Promise<void> => {
    const entry = data.entries.find((item) => item.id === id);
    if (currentUser) {
      await foodApi.delete(id);
    }
    setData((current) => ({
      ...current,
      entries: current.entries.filter((item) => item.id !== id),
    }));
    if (currentUser && entry?.date) {
      try {
        const summaryRes = await nutritionApi.getDailySummary(entry.date);
        if (entry.date === selectedDate) {
          setDailySummary(summaryRes);
        }
      } catch {
        // Silently preserve local state
      }
    }
  }, [currentUser, data.entries, selectedDate]);

  const addFood = useCallback((entry: FoodEntry) => {
    void saveFoodEntry(entry, entry.id);
  }, [saveFoodEntry]);

  const login = useCallback(async (credentials: LoginRequest) => {
    const res = await authApi.login(credentials);
    pendingCookieProbeRef.current = false;
    autoReconnectAttemptsRef.current = 0;
    syncRetryCountRef.current = 0;
    repository.clear();
    saveSessionHint({ name: res.user.name, email: res.user.email });
    setData(emptyAppData);
    setSyncError(null);
    setCurrentUserSync(res.user);
    setAuthStatus('AUTHENTICATED');
    void Promise.allSettled([runInitialCloudSync(selectedDate)]);
    pushToast({ tone: 'success', title: `Welcome back, ${res.user.name.split(' ')[0]}` });
  }, [pushToast, runInitialCloudSync, selectedDate, setAuthStatus, setCurrentUserSync]);

  const registerUser = useCallback(async (req: RegisterRequest) => {
    const res = await authApi.register(req);
    pendingCookieProbeRef.current = false;
    autoReconnectAttemptsRef.current = 0;
    syncRetryCountRef.current = 0;
    repository.clear();
    saveSessionHint({ name: res.user.name, email: res.user.email });
    setData(emptyAppData);
    setSyncError(null);
    setCurrentUserSync(res.user);
    setAuthStatus('AUTHENTICATED');
    void Promise.allSettled([runInitialCloudSync(selectedDate)]);
    pushToast({ tone: 'success', title: `Welcome to NutriTrack, ${res.user.name.split(' ')[0]}` });
  }, [pushToast, runInitialCloudSync, selectedDate, setAuthStatus, setCurrentUserSync]);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      pendingCookieProbeRef.current = false;
      autoReconnectAttemptsRef.current = 0;
      syncRetryCountRef.current = 0;
      saveSessionHint(null);
      setCurrentUserSync(null);
      setDailySummary(null);
      setSyncError(null);
      repository.clear();
      setData(emptyAppData);
      setAuthStatus('UNAUTHENTICATED');
      pushToast({ tone: 'info', title: 'Signed out', detail: 'Switched to clean guest mode.' });
    }
  }, [pushToast, setAuthStatus, setCurrentUserSync]);

  const openAuthModal = useCallback((mode: 'login' | 'register' = 'login') => {
    setAuthModal({ open: true, mode });
  }, []);

  const closeAuthModal = useCallback(() => {
    setAuthModal((current) => ({ ...current, open: false }));
  }, []);

  const openFoodModal = useCallback((date = selectedDate, meal: MealCategory = 'breakfast', entry: FoodEntry | null = null) => {
    setAddFoodModal({ open: true, date, meal, entry });
  }, [selectedDate]);

  const closeFoodModal = useCallback(() => setAddFoodModal((current) => ({ ...current, open: false, entry: null })), []);

  const saveWorkout = useCallback(async (workout: WorkoutSession): Promise<WorkoutSession> => {
    if (currentUser) {
      const req = toBackendWorkoutRequest(workout);
      const exists = data.workouts.some((w) => w.id === workout.id);
      const res = exists
        ? await workoutApi.update(workout.id, req)
        : await workoutApi.create(req);
      const saved = toFrontendWorkoutSession(res);

      setData((current) => ({
        ...current,
        workouts: [saved, ...current.workouts.filter((item) => item.id !== saved.id)],
      }));

      try {
        const summaryRes = await nutritionApi.getDailySummary(saved.date);
        if (saved.date === selectedDate) {
          setDailySummary(summaryRes);
        }
      } catch {
        // Silently preserve local state
      }

      return saved;
    } else {
      const saved: WorkoutSession = { ...workout, id: workout.id || makeId() };
      setData((current) => ({
        ...current,
        workouts: [saved, ...current.workouts.filter((item) => item.id !== saved.id)],
      }));
      return saved;
    }
  }, [currentUser, data.workouts, selectedDate]);

  const removeWorkout = useCallback(async (id: string): Promise<void> => {
    const target = data.workouts.find((w) => w.id === id);
    if (currentUser) {
      await workoutApi.delete(id);
    }
    setData((current) => ({
      ...current,
      workouts: current.workouts.filter((item) => item.id !== id),
    }));
    if (currentUser && target?.date) {
      try {
        const summaryRes = await nutritionApi.getDailySummary(target.date);
        if (target.date === selectedDate) {
          setDailySummary(summaryRes);
        }
      } catch {
        // Silently preserve local state
      }
    }
  }, [currentUser, data.workouts, selectedDate]);

  const saveWeight = useCallback(async (weight: Omit<WeightLog, 'id'>, existingId?: string): Promise<WeightLog> => {
    if (currentUser) {
      const req = toBackendWeightRequest(weight);
      const res = existingId
        ? await weightApi.update(existingId, req)
        : await weightApi.create(req);
      const saved = toFrontendWeightLog(res);

      setData((current) => ({
        ...current,
        weights: [saved, ...current.weights.filter((item) => item.id !== saved.id)],
        profile: current.profile
          ? { ...current.profile, currentWeightKg: saved.weightKg, profileUpdatedAt: todayISO() }
          : current.profile,
      }));
      return saved;
    } else {
      const saved: WeightLog = { ...weight, id: existingId || makeId() };
      setData((current) => ({
        ...current,
        weights: [saved, ...current.weights.filter((item) => item.id !== saved.id)],
        profile: current.profile
          ? { ...current.profile, currentWeightKg: saved.weightKg, profileUpdatedAt: todayISO() }
          : current.profile,
      }));
      return saved;
    }
  }, [currentUser]);

  const removeWeight = useCallback(async (id: string): Promise<void> => {
    if (currentUser) {
      await weightApi.delete(id);
    }
    setData((current) => ({
      ...current,
      weights: current.weights.filter((item) => item.id !== id),
    }));
  }, [currentUser]);

  const addWeight = useCallback((weight: WeightLog) => {
    void saveWeight(weight, weight.id);
  }, [saveWeight]);

  const value = useMemo<AppContextValue>(() => ({
    data, setData, selectedDate, setSelectedDate,
    dailySummary, isFoodLoading, isWorkoutsLoading, isWeightsLoading,
    addFoodModal, openFoodModal, closeFoodModal,
    authModal, openAuthModal, closeAuthModal,
    currentUser, authStatus, isAuthenticated, isAuthLoading, isAutoReconnecting, syncError, wakeState, retryConnection, resyncAllData,
    login, register: registerUser, logout,
    saveProfile, saveGoal, deleteGoal, refreshProfileAndGoals,
    refreshFoodAndSummary, refreshWorkouts, refreshWeights,
    saveFoodEntry, duplicateFood, removeFood, addFood,
    confirm, askConfirm: setConfirm, closeConfirm: () => setConfirm(null),
    toasts, pushToast, removeToast,
    saveWorkout, removeWorkout, saveWeight, removeWeight, addWeight,
  }), [
    data, selectedDate, dailySummary, isFoodLoading, isWorkoutsLoading, isWeightsLoading,
    addFoodModal, openFoodModal, closeFoodModal,
    authModal, openAuthModal, closeAuthModal,
    currentUser, authStatus, isAuthenticated, isAuthLoading, isAutoReconnecting, syncError, wakeState, retryConnection, resyncAllData,
    login, registerUser, logout,
    saveProfile, saveGoal, deleteGoal, refreshProfileAndGoals,
    refreshFoodAndSummary, refreshWorkouts, refreshWeights,
    saveFoodEntry, duplicateFood, removeFood, addFood,
    confirm, toasts, pushToast, removeToast,
    saveWorkout, removeWorkout, saveWeight, removeWeight, addWeight,
  ]);

  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useApp(): AppContextValue {
  const value = useContext(Context);
  if (!value) throw new Error('useApp must be used inside AppProvider');
  return value;
}
