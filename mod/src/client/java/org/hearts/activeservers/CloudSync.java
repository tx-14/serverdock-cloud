package org.hearts.activeservers;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Optional ServerDock Cloud metadata sync.
 *
 * This mirrors local parked-session state to the cloud backend registry
 * (origin "local"). It does NOT keep any Minecraft TCP connection alive by
 * itself: a connection only survives this PC while an independent remote
 * worker process holds its own connection (see serverdock-cloud/DESIGN.md).
 *
 * All work runs on a single daemon thread; callers (main thread) never block.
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
    private static final Map<UUID, String> STATUS = new ConcurrentHashMap<>();
    private static volatile long lastHeartbeatMillis = 0;

    private CloudSync() {
    }

    public static boolean enabled() {
        DockConfig c = ActiveServers.CONFIG;
        return c.cloudEnabled() && !c.backendUrl().isBlank() && !c.cloudToken().isBlank();
    }

    private static String clientId() {
        String id = ActiveServers.CONFIG.cloudClientId();
        if (!id.isBlank()) {
            return id;
        }
        String generated = "desktop-" + UUID.randomUUID();
        try {
            ActiveServers.CONFIG.assignClientId(generated);
        } catch (IOException ex) {
            ActiveServers.LOGGER.warn("Could not persist cloud client id", ex);
        }
        return generated;
    }

    public static void reset() {
        STATUS.clear();
        lastHeartbeatMillis = 0;
    }

    public static void onParked(Sessions.Session session) {
        enqueue(() -> {
            if (!enabled()) return;
            String body = jsonObject(
                    "id", session.id.toString(),
                    "clientId", clientId(),
                    "serverAddress", session.server.address,
                    "serverName", session.server.name,
                    "origin", "local",
                    "status", "parked");
            try {
                send("POST", "/api/v1/sessions/register", body);
                STATUS.put(session.id, "parked (local)");
            } catch (IOException | InterruptedException ex) {
                ActiveServers.LOGGER.warn("ServerDock Cloud register failed: {}", ex.getMessage());
            }
        });
    }

    public static void onResumed(Sessions.Session session) {
        enqueue(() -> {
            if (!enabled()) return;
            try {
                send("POST", "/api/v1/sessions/" + session.id + "/heartbeat",
                        jsonObject("clientId", clientId(), "status", "resumed_local"));
                STATUS.put(session.id, "resumed (local)");
            } catch (IOException | InterruptedException ex) {
                ActiveServers.LOGGER.warn("ServerDock Cloud resume failed: {}", ex.getMessage());
            }
        });
    }

    public static void onEnded(Sessions.Session session) {
        enqueue(() -> {
            if (!enabled()) return;
            try {
                send("POST", "/api/v1/sessions/" + session.id + "/heartbeat",
                        jsonObject("clientId", clientId(), "status", "disconnected"));
                STATUS.put(session.id, "disconnected");
            } catch (IOException | InterruptedException ex) {
                ActiveServers.LOGGER.warn("ServerDock Cloud ended failed: {}", ex.getMessage());
            }
        });
    }

    public static void onRemoved(Sessions.Session session) {
        enqueue(() -> {
            STATUS.remove(session.id);
            if (!enabled()) return;
            try {
                send("DELETE", "/api/v1/sessions/" + session.id + "?clientId=" + clientId(), null);
            } catch (IOException | InterruptedException ex) {
                ActiveServers.LOGGER.warn("ServerDock Cloud remove failed: {}", ex.getMessage());
            }
        });
    }

    public static void onShutdown(java.util.List<Sessions.Session> parked) {
        enqueue(() -> {
            if (!enabled()) return;
            for (Sessions.Session s : parked) {
                try {
                    send("POST", "/api/v1/sessions/" + s.id + "/heartbeat",
                            jsonObject("clientId", clientId(), "status", "disconnected"));
                } catch (IOException | InterruptedException ex) {
                    ActiveServers.LOGGER.warn("ServerDock Cloud shutdown failed: {}", ex.getMessage());
                }
            }
        });
    }

    /** Called from Sessions.tick(); throttled to one round per 30s. */
    public static void tick() {
        if (!enabled()) return;
        long now = System.currentTimeMillis();
        if (now - lastHeartbeatMillis < 30_000L) return;
        lastHeartbeatMillis = now;
        java.util.List<Sessions.Session> snapshot = Sessions.list();
        enqueue(() -> {
            for (Sessions.Session s : snapshot) {
                if (s.connected()) {
                    try {
                        send("POST", "/api/v1/sessions/" + s.id + "/heartbeat",
                                jsonObject("clientId", clientId(), "status", "parked"));
                        STATUS.put(s.id, "parked (local)");
                    } catch (IOException | InterruptedException ex) {
                        ActiveServers.LOGGER.warn("ServerDock Cloud heartbeat failed: {}", ex.getMessage());
                    }
                }
            }
        });
    }

    public static String describe(Sessions.Session session) {
        if (!enabled()) {
            return "cloud: off";
        }
        if (session == null) {
            return "cloud: on";
        }
        String s = STATUS.get(session.id);
        return "cloud: " + (s == null ? "unknown" : s);
    }

    private static void enqueue(Runnable task) {
        try {
            EXECUTOR.execute(() -> {
                try {
                    task.run();
                } catch (Exception ex) {
                    ActiveServers.LOGGER.warn("ServerDock Cloud sync failed: {}", ex.getMessage());
                }
            });
        } catch (Exception ex) {
            ActiveServers.LOGGER.warn("ServerDock Cloud sync rejected: {}", ex.getMessage());
        }
    }

    private static void send(String method, String path, String jsonBody) throws IOException, InterruptedException {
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
            // Never log request headers/body (token safety); status+path only.
            ActiveServers.LOGGER.warn("ServerDock Cloud {} {} -> HTTP {}", method, path, response.statusCode());
        }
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
}
