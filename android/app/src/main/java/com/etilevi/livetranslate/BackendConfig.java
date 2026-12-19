package com.etilevi.livetranslate;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

public final class BackendConfig {
    private static final String TRANSCRIPTION_WEBSOCKET_BASE_URL =
            "wss://livetranslate-backend-lkze7kpqsq-uc.a.run.app/stream";

    // Translation target languages the UI picker offers. Every code here is
    // supported end to end: the backend honors it per-connection (see
    // backend/src/server.js's `targetLanguage` query param — Cloud
    // Translation for partials, the LLM layer for finals), and ML Kit
    // Translate supports it as the on-device fallback target in
    // OverlayService. Keep in sync with the `languages` list in
    // src/App.jsx; anything outside this allowlist falls back to Hebrew.
    private static final Set<String> SUPPORTED_TARGET_LANGUAGES = Collections.unmodifiableSet(
            new HashSet<>(Arrays.asList(
                    "he", "en", "es", "fr", "de", "it", "pt",
                    "ru", "ar", "tr", "zh", "ja", "ko")));

    public static final String DEFAULT_TARGET_LANGUAGE = "he";

    // Selected target language, set from the UI via OverlayPlugin before
    // capture starts; volatile because the WebSocket connect (and
    // OverlayService's ML Kit fallback) read it from different threads
    // than the plugin call that writes it. Defaults to Hebrew, matching
    // the picker's default selection.
    private static volatile String targetLanguage = DEFAULT_TARGET_LANGUAGE;

    public static void setTargetLanguage(String language) {
        if (language != null) {
            String normalized = language.trim().toLowerCase(Locale.ROOT);
            if (SUPPORTED_TARGET_LANGUAGES.contains(normalized)) {
                targetLanguage = normalized;
                return;
            }
        }
        targetLanguage = DEFAULT_TARGET_LANGUAGE;
    }

    public static String getTargetLanguage() {
        return targetLanguage;
    }

    // Speaker gender for the backend's LLM translation layer (Hebrew
    // gender agreement): "female", "male", or "unknown" (model infers
    // from context). Set from the UI via OverlayPlugin before capture
    // starts; volatile because the WebSocket connect reads it from a
    // different thread than the plugin call that writes it.
    private static volatile String speakerGender = "unknown";

    public static void setSpeakerGender(String gender) {
        if ("female".equals(gender) || "male".equals(gender)) {
            speakerGender = gender;
        } else {
            speakerGender = "unknown";
        }
    }

    public static String getSpeakerGender() {
        return speakerGender;
    }

    // Both query values come from closed allowlists above, so they never
    // need URL-encoding.
    public static String transcriptionWebSocketUrl() {
        return TRANSCRIPTION_WEBSOCKET_BASE_URL
                + "?targetLanguage=" + targetLanguage
                + "&speakerGender=" + speakerGender;
    }

    private BackendConfig() {
    }
}
