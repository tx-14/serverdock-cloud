package org.hearts.activeservers;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Minimal ServerDock Cloud sync.
 *
 * Manages a single cloud session registration with the backend.
 * Sends heartbeats while connected. No worker terminology.
 * All work runs on a single daemon thread; callers never block.
 * The API token is read from DockConfig and is never logged.
 */
public final class CloudSync {
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "serverdock-cloud-sync");
        t.setDaemon(true);
        return t;
    });
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .build();

    private static final AtomicReference<State> STATE = new AtomicReference<>(State.DISCONNECTED);
    private static volatile String lastError = "";
    private static volatile String sessionId = "";
    private static volatile long lastHeartbeatMillis = 0;
    private static volatile long lastAttemptMillis = 0;

    private CloudSync() {}

    public enum State { DISCONNECTED, CONNECTING, CONNECTED, ERROR }

    public static State getState() { return STATE.get(); }
    public static String getLastError() { return lastError; }
    public static String getSessionId() { return sessionId; }

    public static boolean enabled() {
        DockConfig c = ActiveServers.CONFIG;
        return c.cloudEnabled() && !c.backendUrl().isBlank() && !c.cloudToken().isBlank();
    }

    public static String clientId() {
        String id = ActiveServers.CONFIG.cloudClientId();
        if (!id.isBlank()) return id;
        String generated = "desktop-" + UUID.randomUUID();
        try { ActiveServers.CONFIG.assignClientId(generated); }
        catch (IOException ex) { ActiveServers.LOGGER.warn("Could not persist cloud client id", ex); }
        return generated;
    }

    public static void requestConnect() {
        if (!enabled()) { setError("Cloud not configured"); return; }
        if (STATE.get() == State.CONNECTING || STATE.get() == State.CONNECTED) return;
        STATE.set(State.CONNECTING);
        lastError = "";
        enqueue(() -> {
            try {
                String body = jsonObject(
                        "clientId", clientId(),
                        "serverAddress", getCurrentServerAddress(),
                        "serverName", getCurrentServerName(),
                        "origin", "local",
                        "status", "connected");
                String resp = send("POST", "/api/v1/sessions/register", body);
                String id = extractJsonValue(resp, "id");
                if (id != null && !id.isBlank()) {
                    sessionId = id;
                    STATE.set(State.CONNECTED);
                    lastHeartbeatMillis = System.currentTimeMillis();
                } else {
                    setError("Invalid backend response");
                }
            } catch (IOException | InterruptedException ex) {
                setError(ex.getMessage());
            }
        });
    }

    public static void requestDisconnect() {
        String id = sessionId;
        if (id.isBlank()) { STATE.set(State.DISCONNECTED); return; }
        STATE.set(State.DISCONNECTED);
        sessionId = "";
        lastError = "";
        enqueue(() -> {
            try {
                send("DELETE", "/api/v1/sessions/" + id + "?clientId=" + clientId(), null);
            } catch (IOException | InterruptedException ignored) {}
        });
    }

    /** Called from Sessions.tick() periodically. */
    public static void tick() {
        if (!enabled()) { STATE.set(State.DISCONNECTED); return; }
        if (STATE.get() != State.CONNECTED) return;
        long now = System.currentTimeMillis();
        if (now - lastHeartbeatMillis < 30_000L) return;
        lastHeartbeatMillis = now;
        String id = sessionId;
        if (id.isBlank()) { STATE.set(State.DISCONNECTED); return; }
        enqueue(() -> {
            try {
                send("POST", "/api/v1/sessions/" + id + "/heartbeat",
                        jsonObject("clientId", clientId(), "status", "connected"));
            } catch (IOException | InterruptedException ex) {
                setError("Heartbeat failed: " + ex.getMessage());
            }
        });
    }

    private static void setError(String msg) {
        lastError = msg;
        STATE.set(State.ERROR);
        ActiveServers.LOGGER.warn("ServerDock Cloud error: {}", msg);
    }

    private static String getCurrentServerAddress() {
        var c = net.minecraft.client.MinecraftClient.getInstance();
        var handler = c.getNetworkHandler();
        if (handler != null && handler.getServerInfo() != null) {
            return handler.getServerInfo().address;
        }
        return "unknown";
    }

    private static String getCurrentServerName() {
        var c = net.minecraft.client.MinecraftClient.getInstance();
        var handler = c.getNetworkHandler();
        if (handler != null && handler.getServerInfo() != null) {
            return handler.getServerInfo().name;
        }
        return "Unknown Server";
    }

    private static String normalizeAddress(String address) {
        String v = address == null ? "" : address.trim().toLowerCase(java.util.Locale.ROOT);
        return v.endsWith(":25565") ? v.substring(0, v.length() - 6) : v;
    }

    /**
     * Reclaim: when the local player connects to a server that a cloud worker
     * currently holds, ask the worker (via backend resume) to leave so the
     * local client can take the slot. Fire-and-forget on the sync executor.
     */
    public static void requestResumeForAddress(String address) {
        if (!enabled() || address == null || address.isBlank()) return;
        final String target = normalizeAddress(address);
        enqueue(() -> {
            try {
                String resp = send("GET", "/api/v1/sessions?clientId=" + clientId(), null);
                JsonElement parsed = JsonParser.parseString(resp);
                if (!parsed.isJsonArray()) return;
                JsonArray sessions = parsed.getAsJsonArray();
                for (JsonElement el : sessions) {
                    JsonObject s = el.getAsJsonObject();
                    if (!s.has("serverAddress") || !s.has("status") || !s.has("id")) continue;
                    if (!normalizeAddress(s.get("serverAddress").getAsString()).equals(target)) continue;
                    String status = s.get("status").getAsString();
                    if (status.equals("cloud_active") || status.equals("remote_verified") || status.equals("remote_established")) {
                        String id = s.get("id").getAsString();
                        send("POST", "/api/v1/sessions/" + id + "/resume",
                                jsonObject("clientId", clientId()));
                        ActiveServers.LOGGER.info("Cloud reclaim requested for {} (worker will leave)", address);
                    }
                }
            } catch (Exception ex) {
                ActiveServers.LOGGER.warn("Cloud reclaim check failed: {}", ex.getMessage());
            }
        });
    }

    private static void enqueue(Runnable task) {
        try { EXECUTOR.execute(() -> { try { task.run(); } catch (Exception ex) { setError("Sync failed: " + ex.getMessage()); } }); }
        catch (Exception ex) { setError("Sync rejected: " + ex.getMessage()); }
    }

    private static String send(String method, String path, String jsonBody) throws IOException, InterruptedException {
        String base = ActiveServers.CONFIG.backendUrl().replaceAll("/+$", "");
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(base + path))
                .timeout(Duration.ofSeconds(8))
                .header("Authorization", "Bearer " + ActiveServers.CONFIG.cloudToken())
                .header("Accept", "application/json");
        if ("POST".equals(method)) {
            builder.header("Content-Type", "application/json");
            builder.POST(HttpRequest.BodyPublishers.ofString(jsonBody == null ? "{}" : jsonBody));
        } else if ("DELETE".equals(method)) {
            builder.DELETE();
        } else {
            builder.GET();
        }
        HttpResponse<String> response = HTTP.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() >= 400) {
            throw new IOException("HTTP " + response.statusCode());
        }
        return response.body();
    }

    private static String jsonObject(String... keyValues) {
        StringBuilder sb = new StringBuilder("{");
        for (int i = 0; i + 1 < keyValues.length; i += 2) {
            if (sb.length() > 1) sb.append(',');
            sb.append('"').append(escape(keyValues[i])).append("\":\"").append(escape(keyValues[i + 1])).append('"');
        }
        return sb.append('}').toString();
    }

    private static String escape(String value) {
        if (value == null) return "";
        return value.replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t");
    }

    private static String extractJsonValue(String json, String key) {
        String search = "\"" + key + "\":\"";
        int idx = json.indexOf(search);
        if (idx < 0) return null;
        idx += search.length();
        int end = json.indexOf('"', idx);
        return end > idx ? json.substring(idx, end) : null;
    }

    public static void reset() {
        STATE.set(State.DISCONNECTED);
        lastError = "";
        sessionId = "";
        lastHeartbeatMillis = 0;
    }
}