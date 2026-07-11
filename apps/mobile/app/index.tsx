import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
} from 'react-native-gesture-handler';
import Animated, {
  Easing,
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
} from 'expo-audio';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import type { CaptureRequest } from '@thebrain/types';
import { api } from '../src/lib/api';
import { randomUUID } from '../src/capture/uuid';
import { theme } from '../src/theme';
import { useAuth } from '../src/auth/AuthContext';

/** How far up the user must drag the mic to reveal the text composer. */
const SLIDE_THRESHOLD = -90;

type Phase = 'idle' | 'recording' | 'sending' | 'ack' | 'error';

export default function CaptureScreen() {
  const router = useRouter();
  const { signOut } = useAuth();
  // ── animation drivers (UI thread) ──────────────────────────────────────
  const dragY = useSharedValue(0); // live vertical drag offset
  const pulse = useSharedValue(0); // 0→1 listening pulse while recording
  const ackScale = useSharedValue(0); // ACK badge pop
  const textMode = useSharedValue(0); // 0 mic ⇄ 1 text composer

  // ── plain react state for content / status ─────────────────────────────
  const [phase, setPhase] = useState<Phase>('idle');
  const [toast, setToast] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState('');
  // Per-capture privacy (#207): armed by a deliberate tap, NOT sticky — it resets
  // after every send so nothing becomes accidentally-everything-private.
  const [isPrivate, setIsPrivate] = useState(false);
  // The keyboard's height, so we can lift the composer above it (see the effect).
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  // The transcript / text of the most recent capture, shown briefly so the user
  // can see what was captured.
  const [saidText, setSaidText] = useState<string | null>(null);

  const recorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  // Latest recorder in a ref so the unmount cleanup reaches it without re-running
  // (and tearing down a live recording) whenever the recorder object changes.
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;
  const recordingRef = useRef(false);
  // True between finger-down and finger-up on the mic. Guards the async start
  // path: if the finger lifts (or the permission dialog steals it) before the
  // recorder is ready, we abort instead of leaving a recording running forever.
  const heldRef = useRef(false);
  const inputRef = useRef<TextInput>(null);
  // Hold-vs-tap/slide disambiguation for the single Pan gesture below.
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const slidingRef = useRef(false);

  // Flash a transient toast (errors / ACK copy) without blocking the UI.
  const flash = useCallback((msg: string, ms = 1600) => {
    setToast(msg);
    setTimeout(() => setToast(null), ms);
  }, []);

  // Show what was just captured (voice transcript / typed text) for a few seconds.
  const showSaid = useCallback((text: string) => {
    setSaidText(text);
    setTimeout(() => setSaidText(null), 6000);
  }, []);

  // STT runs async server-side; poll the memory a few times for its transcript.
  const pollTranscript = useCallback(async (memoryId: string): Promise<string | null> => {
    for (let i = 0; i < 8; i += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 900);
      });
      try {
        const mem = await api.getMemory(memoryId);
        if (mem.text && mem.text.trim()) return mem.text.trim();
      } catch {
        // Not readable yet right after ACK — keep polling.
      }
    }
    return null;
  }, []);

  const showAck = useCallback(() => {
    setPhase('ack');
    ackScale.value = withSequence(
      withSpring(1, { damping: 9, stiffness: 180 }),
      withTiming(0, { duration: 320, easing: Easing.in(Easing.quad) }),
    );
    setTimeout(() => setPhase('idle'), 900);
  }, [ackScale]);

  // ── recording lifecycle ────────────────────────────────────────────────
  const startRecording = useCallback(async () => {
    if (recordingRef.current) return;
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        flash('Microphone access denied');
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      // Always prepare, but tolerate an already-prepared recorder: a prior hold (or
      // a completed stop) leaves it prepared and re-preparing throws "Audio recorder
      // has already been prepared" — which just means it's ready, so we record.
      try {
        await recorder.prepareToRecordAsync();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!/already.*prepared/i.test(msg)) throw e;
      }
      // The finger was released (or the permission prompt stole the gesture) while
      // we were preparing — don't start a recording nothing can stop.
      if (!heldRef.current) {
        setPhase('idle');
        return;
      }
      recorder.record();
      recordingRef.current = true;
      setPhase('recording');
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      // listening pulse
      pulse.value = withRepeat(
        withTiming(1, { duration: 850, easing: Easing.inOut(Easing.ease) }),
        -1,
        true,
      );
    } catch (e) {
      recordingRef.current = false;
      heldRef.current = false;
      setPhase('idle');
      // Surface the real failure so a mic problem is diagnosable, not a mystery.
      const detail = e instanceof Error ? e.message : String(e);
      flash(`Mic error: ${detail}`, 5000);
    }
  }, [recorder, flash, pulse]);

  const stopAndUpload = useCallback(async () => {
    if (!recordingRef.current) return;
    recordingRef.current = false;
    cancelAnimation(pulse);
    pulse.value = withTiming(0, { duration: 200 });
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    try {
      await recorder.stop();
      const uri = recorder.uri;
      if (!uri) {
        setPhase('idle');
        flash('Nothing recorded');
        return;
      }
      setPhase('sending');
      // ACK the instant the 202 returns — never block on processing.
      const res = await api.captureVoice(
        { uri, mimeType: 'audio/m4a', name: 'capture.m4a' },
        randomUUID(),
        isPrivate,
      );
      setIsPrivate(false); // per-capture: privacy disarms after each send
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showAck();
      // Read the transcript back once STT finishes so the user sees what they said.
      void pollTranscript(res.memoryId).then((text) => {
        if (text) showSaid(text);
      });
    } catch {
      setPhase('error');
      flash('Upload failed — try again');
      setTimeout(() => setPhase('idle'), 400);
    }
  }, [recorder, pulse, flash, showAck, isPrivate, pollTranscript, showSaid]);

  // Clean up on unmount: stop the pulse and any recording still in flight so it
  // can never outlive the screen.
  useEffect(
    () => () => {
      cancelAnimation(pulse);
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
      if (recordingRef.current) {
        recordingRef.current = false;
        void recorderRef.current.stop();
      }
    },
    [pulse],
  );

  // Track the keyboard height and lift the composer above it. We do this on BOTH
  // platforms: Android is edge-to-edge (SDK 52+), so the window no longer
  // auto-resizes for the keyboard — the composer would otherwise sit behind it.
  // iOS uses the `will` events (smoother), Android the `did` events (the only
  // ones it fires). No double-count risk since neither platform resizes here.
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvent, (e) =>
      setKeyboardHeight(e.endCoordinates.height),
    );
    const hide = Keyboard.addListener(hideEvent, () => setKeyboardHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  // ── text capture ────────────────────────────────────────────────────────
  const openComposer = useCallback(() => {
    setComposing(true);
    textMode.value = withSpring(1, { damping: 18, stiffness: 160 });
    // The TextInput is always mounted, so `autoFocus` never fires — focus it
    // imperatively to raise the keyboard the moment the composer opens.
    inputRef.current?.focus();
  }, [textMode]);

  const closeComposer = useCallback(() => {
    inputRef.current?.blur();
    Keyboard.dismiss();
    textMode.value = withSpring(0, { damping: 18, stiffness: 160 });
    dragY.value = withSpring(0);
    setComposing(false);
  }, [textMode, dragY]);

  const sendText = useCallback(async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    closeComposer();
    setPhase('sending');
    const body: CaptureRequest = {
      text,
      source: 'text',
      idempotencyKey: randomUUID(),
      isPrivate,
    };
    try {
      await api.capture(body);
      setIsPrivate(false); // per-capture: privacy disarms after each send
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      showAck();
    } catch {
      setPhase('error');
      flash('Send failed — try again');
      setTimeout(() => setPhase('idle'), 400);
    }
  }, [draft, closeComposer, showAck, flash, isPrivate]);

  // ── gestures ────────────────────────────────────────────────────────────
  // A single Pan drives BOTH hold-to-talk and slide-up-to-type. Pan's onBegin /
  // onFinalize reliably bracket finger-down → finger-up (LongPress finalizes the
  // instant it activates, which fired the release path immediately and killed
  // every recording before it started).
  const beginHold = useCallback(() => {
    slidingRef.current = false;
    heldRef.current = true;
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    // Record only on a deliberate hold: the finger must stay put ~180ms without
    // sliding up. A quick tap or an upward drag never starts a recording.
    holdTimerRef.current = setTimeout(() => {
      if (heldRef.current && !slidingRef.current) {
        void startRecording();
      }
    }, 180);
  }, [startRecording]);

  const endHold = useCallback(() => {
    heldRef.current = false;
    if (holdTimerRef.current) {
      clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    void stopAndUpload();
  }, [stopAndUpload]);

  const markSliding = useCallback(() => {
    slidingRef.current = true;
  }, []);

  // onBegin → start the hold timer; onUpdate → track the upward drag (and mark it
  // a slide so the timer won't record); onEnd → open the composer if dragged far
  // enough; onFinalize → always stop (release, cancel, or interruption).
  const gesture = Gesture.Pan()
    .activeOffsetY(-12) // only activates (slides) on upward movement; a still hold never activates
    .onBegin(() => {
      runOnJS(beginHold)();
    })
    .onUpdate((e) => {
      dragY.value = Math.max(e.translationY, -160);
      if (e.translationY <= -12) {
        runOnJS(markSliding)();
      }
    })
    .onEnd((e) => {
      if (e.translationY <= SLIDE_THRESHOLD) {
        dragY.value = withSpring(-160, { damping: 20, stiffness: 200 });
        runOnJS(openComposer)();
      } else {
        dragY.value = withSpring(0, { damping: 18, stiffness: 200 });
      }
    })
    .onFinalize(() => {
      runOnJS(endHold)();
    });

  // ── animated styles ──────────────────────────────────────────────────────
  const micStyle = useAnimatedStyle(() => {
    const recording = pulse.value;
    const scale = 1 + recording * 0.12;
    return {
      transform: [{ translateY: dragY.value }, { scale }],
      // Fade the mic out as the composer takes over.
      opacity: interpolate(textMode.value, [0, 1], [1, 0]),
    };
  });

  const ringStyle = useAnimatedStyle(() => ({
    opacity: interpolate(pulse.value, [0, 1], [0.15, 0.45]),
    transform: [{ scale: interpolate(pulse.value, [0, 1], [1, 1.6]) }],
  }));

  const ackStyle = useAnimatedStyle(() => ({
    opacity: ackScale.value,
    transform: [{ scale: interpolate(ackScale.value, [0, 1], [0.6, 1]) }],
  }));

  const composerStyle = useAnimatedStyle(() => ({
    opacity: textMode.value,
    transform: [{ translateY: interpolate(textMode.value, [0, 1], [40, 0]) }],
  }));

  const hintStyle = useAnimatedStyle(() => ({
    opacity: interpolate(textMode.value, [0, 1], [1, 0]),
  }));

  const recording = phase === 'recording';

  return (
    <View style={styles.container}>
      {/* Log out — a quiet top-left link mirroring the inform link. Signing out
          flips auth state and the AuthGate replaces this screen with login. Hidden
          while recording/composing. */}
      {!recording && !composing ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Log out"
          onPress={() => {
            void signOut();
          }}
          hitSlop={12}
          style={styles.logoutLink}
        >
          <Text style={styles.feedLinkText}>log out</Text>
        </Pressable>
      ) : null}

      {/* INFORM feed affordance (#258) — a quiet top-right link, deliberately
          understated so it never competes with the mic (ui-spec M2). Hidden while
          recording/composing. */}
      {!recording && !composing ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open the inform feed"
          onPress={() => router.push('/feed')}
          hitSlop={12}
          style={styles.feedLink}
        >
          <Text style={styles.feedLinkText}>inform</Text>
        </Pressable>
      ) : null}

      {/* The mic — the whole reason this screen exists. */}
      <View style={styles.center} pointerEvents={composing ? 'none' : 'auto'}>
        <View style={styles.micWrap}>
          <Animated.View style={[styles.ring, ringStyle]} pointerEvents="none" />
          <GestureDetector gesture={gesture}>
            <Animated.View
              style={[styles.mic, recording && styles.micActive, micStyle]}
              accessibilityRole="button"
              accessibilityLabel="Hold to record, slide up to type"
            >
              <View style={styles.micGlyph} />
              <View style={styles.micStem} />
            </Animated.View>
          </GestureDetector>
        </View>

        <Animated.Text style={[styles.hint, hintStyle]}>
          {recording
            ? 'listening…'
            : isPrivate
              ? 'private — stays on this device'
              : 'hold to talk · slide up to type'}
        </Animated.Text>

        {/* Per-capture privacy toggle (#207) — arm before capturing (voice or text).
            Kept mounted while recording (faded + disabled) so the mic doesn't shift
            when it hides. Monochrome, existing tokens only. */}
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: isPrivate }}
          accessibilityLabel="Private capture — keep this memory on-device"
          onPress={() => setIsPrivate((p) => !p)}
          disabled={recording}
          hitSlop={12}
          style={[styles.privateToggle, recording && styles.hiddenWhileRecording]}
        >
          <View style={[styles.privateDot, isPrivate && styles.privateDotOn]} />
          <Text style={[styles.privateLabel, isPrivate && styles.privateLabelOn]}>
            {isPrivate ? 'private' : 'make private'}
          </Text>
        </Pressable>
      </View>

      {/* ACK badge — pops the instant the 202 lands. */}
      <Animated.View style={[styles.ack, ackStyle]} pointerEvents="none">
        <Text style={styles.ackText}>caught it</Text>
      </Animated.View>

      {phase === 'sending' ? (
        <View style={styles.sending} pointerEvents="none">
          <ActivityIndicator color={theme.colors.inkMuted} />
        </View>
      ) : null}

      {/* Text composer — slides up over the mic and sits above the keyboard. */}
      <Animated.View
        style={[
          styles.composer,
          { bottom: keyboardHeight > 0 ? keyboardHeight + theme.spacing.sm : theme.spacing.xl },
          composerStyle,
        ]}
        pointerEvents={composing ? 'auto' : 'none'}
      >
        <TextInput
          ref={inputRef}
          style={styles.input}
          placeholder="type a thought…"
          placeholderTextColor={theme.colors.inkMuted}
          value={draft}
          onChangeText={setDraft}
          multiline
        />
        <View style={styles.composerRow}>
          <Pressable accessibilityRole="button" onPress={closeComposer} hitSlop={12}>
            <Text style={styles.cancel}>cancel</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            style={[styles.send, !draft.trim() && styles.sendDisabled]}
            disabled={!draft.trim()}
            onPress={sendText}
          >
            <Text style={styles.sendText}>send</Text>
          </Pressable>
        </View>
      </Animated.View>

      {/* What you just said — the transcript, shown briefly after a voice capture. */}
      {saidText && !composing ? (
        <View style={styles.said} pointerEvents="none">
          <Text style={styles.saidLabel}>you said</Text>
          <Text style={styles.saidBody}>{saidText}</Text>
        </View>
      ) : null}

      {toast ? (
        <View style={styles.toast} pointerEvents="none">
          <Text style={styles.toastText}>{toast}</Text>
        </View>
      ) : null}
    </View>
  );
}

const MIC = 116;

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.bg },
  feedLink: {
    position: 'absolute',
    top: 60,
    right: theme.spacing.lg,
    zIndex: 10,
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  logoutLink: {
    position: 'absolute',
    top: 60,
    left: theme.spacing.lg,
    zIndex: 10,
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  feedLinkText: {
    color: theme.colors.inkMuted,
    fontSize: 13,
    letterSpacing: 0.6,
  },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing.xl },
  micWrap: { alignItems: 'center', justifyContent: 'center', width: MIC * 2, height: MIC * 2 },
  ring: {
    position: 'absolute',
    width: MIC,
    height: MIC,
    borderRadius: MIC / 2,
    backgroundColor: theme.colors.accent,
  },
  mic: {
    width: MIC,
    height: MIC,
    borderRadius: MIC / 2,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micActive: { borderColor: theme.colors.accent },
  // A minimalist mic glyph drawn from two views (no icon font needed).
  micGlyph: {
    width: 26,
    height: 40,
    borderRadius: 13,
    backgroundColor: theme.colors.ink,
  },
  micStem: {
    width: 24,
    height: 10,
    borderBottomLeftRadius: 12,
    borderBottomRightRadius: 12,
    borderColor: theme.colors.ink,
    borderWidth: 3,
    borderTopWidth: 0,
    marginTop: 6,
  },
  hint: {
    color: theme.colors.inkMuted,
    fontSize: 14,
    letterSpacing: 0.4,
  },
  privateToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 16,
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  privateDot: {
    width: 9,
    height: 9,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: theme.colors.inkMuted,
  },
  privateDotOn: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  privateLabel: {
    color: theme.colors.inkMuted,
    fontSize: 13,
    letterSpacing: 0.6,
  },
  privateLabelOn: {
    color: theme.colors.accent,
  },
  hiddenWhileRecording: { opacity: 0 },
  said: {
    position: 'absolute',
    left: theme.spacing.lg,
    right: theme.spacing.lg,
    bottom: 96,
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.md,
    padding: theme.spacing.md,
    gap: 4,
  },
  saidLabel: {
    color: theme.colors.inkMuted,
    fontSize: 11,
    letterSpacing: 0.8,
    textTransform: 'uppercase',
  },
  saidBody: { color: theme.colors.ink, fontSize: 15, lineHeight: 21 },
  ack: {
    position: 'absolute',
    alignSelf: 'center',
    top: '42%',
    backgroundColor: theme.colors.ink,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.sm,
    borderRadius: theme.radius.pill,
  },
  ackText: { color: theme.colors.onAccent, fontWeight: '700', fontSize: 15 },
  sending: { position: 'absolute', bottom: 72, alignSelf: 'center' },
  composer: {
    position: 'absolute',
    left: theme.spacing.lg,
    right: theme.spacing.lg,
    bottom: theme.spacing.xl,
    gap: theme.spacing.sm,
  },
  input: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.md,
    color: theme.colors.ink,
    padding: theme.spacing.md,
    minHeight: 96,
    fontSize: 17,
    textAlignVertical: 'top',
  },
  composerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cancel: { color: theme.colors.inkMuted, fontSize: 15 },
  send: {
    backgroundColor: theme.colors.ink,
    borderRadius: theme.radius.pill,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.sm,
  },
  sendDisabled: { opacity: 0.35 },
  sendText: { color: theme.colors.onAccent, fontWeight: '700', fontSize: 15 },
  toast: {
    position: 'absolute',
    bottom: 40,
    alignSelf: 'center',
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.xs,
    borderRadius: theme.radius.pill,
  },
  toastText: { color: theme.colors.ink, fontSize: 14 },
});
