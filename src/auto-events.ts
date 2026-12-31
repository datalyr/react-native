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
  /** The attribution of that user, when the current one is not theirs. */
  attribution?: Record<string, any>;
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
  private destroyed = false;
  private inBackground = false;
  /** The app's launch, as good as: the SDK reports its first session a little later. */
  private firstStart = Date.now();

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
        const stored = await Storage.getItem<StoredSession>(SESSION_KEY);
        const canonicalId = this.resolveSessionId(); // not earlier: a reset() changes it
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
          // abandon it silently, so most sessions never got a `session_end`.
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
            const { identity, ...session } = stored;
            // Reported as its own user when the ids have changed since (a reset() or an
            // account switch before this ran). Else as the current one: it is the same person.
            const changed = identity && identity.anonymousId !== this.getIdentity?.().anonymousId;
            await this.endSession(session, changed ? identity : undefined);
          }
          if (!this.currentSession) await this.startSession(this.firstStart);
        }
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
  private async startSession(startTime = Date.now(), again = false): Promise<void> {
    // Its start would not be stored, and the next launch would go on with a session without one.
    if (this.destroyed) return;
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

      // Track session start event. Before the session is stored: after a kill in between, the
      // next launch sends it again with the same event id.
      await this.trackEvent('session_start', {
        session_id: sessionId,
        timestamp: startTime,
        // The same session never counts twice, e.g. when it goes on after endSession().
        event_id: `session_start_${sessionId}${again ? `_${startTime}` : ''}`,
      }, { sessionId, timestamp: startTime });
      await this.saveSession();

      debugLog('Session started:', sessionId);

    } catch (error) {
      errorLog('Error starting session:', error as Error);
    }
  }

  private async saveSession(session = this.currentSession, identity = this.getIdentity?.()): Promise<void> {
    if (!session) return;
    this.sessionSavedAt = Date.now();
    const stored: StoredSession = { ...session };
    if (identity) stored.identity = { ...identity, userProperties: undefined };
    await Storage.setItem(SESSION_KEY, stored);
  }

  /**
   * The app has been away for longer than the timeout: the session ended when it was left. An
   * event before our own "active" event (a link, a push, the app's own handler) must not
   * continue it, or it would last all the time in between.
   */
  isOver(): boolean {
    return this.inBackground && this.currentSession !== null &&
      Date.now() - this.currentSession.lastActivity > this.config.sessionTimeoutMs;
  }

  /**
   * The user did something. The session is also saved from time to time, so that one ended by
   * an app kill is reported at the next launch with its real length and counts.
   */
  private recordActivity(count: 'events' | 'screenViews'): void {
    const session = this.currentSession;
    if (!session) return;
    if (this.isOver()) return;
    const now = Date.now();
    session[count]++;
    session.lastActivity = now;
    if (Math.abs(now - this.sessionSavedAt) >= SESSION_SAVE_INTERVAL_MS) void this.saveSession();
  }

  /**
   * End a session, as `identity` when that is not the current user
   */
  private async endSession(session = this.currentSession, identity?: Identity): Promise<void> {
    try {
      // Destroyed while this had to wait: the next launch reports the stored session.
      if (!session || this.destroyed) return;
      if (session === this.currentSession) this.currentSession = null;

      // Duration is measured to LAST ACTIVITY, not "now" (the foreground-return moment) —
      // endSession() is reached after the 30-min timeout when the user comes back, so
      // `now` would include the entire background gap (e.g. a 2-min session that resumes
      // the next day reported ~24h). Stamp the session_end timestamp from lastActivity too.
      const { sessionId, lastActivity: endTime, screenViews, events } = session;
      const duration = Math.max(0, endTime - session.startTime);

      // Stored as it is reported: if the app is killed before the removal below, the next
      // launch sends the same event id again and the server ignores it.
      void this.saveSession(session, identity);

      // Track session end event
      await this.trackEvent('session_end', {
        session_id: sessionId,
        duration_ms: duration,
        duration_seconds: Math.round(duration / 1000),
        pageviews: screenViews,
        events,
        timestamp: endTime,
        event_id: `session_end_${sessionId}_${endTime}`,
      }, { sessionId, timestamp: endTime, identity });

      debugLog('Session ended:', { sessionId, duration: duration / 1000, screenViews });

      await Storage.removeItem(SESSION_KEY);

    } catch (error) {
      errorLog('Error ending session:', error as Error);
    }
  }

  /**
   * Handle app coming to foreground (optimized - less noise)
   */
  async handleAppForeground(): Promise<void> {
    // Before initialize() a new session would be stored over one that is not reported yet.
    const resumed = this.config.trackSessions && this.started
      ? this.inOrder(() => this.resumeOrStartSession()) : undefined;
    this.inBackground = false; // not after waiting: the app may have been left again by then
    await resumed;
  }

  private async resumeOrStartSession(): Promise<void> {
    try {
      if (this.currentSession) {
        const timeSinceLastActivity = Date.now() - this.currentSession.lastActivity;
        const replaced = this.getSessionId !== undefined && this.resolveSessionId() !== this.currentSession.sessionId;

        if (timeSinceLastActivity > this.config.sessionTimeoutMs || replaced) {
          // Session expired (or the SDK's events already carry another id), end old and start new
          await this.endSession();
          // With a sessionTimeoutMs under 30 minutes the id stays, but this is a new session.
          await this.startSession(undefined, !replaced);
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
    const over = this.isOver(); // back for only a moment
    this.inBackground = true;
    if (over) return;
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
      this.recordActivity('screenViews');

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
   * Track custom automatic event (called by SDK)
   * Updates session counters for activity tracking
   */
  async onEvent(eventName: string): Promise<void> {
    try {
      this.recordActivity('events');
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
   * The user leaves, and the SDK changes the ids right after this call: their session ends as
   * theirs and the next user's starts. Before initialize() there is nothing to do here: it
   * reports the stored session as the user it was stored with, and starts the new one.
   */
  async replaceSession(leaving: Identity): Promise<void> {
    const session = this.currentSession;
    this.currentSession = null;
    this.firstStart = Date.now();
    await this.inOrder(async () => {
      await this.endSession(session, leaving);
      if (this.config.trackSessions && this.started && !this.currentSession) await this.startSession();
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
      this.destroyed = true;
      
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