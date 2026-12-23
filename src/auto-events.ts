import { debugLog, errorLog, Storage } from './utils';

interface AutoEventConfig {
  trackSessions: boolean;
  trackScreenViews: boolean;
  trackAppUpdates: boolean;
  trackPerformance: boolean;
  sessionTimeoutMs: number;
}

/** Whose event it is. */
export interface Identity {
  anonymousId: string;
  visitorId: string;
  userId?: string;
  provisional?: boolean;
  /** Not stored with the session. */
  userProperties?: Record<string, any>;
}

/** When an event happened, and the session and user it belongs to when not the current ones. */
export interface EventMoment {
  sessionId?: string;
  timestamp: number;
  identity?: Identity;
}

type TrackEvent = (eventName: string, properties: Record<string, any>, moment?: EventMoment) => Promise<void>;

const SESSION_KEY = '@datalyr/current_session';
/** While the app is in use its session is saved at most this often. */
const SESSION_SAVE_INTERVAL_MS = 30 * 1000;

/** A stored session also says whose it is: the user may have changed when it is reported. */
type StoredSession = SessionData & { identity?: Identity };

export interface SessionData {
  sessionId: string;
  startTime: number;
  lastActivity: number;
  screenViews: number;
  events: number;
}

export class AutoEventsManager {
  private config: AutoEventConfig;
  private currentSession: SessionData | null = null;
  private lastScreenName: string | null = null;
  // Event tracking callback
  private trackEvent: TrackEvent;
  private sessionSavedAt = 0;
  // Returns the canonical wire session id (state.sessionId from getOrCreateSessionId), so
  // session_start/session_end's session_id MATCHES every event's context.session_id and the
  // two are joinable. Without it, auto-events emitted a separate `sess_...` id no event carried.
  private getSessionId?: () => string;
  private getIdentity?: () => Identity;
  private started = false;
  /** The app's launch, as good as: the SDK reports its first session a little later. */
  private readonly createdAt = Date.now();

  constructor(
    trackEvent: TrackEvent,
    config: Partial<AutoEventConfig> = {},
    getSessionId?: () => string,
    getIdentity?: () => Identity
  ) {
    this.trackEvent = trackEvent;
    this.getIdentity = getIdentity;
    this.getSessionId = getSessionId;
    this.config = {
      trackSessions: true,
      trackScreenViews: true,
      trackAppUpdates: true,
      trackPerformance: true,
      sessionTimeoutMs: 30 * 60 * 1000, // 30 minutes
      ...config,
    };
  }

  /** Canonical session id — the wire context.session_id when a getter is wired. */
  private resolveSessionId(): string {
    const fromSdk = this.getSessionId?.();
    if (fromSdk) return fromSdk;
    // Fallback (no getter wired): keep the legacy self-generated id so nothing crashes.
    return `sess_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Initialize automatic event tracking
   */
  async initialize(): Promise<void> {
    this.started = true;
    try {
      debugLog('Initializing automatic events manager...');

      // Start session tracking
      if (this.config.trackSessions) await this.inOrder(async () => {
        // Fire session_start ONLY when the canonical session id is genuinely NEW. On a cold
        // start within 30 min of the last launch, getOrCreateSessionId() RESUMES the prior
        // context session — emitting session_start there inflated session counts and fired
        // multiple session_starts inside one context session.
        const canonicalId = this.resolveSessionId();
        const stored = await Storage.getItem<StoredSession>(SESSION_KEY);
        if (stored && stored.sessionId === canonicalId) {
          // Resume the existing session (no session_start event).
          const { identity: _, ...session } = stored;
          this.currentSession = { ...session, lastActivity: Date.now() };
          await this.saveSession();
          debugLog('Session resumed (context session unchanged):', canonicalId);
        } else {
          // close out the PREVIOUS session before opening a new one.
          //
          // A stored session with a different canonical id is one that already
          // ended — the app was backgrounded and then killed, or simply left for
          // longer than the timeout, so `handleSessionTimeout` never fired (its
          // timer only runs while the app is alive) and `handleAppForeground`'s
          // end-and-restart path was never reached either. This branch used to
          // abandon it silently, which is why only **7.3%** of sessions ever got
          // a `session_end` (measured 2026-07-25 on ws 0980fb33: 106,913
          // session_start vs 7,782 session_end over 7 days; 2.6–7.2% elsewhere).
          // Session duration was therefore uncomputable for ~93% of sessions.
          //
          // endSession() stamps both `duration_ms` and the event `timestamp`
          // from the session's own `lastActivity`, NOT from now — so the
          // recovered event is correctly BACK-DATED to when the session actually
          // stopped, no matter how long the app was closed. That is what makes
          // recovering it at the next launch honest rather than a fabricated
          // duration.
          //
          // Deliberately does NOT change session semantics: a session is still a
          // 30-minute idle window, a brief background/foreground still resumes
          // the same session, and session counts are unaffected. The only change
          // is that a session which already ended now reports that it ended.
          if (stored) {
            const recovered = this.currentSession;
            const { identity, ...session } = stored;
            this.currentSession = session;
            // Reported as its own user when the ids have changed since (a reset() or an
            // account switch before this ran). Else as the current one: it is the same person.
            const changed = identity && identity.anonymousId !== this.getIdentity?.().anonymousId;
            await this.endSession(changed ? identity : undefined);
            this.currentSession = recovered;
          }
          await this.startSession(this.createdAt);
        }
        this.setupSessionMonitoring();
      });

      // Auto events: session_start, session_end only
      // app_install is tracked by the SDK directly, not via AutoEventsManager

      debugLog('Automatic events manager initialized');

    } catch (error) {
      errorLog('Failed to initialize automatic events manager:', error as Error);
    }
  }

  /**
   * Session changes one after the other: two "active" events close together, or a reset()
   * during one, must not end or start the same session twice. A change that has nothing to
   * wait for starts at once, so destroy() still reaches trackEvent before the SDK stops.
   */
  private changing: Promise<void> | null = null;
  private inOrder(change: () => Promise<void>): Promise<void> {
    const run = this.changing ? this.changing.then(change, change) : change();
    this.changing = run;
    const done = () => { if (this.changing === run) this.changing = null; };
    run.then(done, done);
    return run;
  }

  /**
   * Start a new session
   */
  private async startSession(startTime = Date.now()): Promise<void> {
    try {
      // Use the canonical wire session id so session_start/end join to the session's events.
      const sessionId = this.resolveSessionId();

      this.currentSession = {
        sessionId,
        startTime,
        lastActivity: Date.now(),
        screenViews: 0,
        events: 0,
      };

      // Save session to storage
      await this.saveSession();

      // Track session start event
      await this.trackEvent('session_start', {
        session_id: sessionId,
        timestamp: startTime,
        // The same session never counts twice, e.g. when it goes on after endSession().
        event_id: `session_start_${sessionId}`,
      }, { sessionId, timestamp: startTime });

      debugLog('Session started:', sessionId);

    } catch (error) {
      errorLog('Error starting session:', error as Error);
    }
  }

  private async saveSession(): Promise<void> {
    this.sessionSavedAt = Date.now();
    if (!this.currentSession) return;
    const stored: StoredSession = { ...this.currentSession };
    if (this.getIdentity) stored.identity = { ...this.getIdentity(), userProperties: undefined };
    await Storage.setItem(SESSION_KEY, stored);
  }

  /**
   * The user did something. The session is also saved from time to time, so that one ended by
   * an app kill is reported at the next launch with its real length and counts.
   */
  private recordActivity(): void {
    if (!this.currentSession) return;
    const now = Date.now();
    this.currentSession.lastActivity = now;
    if (Math.abs(now - this.sessionSavedAt) >= SESSION_SAVE_INTERVAL_MS) void this.saveSession();
  }

  /**
   * End current session, as `identity` when that is not the current user
   */
  private async endSession(identity?: Identity): Promise<void> {
    try {
      if (!this.currentSession) return;

      // Duration is measured to LAST ACTIVITY, not "now" (the foreground-return moment) —
      // endSession() is reached after the 30-min timeout when the user comes back, so
      // `now` would include the entire background gap (e.g. a 2-min session that resumes
      // the next day reported ~24h). Stamp the session_end timestamp from lastActivity too.
      const endTime = this.currentSession.lastActivity;
      const duration = Math.max(0, endTime - this.currentSession.startTime);

      // Stored as it is reported: if the app is killed before the removal below, the next
      // launch sends the same event id again and the server ignores it.
      void this.saveSession();

      // Track session end event
      await this.trackEvent('session_end', {
        session_id: this.currentSession.sessionId,
        duration_ms: duration,
        duration_seconds: Math.round(duration / 1000),
        pageviews: this.currentSession.screenViews,
        events: this.currentSession.events,
        timestamp: endTime,
        event_id: `session_end_${this.currentSession.sessionId}_${endTime}`,
      }, { sessionId: this.currentSession.sessionId, timestamp: endTime, identity });

      debugLog('Session ended:', {
        sessionId: this.currentSession.sessionId,
        duration: duration / 1000,
        screenViews: this.currentSession.screenViews,
      });

      this.currentSession = null;
      await Storage.removeItem(SESSION_KEY);

    } catch (error) {
      errorLog('Error ending session:', error as Error);
    }
  }

  /**
   * Setup session monitoring (app state changes).
   * The SDK's AppState listener calls handleAppForeground / handleAppBackground.
   */
  private setupSessionMonitoring(): void {
    try {
      debugLog('Session monitoring set up (requires React Native AppState)');

    } catch (error) {
      errorLog('Error setting up session monitoring:', error as Error);
    }
  }

  /**
   * Handle app coming to foreground (optimized - less noise)
   */
  async handleAppForeground(): Promise<void> {
    // Before initialize() a new session would be stored over one that is not reported yet.
    if (!this.config.trackSessions || !this.started) return;
    await this.inOrder(() => this.resumeOrStartSession());
  }

  private async resumeOrStartSession(): Promise<void> {
    try {
      if (this.currentSession) {
        const timeSinceLastActivity = Date.now() - this.currentSession.lastActivity;
        const replaced = this.getSessionId !== undefined && this.resolveSessionId() !== this.currentSession.sessionId;

        if (timeSinceLastActivity > this.config.sessionTimeoutMs || replaced) {
          // Session expired (or the SDK's events already carry another id), end old and start new
          await this.endSession();
          await this.startSession();
        } else {
          // Resume existing session - just update activity time, don't track event
          this.currentSession.lastActivity = Date.now();
          debugLog('Session resumed after', timeSinceLastActivity, 'ms');
        }
      } else {
        // No active session, start new one
        await this.startSession();
      }
    } catch (error) {
      errorLog('Error handling app foreground:', error as Error);
    }
  }

  /**
   * Handle app going to background (optimized - less noise)
   */
  async handleAppBackground(): Promise<void> {
    try {
      if (this.currentSession) {
        // Just update last activity time - don't track background event. Saved now: the
        // system may end the app at any moment from here.
        this.currentSession.lastActivity = Date.now();
        await this.saveSession();
        debugLog('App backgrounded, session updated');
      }
    } catch (error) {
      errorLog('Error handling app background:', error as Error);
    }
  }

  /**
   * Update session counters for a screen view.
   * The actual pageview event is fired by the SDK's screen() method —
   * this only updates internal session state to avoid double-firing.
   */
  async recordScreenView(screenName: string): Promise<void> {
    try {
      if (!this.config.trackScreenViews) return;

      // Don't count the same screen twice in a row
      if (this.lastScreenName === screenName) return;

      // Update session counters (no event fired here)
      if (this.currentSession) {
        this.currentSession.screenViews++;
        this.recordActivity();
      }

      this.lastScreenName = screenName;
      debugLog('Screen view counted:', screenName);

    } catch (error) {
      errorLog('Error updating screen view:', error as Error);
    }
  }

  /**
   * Get session data to enrich a pageview event.
   * Called by the SDK's screen() method *before* recordScreenView(),
   * so we add 1 to account for the current view being tracked.
   */
  getScreenViewEnrichment(): Record<string, any> | null {
    if (!this.currentSession) return null;
    return {
      session_id: this.currentSession.sessionId,
      pageviews_in_session: this.currentSession.screenViews + 1,
      previous_screen: this.lastScreenName,
    };
  }

  /**
   * Track app launch performance
   */
  /**
   * Track custom automatic event (called by SDK)
   * Updates session counters for activity tracking
   */
  async onEvent(eventName: string): Promise<void> {
    try {
      if (this.currentSession) {
        this.currentSession.events++;
        this.recordActivity();
      }
    } catch (error) {
      errorLog('Error handling automatic event:', error as Error);
    }
  }

  /**
   * Get current session info
   */
  getCurrentSession(): SessionData | null {
    return this.currentSession;
  }

  /**
   * Force end current session
   */
  async forceEndSession(): Promise<void> {
    await this.inOrder(() => this.endSession());
  }

  /**
   * The user leaves: their session ends as theirs, `rotate` makes the new ids, and the next
   * user's session starts. One step, so that an "active" event in between cannot continue the
   * old session under the new ids. Before initialize() only the ids change; initialize() then
   * reports the stored session as the user it was stored with.
   */
  async replaceSession(identity: () => Identity, rotate: () => Promise<void>): Promise<void> {
    await this.inOrder(async () => {
      await this.endSession(identity());
      await rotate();
      if (this.config.trackSessions && this.started) await this.startSession();
    });
  }

  /**
   * Update configuration
   */
  updateConfig(newConfig: Partial<AutoEventConfig>): void {
    this.config = { ...this.config, ...newConfig };
    debugLog('Auto-events config updated:', this.config);
  }

  /**
   * Cleanup and destroy
   */
  destroy(): void {
    try {
      // End current session
      if (this.currentSession) {
        void this.inOrder(() => this.endSession());
      }
      
      debugLog('Auto-events manager destroyed');

    } catch (error) {
      errorLog('Error destroying auto-events manager:', error as Error);
    }
  }
}

// Export singleton instance (will be initialized by main SDK)
export let autoEventsManager: AutoEventsManager | null = null;

export const createAutoEventsManager = (
  trackEvent: TrackEvent,
  config?: Partial<AutoEventConfig>,
  getSessionId?: () => string
): AutoEventsManager => {
  autoEventsManager = new AutoEventsManager(trackEvent, config, getSessionId);
  return autoEventsManager;
}; 