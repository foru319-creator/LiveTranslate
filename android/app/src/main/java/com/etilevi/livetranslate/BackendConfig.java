package com.etilevi.livetranslate;

public final class BackendConfig {
    private static final String TRANSCRIPTION_WEBSOCKET_BASE_URL =
            "wss://livetranslate-backend-lkze7kpqsq-uc.a.run.app/stream";

    // Translation target language sent to the backend. Hardcoded to Hebrew
    // for now; once the UI grows a language picker, pass its selection into
    // transcriptionWebSocketUrl() instead — the backend already honors this
    // per-connection (see backend/src/server.js's `targetLanguage` query
    // param), so no backend change will be needed then.
    public static final String TARGET_LANGUAGE = "he";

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

    public static String transcriptionWebSocketUrl(String targetLanguage) {
        return transcriptionWebSocketUrl(targetLanguage, speakerGender);
    }

    public static String transcriptionWebSocketUrl(String targetLanguage, String gender) {
        return TRANSCRIPTION_WEBSOCKET_BASE_URL
                + "?targetLanguage=" + targetLanguage
                + "&speakerGender=" + gender;
    }

    private BackendConfig() {
    }
}
