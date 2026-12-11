/**
 * ChameleonBG v2.2.0 — Deterministic Video & Audio Playback State Manager (`video-manager.js`)
 *
 * Implements an explicit, multi-variable playback and audio state model:
 * - Distinguishes user-selected mute preference from browser autoplay rejection (NotAllowedError).
 * - Distinguishes user pause from global pause and document visibility pause.
 * - Enforces exactly one audible ChameleonBG background video per tab (audio focus arbitration).
 * - Provides an in-page, extension-owned audio activation overlay that executes play() + unmute
 *   synchronously inside a real webpage user gesture to satisfy Firefox autoplay policy.
 * - Zero innerHTML usage; safe DOM APIs throughout.
 */

(function (globalScope) {
  "use strict";

  function normalizeVolume(val, fallback = 35) {
    const num = Number(val);
    return Number.isFinite(num) ? Math.max(0, Math.min(100, num)) : fallback;
  }

  class VideoPlaybackManager {
    constructor(options = {}) {
      this.document = options.document || (typeof document !== "undefined" ? document : null);
      this.window = options.window || (typeof window !== "undefined" ? window : null);
      this.onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;

      // Map<compId, ComponentVideoState>
      this.components = new Map();
      this.audibleOwnerCompId = null;
      this.mixedAudioEnabled = options.mixedAudioEnabled !== false;
      this.pausedGlobally = false;
      this.pausedByVisibility = false;
      this.documentAudioAllowed = false;

      // In-page audio prompt element (Shadow DOM or direct safe node)
      this.inPageAudioPromptHost = null;
      this.audioRequestSequence = 0;
      this._gestureListenersBound = false;
      this._onUserInteraction = null;
    }

    hasVideoWaitingForGesture() {
      for (const st of this.components.values()) {
        if (st && (st.waitingForGesture || st.audioBlockedByPolicy)) {
          return true;
        }
      }
      return false;
    }

    syncDocumentGestureCapture() {
      if (this.hasVideoWaitingForGesture()) {
        this.bindDocumentGestureCapture();
      } else {
        this.unbindDocumentGestureCapture();
      }
    }

    bindDocumentGestureCapture() {
      if (!this.document || this._gestureListenersBound) return;
      if (typeof this.document.addEventListener !== "function") return;
      if (!this._onUserInteraction) {
        this._onUserInteraction = (e) => {
          if (e && e.type === "keydown") {
            const k = typeof e.key === "string" ? e.key : "";
            if (
              k === "Shift" || k === "Control" || k === "Alt" || k === "Meta" ||
              k === "Tab" || k === "Escape" || k === "CapsLock" || k.startsWith("Arrow")
            ) {
              return;
            }
          }
          this.documentAudioAllowed = true;
          this.rebalanceAudioPlayback();
          for (const st of this.components.values()) {
            if (
              st &&
              st.videoEl &&
              st.videoEl.isConnected !== false &&
              st.isEligibleForPlayback !== false &&
              !st.pausedGlobally &&
              !st.pausedByVisibility &&
              !st.pausedByUser &&
              st.playbackDesired &&
              !st.isUnloaded &&
              st.videoEl.paused
            ) {
              this.applyStateToElement(st);
            }
          }
          this.syncDocumentGestureCapture();
        };
      }
      this.document.addEventListener("pointerdown", this._onUserInteraction, { capture: true, passive: true });
      this.document.addEventListener("keydown", this._onUserInteraction, { capture: true, passive: true });
      this._gestureListenersBound = true;
    }

    unbindDocumentGestureCapture() {
      if (!this.document || !this._gestureListenersBound) return;
      if (typeof this.document.removeEventListener === "function" && this._onUserInteraction) {
        this.document.removeEventListener("pointerdown", this._onUserInteraction, { capture: true });
        this.document.removeEventListener("keydown", this._onUserInteraction, { capture: true });
      }
      this._gestureListenersBound = false;
    }

    registerVideo(compId, videoEl, config = {}) {
      if (!compId || !videoEl) return;
      let state = this.components.get(compId);
      if (!state) {
        state = {
          compId,
          videoEl,
          userMuted: config.videoMuted !== false, // default muted
          userVolume: normalizeVolume(config.videoVolume, 35),
          playbackDesired: config.videoPaused !== true,
          isPlaying: false,
          pausedByUser: config.videoPaused === true,
          pausedGlobally: this.pausedGlobally,
          pausedByVisibility: this.pausedByVisibility,
          isEligibleForPlayback: config.isEligibleForPlayback !== false,
          rendererControlledLoop: config.rendererControlledLoop === true,
          isUnloaded: false,
          audioBlockedByPolicy: false,
          waitingForGesture: false,
          yieldedFocus: false,
          lastAudioRequestedAt: Number(config.videoAudioRequestedAt || 0),
          statusLabel: "muted-by-user",
          lastErrorName: null,
          _applyOpSeq: 0,
          _lastNotifiedSig: null,
          _boundListeners: null
        };
        this.components.set(compId, state);
      } else {
        if (state.videoEl && state.videoEl !== videoEl) {
          this.unbindVideoEvents(state);
          state.isPlaying = false;
          state.audioBlockedByPolicy = false;
          state.waitingForGesture = false;
          state.statusLabel = state.userMuted ? "muted-by-user" : "paused-by-user";
          state.lastErrorName = null;
          state._lastNotifiedSig = null;
          state._applyOpSeq = (state._applyOpSeq || 0) + 1;
        }
        state.videoEl = videoEl;
        if (config.videoMuted !== undefined) {
          state.userMuted = config.videoMuted !== false;
          if (state.userMuted) state.yieldedFocus = false;
        }
        if (config.videoVolume !== undefined) {
          state.userVolume = normalizeVolume(config.videoVolume, state.userVolume);
        }
        if (config.videoPaused !== undefined) {
          state.playbackDesired = config.videoPaused !== true;
          state.pausedByUser = config.videoPaused === true;
        }
        if (config.isEligibleForPlayback !== undefined) {
          state.isEligibleForPlayback = config.isEligibleForPlayback !== false;
        }
        if (config.rendererControlledLoop !== undefined) {
          state.rendererControlledLoop = config.rendererControlledLoop === true;
        }
        if (
          config.videoAudioRequestedAt !== undefined &&
          Number(config.videoAudioRequestedAt) > Number(state.lastAudioRequestedAt || 0)
        ) {
          state.lastAudioRequestedAt = Number(config.videoAudioRequestedAt);
          state.yieldedFocus = false;
        }
      }

      if (!state.userMuted && !state.lastAudioRequestedAt) {
        state.lastAudioRequestedAt = ++this.audioRequestSequence;
      }

      this.bindVideoEvents(state);
      this.rebalanceAudioPlayback();
      if (this.audibleOwnerCompId === compId) {
        this.requestGlobalAudioFocus(compId);
      }
      this.applyStateToElement(state);
      this.syncDocumentGestureCapture();
    }

    unregisterVideo(compId) {
      const state = this.components.get(compId);
      if (!state) return;
      state._applyOpSeq = (state._applyOpSeq || 0) + 1;
      this.unbindVideoEvents(state);
      if (this.audibleOwnerCompId === compId) {
        this.audibleOwnerCompId = null;
        this.releaseGlobalAudioFocus(compId);
      }
      this.components.delete(compId);
      this.rebalanceAudioPlayback();
      this.syncDocumentGestureCapture();
    }

    bindVideoEvents(state) {
      const el = state.videoEl;
      if (!el || el.__chameleonBoundEvents) return;
      el.__chameleonBoundEvents = true;

      const onPlay = () => {
        state.isPlaying = true;
        this.updateStatusLabel(state);
        this.notifyStateChange(state);
      };

      let loopRewinding = false;
      const tryRestartLoopingVideo = () => {
        if (loopRewinding) return false;
        if (
          state.rendererControlledLoop ||
          state.pausedGlobally ||
          state.pausedByUser ||
          state.pausedByVisibility ||
          state.isEligibleForPlayback === false ||
          state.isUnloaded ||
          !state.playbackDesired ||
          el.loop !== true ||
          !Number.isFinite(el.duration) ||
          el.duration <= 0 ||
          el.currentTime < el.duration - 0.35
        ) {
          return false;
        }
        loopRewinding = true;
        try {
          try { el.currentTime = 0; } catch (_) {}
          const attemptPlay = () => {
            try {
              const p = el.play();
              if (p && typeof p.catch === "function") {
                p.catch(() => {
                  if (!el.muted) {
                    state.audioBlockedByPolicy = true;
                    state.waitingForGesture = true;
                    el.muted = true;
                    try {
                      const p2 = el.play();
                      if (p2 && typeof p2.catch === "function") p2.catch(() => {});
                    } catch (_) {}
                    this.syncDocumentGestureCapture();
                  }
                });
              }
              state.isPlaying = true;
            } catch (_) {}
          };
          attemptPlay();
          if (typeof el.addEventListener === "function") {
            el.addEventListener("seeked", () => {
              if (
                !state.rendererControlledLoop &&
                !state.pausedByUser &&
                !state.pausedGlobally &&
                !state.pausedByVisibility &&
                state.isEligibleForPlayback !== false &&
                !state.isUnloaded &&
                state.playbackDesired &&
                el.paused
              ) {
                attemptPlay();
              }
            }, { once: true });
          }
          this.updateStatusLabel(state);
          this.notifyStateChange(state);
          return true;
        } finally {
          loopRewinding = false;
        }
      };

      const onPause = () => {
        if (tryRestartLoopingVideo()) return;
        state.isPlaying = false;
        this.updateStatusLabel(state);
        this.notifyStateChange(state);
      };

      const onEnded = () => {
        if (tryRestartLoopingVideo()) return;
        state.isPlaying = false;
        this.updateStatusLabel(state);
        this.notifyStateChange(state);
      };

      const onVolumeChange = () => {
        // Guard against webpage scripts altering volume
        this.updateStatusLabel(state);
        this.notifyStateChange(state);
      };

      const onError = () => {
        state.statusLabel = "failed-media";
        this.notifyStateChange(state);
      };

      state._boundListeners = { onPlay, onPause, onEnded, onVolumeChange, onError };
      el.addEventListener("play", onPlay);
      el.addEventListener("pause", onPause);
      el.addEventListener("ended", onEnded);
      el.addEventListener("volumechange", onVolumeChange);
      el.addEventListener("error", onError);
    }

    unbindVideoEvents(state) {
      const el = state && state.videoEl;
      if (!el || !state._boundListeners) return;
      if (typeof el.removeEventListener === "function") {
        el.removeEventListener("play", state._boundListeners.onPlay);
        el.removeEventListener("pause", state._boundListeners.onPause);
        if (state._boundListeners.onEnded) {
          el.removeEventListener("ended", state._boundListeners.onEnded);
        }
        el.removeEventListener("volumechange", state._boundListeners.onVolumeChange);
        el.removeEventListener("error", state._boundListeners.onError);
      }
      delete el.__chameleonBoundEvents;
      state._boundListeners = null;
    }

    setUserPlaybackDesired(compId, desired) {
      const state = this.components.get(compId);
      if (!state) return;
      state.playbackDesired = Boolean(desired);
      state.pausedByUser = !state.playbackDesired;
      this.applyStateToElement(state);
      this.rebalanceAudioPlayback();
      this.syncDocumentGestureCapture();
    }

    setVideoEligibility(compId, eligible, options = {}) {
      const state = this.components.get(compId);
      if (!state) return;
      state.isEligibleForPlayback = Boolean(eligible);
      if (options.apply !== false) {
        this.applyStateToElement(state);
        this.rebalanceAudioPlayback();
      } else {
        this.updateStatusLabel(state);
        this.notifyStateChange(state);
      }
      this.syncDocumentGestureCapture();
    }

    setUserMute(compId, muted) {
      const state = this.components.get(compId);
      if (!state) return;
      state.userMuted = Boolean(muted);
      state.yieldedFocus = false;
      if (!state.userMuted) {
        state.lastAudioRequestedAt = ++this.audioRequestSequence;
        state.audioBlockedByPolicy = false;
        state.waitingForGesture = false;
        if (this.mixedAudioEnabled) {
          for (const st of this.components.values()) {
            st.yieldedFocus = false;
          }
        }
        // When user explicitly unmutes, they become the primary candidate for cross-tab audio focus
        this.audibleOwnerCompId = compId;
        this.requestGlobalAudioFocus(compId);
      } else {
        state.audioBlockedByPolicy = false;
        state.waitingForGesture = false;
        if (this.audibleOwnerCompId === compId) {
          this.audibleOwnerCompId = null;
          this.releaseGlobalAudioFocus(compId);
        }
      }
      this.applyStateToElement(state);
      this.rebalanceAudioPlayback();
      this.syncDocumentGestureCapture();
    }

    setUserVolume(compId, volume) {
      const state = this.components.get(compId);
      if (!state) return;
      const parsed = Number(volume);
      if (!Number.isFinite(parsed)) return;
      state.userVolume = Math.max(0, Math.min(100, parsed));
      if (state.userVolume === 0) {
        state.userMuted = true;
        state.yieldedFocus = false;
        state.audioBlockedByPolicy = false;
        state.waitingForGesture = false;
        if (this.audibleOwnerCompId === compId) {
          this.audibleOwnerCompId = null;
          this.releaseGlobalAudioFocus(compId);
        }
      }
      this.applyStateToElement(state);
      this.rebalanceAudioPlayback();
      this.syncDocumentGestureCapture();
    }

    setGlobalPause(paused) {
      this.pausedGlobally = Boolean(paused);
      for (const state of this.components.values()) {
        state.pausedGlobally = this.pausedGlobally;
        this.applyStateToElement(state);
      }
      this.syncDocumentGestureCapture();
    }

    setVisibilityPause(hidden) {
      this.pausedByVisibility = Boolean(hidden);
      for (const state of this.components.values()) {
        state.pausedByVisibility = this.pausedByVisibility;
        this.applyStateToElement(state);
      }
      this.syncDocumentGestureCapture();
    }

    async applyStateToElement(state) {
      if (!state) return;
      const el = state.videoEl;
      if (!el || el.isConnected === false) return;

      const opSeq = (state._applyOpSeq = (state._applyOpSeq || 0) + 1);
      const shouldBePaused =
        state.pausedByUser ||
        state.pausedGlobally ||
        state.pausedByVisibility ||
        !state.playbackDesired ||
        state.isEligibleForPlayback === false ||
        state.isUnloaded;
      const isAudibleOwner = this.audibleOwnerCompId === state.compId;
      const allowsAudio = this.mixedAudioEnabled ? !state.userMuted : (!state.userMuted && isAudibleOwner);
      const shouldBeMuted = !allowsAudio || state.audioBlockedByPolicy || state.yieldedFocus;
      const targetVolume = Math.max(0, Math.min(1, normalizeVolume(state.userVolume, 35) / 100));

      el.volume = targetVolume;
      el.muted = shouldBeMuted;

      if (shouldBePaused) {
        if (!el.paused) el.pause();
        state.isPlaying = false;
        this.updateStatusLabel(state);
        this.notifyStateChange(state);
        this.syncDocumentGestureCapture();
        return;
      }

      // Desired playing
      if (el.paused) {
        try {
          await el.play();
          if (state._applyOpSeq !== opSeq || state.videoEl !== el || el.isConnected === false || !this.components.has(state.compId)) {
            return;
          }
          state.isPlaying = true;
          if (!shouldBeMuted) {
            state.audioBlockedByPolicy = false;
            state.waitingForGesture = false;
            state.lastErrorName = null;
          }
        } catch (err) {
          if (state._applyOpSeq !== opSeq || state.videoEl !== el || el.isConnected === false || !this.components.has(state.compId)) {
            return;
          }
          state.lastErrorName = err?.name || "Error";
          // Firefox autoplay policy rejection (NotAllowedError)
          if (!shouldBeMuted && (err.name === "NotAllowedError" || /play|allowed/i.test(err.message || ""))) {
            state.audioBlockedByPolicy = true;
            state.waitingForGesture = true;
            el.muted = true; // Fall back to muted playback without modifying website DOM
            try {
              await el.play();
              if (state._applyOpSeq !== opSeq || state.videoEl !== el || el.isConnected === false || !this.components.has(state.compId)) {
                return;
              }
              state.isPlaying = true;
            } catch (_) {
              if (state._applyOpSeq !== opSeq || state.videoEl !== el || el.isConnected === false || !this.components.has(state.compId)) {
                return;
              }
              state.isPlaying = false;
            }
          } else {
            state.isPlaying = false;
          }
        }
      } else if (!shouldBeMuted) {
        try {
          el.muted = false;
          await el.play();
          if (state._applyOpSeq !== opSeq || state.videoEl !== el || el.isConnected === false || !this.components.has(state.compId)) {
            return;
          }
          state.audioBlockedByPolicy = false;
          state.waitingForGesture = false;
          state.lastErrorName = null;
        } catch (err) {
          if (state._applyOpSeq !== opSeq || state.videoEl !== el || el.isConnected === false || !this.components.has(state.compId)) {
            return;
          }
          state.lastErrorName = err?.name || "Error";
          if (err.name === "NotAllowedError" || /play|allowed/i.test(err.message || "")) {
            state.audioBlockedByPolicy = true;
            state.waitingForGesture = true;
            el.muted = true;
          }
        }
      }

      this.updateStatusLabel(state);
      this.notifyStateChange(state);
      this.syncDocumentGestureCapture();
    }

    rebalanceAudioPlayback() {
      // Find candidate for audio focus: user wants audio, volume > 0, eligible, not yielded
      const candidates = Array.from(this.components.values()).filter((st) =>
        !st.userMuted &&
        st.userVolume > 0 &&
        !st.pausedByUser &&
        !st.pausedGlobally &&
        !st.pausedByVisibility &&
        !st.yieldedFocus &&
        st.isEligibleForPlayback !== false
      );

      candidates.sort((a, b) => b.lastAudioRequestedAt - a.lastAudioRequestedAt);
      const chosen = candidates[0] || null;
      this.audibleOwnerCompId = chosen ? chosen.compId : null;

      if (this.documentAudioAllowed && chosen) {
        chosen.audioBlockedByPolicy = false;
        chosen.waitingForGesture = false;
      }

      for (const st of this.components.values()) {
        const isAudible = this.mixedAudioEnabled
          ? (!st.userMuted && st.userVolume > 0 && !st.pausedByUser && !st.pausedGlobally && !st.pausedByVisibility && !st.yieldedFocus && st.isEligibleForPlayback !== false)
          : (st.compId === this.audibleOwnerCompId);
        if (st.videoEl) {
          if (!isAudible) {
            st.videoEl.muted = true;
          } else if (!st.audioBlockedByPolicy) {
            st.videoEl.muted = false;
            st.videoEl.volume = Math.max(0, Math.min(1, normalizeVolume(st.userVolume, 35) / 100));
          }
        }
        this.updateStatusLabel(st);
        this.notifyStateChange(st);
      }
      this.syncDocumentGestureCapture();
    }

    updateStatusLabel(state) {
      if (state.statusLabel === "failed-media") return;
      if (state.pausedGlobally) {
        state.statusLabel = "paused-globally";
      } else if (state.pausedByUser) {
        state.statusLabel = "paused-by-user";
      } else if (state.audioBlockedByPolicy || state.waitingForGesture) {
        state.statusLabel = "audio-blocked";
      } else if (!state.isPlaying) {
        state.statusLabel = "paused-by-user";
      } else if (state.userMuted || state.yieldedFocus || state.compId !== this.audibleOwnerCompId || state.videoEl?.muted) {
        state.statusLabel = "playing-muted";
      } else {
        state.statusLabel = "playing-audio";
      }
    }

    notifyStateChange(state) {
      if (!state) return;
      const snapshot = this.getVideoState(state.compId);
      if (!snapshot) return;
      const sig = JSON.stringify(snapshot);
      if (state._lastNotifiedSig === sig) return;
      state._lastNotifiedSig = sig;
      if (this.onStateChange) {
        try { this.onStateChange(snapshot); } catch (_) {}
      }
    }

    getVideoState(compId) {
      const st = this.components.get(compId);
      if (!st) return null;
      return {
        compId: st.compId,
        userMuted: st.userMuted,
        userVolume: st.userVolume,
        playbackDesired: st.playbackDesired,
        isPlaying: st.isPlaying,
        pausedByUser: st.pausedByUser,
        pausedGlobally: st.pausedGlobally,
        pausedByVisibility: st.pausedByVisibility,
        isUnloaded: st.isUnloaded,
        audioBlockedByPolicy: st.audioBlockedByPolicy,
        waitingForGesture: st.waitingForGesture,
        yieldedFocus: Boolean(st.yieldedFocus),
        isEligibleForPlayback: st.isEligibleForPlayback !== false,
        isAudibleOwner: st.compId === this.audibleOwnerCompId,
        statusLabel: st.statusLabel,
        effectiveMuted: Boolean(st.videoEl?.muted),
        effectiveVolume: st.videoEl ? Math.round(st.videoEl.volume * 100) : st.userVolume
      };
    }

    getAllVideoStates() {
      const result = {};
      for (const [compId, st] of this.components.entries()) {
        result[compId] = this.getVideoState(compId);
      }
      return result;
    }

    requestGlobalAudioFocus(compId) {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        try {
          chrome.runtime.sendMessage({
            type: "CHAMELEON_CLAIM_AUDIO_FOCUS",
            compId
          }, () => {
            if (chrome.runtime.lastError) {}
          });
        } catch (_) {}
      }
    }

    releaseGlobalAudioFocus(compId) {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        try {
          chrome.runtime.sendMessage({
            type: "CHAMELEON_RELEASE_AUDIO_FOCUS",
            compId
          }, () => {
            if (chrome.runtime.lastError) {}
          });
        } catch (_) {}
      }
    }

    yieldAudioFocus(compId) {
      if (this.audibleOwnerCompId === compId || !compId) {
        this.audibleOwnerCompId = null;
      }
      for (const st of this.components.values()) {
        if (!compId || st.compId === compId) {
          st.yieldedFocus = true;
          if (st.videoEl) {
            st.videoEl.muted = true;
          }
        }
        this.updateStatusLabel(st);
        this.notifyStateChange(st);
      }
    }

    /**
     * Non-injecting audio prompt hooks.
     * In accordance with ChameleonBG architecture, no playback buttons are injected into third-party websites.
     */
    showInPageAudioPrompt(compId) {
      // Intentionally a no-op to preserve third-party website DOM integrity.
    }

    hideInPageAudioPrompt(compId) {
      // Intentionally a no-op.
    }

    destroy() {
      for (const state of this.components.values()) {
        state._applyOpSeq = (state._applyOpSeq || 0) + 1;
        this.unbindVideoEvents(state);
      }
      this.unbindDocumentGestureCapture();
      this._onUserInteraction = null;
      this.components.clear();
      this.audibleOwnerCompId = null;
    }
  }

  const api = Object.freeze({
    VideoPlaybackManager,
    createVideoPlaybackManager: (opts) => new VideoPlaybackManager(opts)
  });

  globalScope.ChameleonVideoManager = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
