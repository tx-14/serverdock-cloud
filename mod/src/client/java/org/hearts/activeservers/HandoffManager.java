package org.hearts.activeservers;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.network.ClientPlayNetworkHandler;
import net.minecraft.client.network.ServerInfo;
import net.minecraft.util.Util;
import net.minecraft.client.world.ClientWorld;
import net.minecraft.client.input.Input;
import net.minecraft.entity.player.PlayerEntity;
import net.minecraft.world.GameMode;

/**
 * Manages the cloud handoff protocol.
 *
 * Orchestrates the safe transfer of the player session from the local client
 * to the remote worker:
 *
 * LOCAL_CONNECTED
 *   -> HANDOFF_PREPARING (capture state, notify backend)
 *   -> REMOTE_AUTHENTICATING (worker starts)
 *   -> REMOTE_ESTABLISHED (worker joined server)
 *   -> REMOTE_VERIFIED (worker confirms player online)
 *   -> LOCAL_DISCONNECTED (local client disconnects)
 *   -> CLOUD_SESSION_ACTIVE
 *
 * All network operations run on a dedicated executor; callers receive
 * CompletableFuture for async coordination.
 */
public final class HandoffManager {
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "serverdock-handoff");
        t.setDaemon(true);
        return t;
    });
    private static final HttpClient HTTP = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .build();
    private static final Gson GSON = new Gson();

    private static final AtomicReference<State> STATE = new AtomicReference<>(State.IDLE);
    private static volatile String lastError = "";
    private static volatile String sessionId = "";
    private static volatile long lastPollMillis = 0;
    private static volatile boolean cancelRequested = false;
    private static volatile String cancelReason = "";
    private static volatile boolean localDisconnectSignalled = false;
    private static volatile String authUserCode = "";
    private static volatile String authVerificationUri = "";

    private HandoffManager() {}

    public enum State {
        IDLE,
        PREPARING,
        WAITING_WORKER,
        WORKER_CONNECTED,
        VERIFYING,
        COMPLETING,
        FAILED
    }

    public static State getState() { return STATE.get(); }
    public static String getLastError() { return lastError; }
    public static String getSessionId() { return sessionId; }
    public static String getAuthUserCode() { return authUserCode; }
    public static String getAuthVerificationUri() { return authVerificationUri; }

    public static boolean isHandoffInProgress() {
        State s = STATE.get();
        return s != State.IDLE && s != State.FAILED;
    }

    /**
     * Captures essential player state for handoff.
     * Must be called on the Minecraft client (main) thread: the pause-menu
     * button handler runs there, and reading live client state from the
     * handoff executor thread would race with ticking/movement.
     */
    public static PlayerState capturePlayerState() {
        MinecraftClient client = MinecraftClient.getInstance();
        if (client == null || !client.isOnThread()) {
            return null;
        }
        ClientPlayNetworkHandler handler = client.getNetworkHandler();
        if (handler == null || client.world == null || client.player == null) {
            return null;
        }
        ServerInfo server = handler.getServerInfo();
        if (server == null) return null;

        PlayerEntity player = client.player;
        ClientWorld world = client.world;

        PlayerState state = new PlayerState();
        UUID uuid = client.getSession().getUuidOrNull();
        state.uuid = uuid != null ? uuid.toString() : null;
        state.username = client.getSession().getUsername();
        state.serverAddress = server.address;
        state.serverName = server.name;
        state.dimension = world.getRegistryKey().getValue().toString();
        state.x = player.getX();
        state.y = player.getY();
        state.z = player.getZ();
        state.yaw = player.getYaw();
        state.pitch = player.getPitch();
        state.onGround = player.isOnGround();
        state.health = player.getHealth();
        state.foodLevel = player.getHungerManager().getFoodLevel();
        state.saturation = player.getHungerManager().getSaturationLevel();
        GameMode gm = client.interactionManager != null ? client.interactionManager.getCurrentGameMode() : null;
        // Protocol-facing names are the enum constants (survival/creative/...),
        // not localized display text.
        state.gameMode = gm != null ? gm.name().toLowerCase(Locale.ROOT) : "survival";
        state.experience = player.experienceLevel;
        state.experienceProgress = player.experienceProgress;
        state.capturedAtEpochMs = System.currentTimeMillis();
        // Inventory/health/gamemode are restored by the server from saved
        // player data for the same UUID; a client cannot inject them.
        return state;
    }

    /** Starts the handoff process. Must be called on the client main thread. */
    public static CompletableFuture<Boolean> startHandoff() {
        if (isHandoffInProgress()) {
            return CompletableFuture.completedFuture(false);
        }
        // 1. Capture on the main thread, before any async work.
        PlayerState captured = capturePlayerState();
        if (captured == null) {
            setError("Not connected to a server");
            return CompletableFuture.completedFuture(false);
        }
        if (!CloudSync.enabled()) {
            // Config is normally loaded at startup; retry once in case the
            // properties file was created/edited while the game was running.
            try {
                ActiveServers.CONFIG.load();
            } catch (Exception ex) {
                ActiveServers.LOGGER.warn("Could not reload ServerDock settings", ex);
            }
        }
        if (!CloudSync.enabled()) {
            setError("Cloud not configured (backend URL/token missing)");
            return CompletableFuture.completedFuture(false);
        }
        // Freeze local movement input to minimise drift between capture and takeover.
        MinecraftClient client = MinecraftClient.getInstance();
        if (client.player != null) {
            client.player.input = new Input();
            client.player.setSprinting(false);
        }
        final PlayerState playerState = captured;
        STATE.set(State.PREPARING);
        lastError = "";
        sessionId = "";
        cancelRequested = false;
        cancelReason = "";
        localDisconnectSignalled = false;
        authUserCode = "";
        authVerificationUri = "";
        ActiveServers.LOGGER.info("HANDOFF_STARTED capture dimension={} pos={},{},{} yaw={} pitch={} gamemode={}",
                playerState.dimension, playerState.x, playerState.y, playerState.z,
                playerState.yaw, playerState.pitch, playerState.gameMode);

        return CompletableFuture.supplyAsync(() -> {
            try {
                // Wake the (possibly sleeping, free-tier) worker in parallel so
                // it is awake by the time the handoff becomes pending.
                wakeWorker();

                // 2. Register session with backend (if not already)
                String backendUrl = ActiveServers.CONFIG.backendUrl();
                String token = ActiveServers.CONFIG.cloudToken();
                String clientId = CloudSync.clientId();

                // First register session
                JsonObject regBody = new JsonObject();
                regBody.addProperty("clientId", clientId);
                regBody.addProperty("serverAddress", playerState.serverAddress);
                regBody.addProperty("serverName", playerState.serverName);
                regBody.addProperty("origin", "local");
                regBody.addProperty("status", "local_connected");

                String regResp = send(backendUrl, "POST", "/api/v1/sessions/register", regBody, token);
                JsonObject regJson = GSON.fromJson(regResp, JsonObject.class);
                sessionId = regJson.get("id").getAsString();

                // 3. Start handoff with player state
                JsonObject handoffBody = new JsonObject();
                handoffBody.addProperty("clientId", clientId);
                handoffBody.add("playerState", GSON.toJsonTree(playerState));

                String handoffResp = send(backendUrl, "POST", "/api/v1/sessions/" + sessionId + "/handoff/start", handoffBody, token);
                JsonObject handoffJson = GSON.fromJson(handoffResp, JsonObject.class);
                if (!"handoff_preparing".equals(handoffJson.get("status").getAsString())) {
                    setError("Backend rejected handoff start");
                    return false;
                }

                STATE.set(State.WAITING_WORKER);
                // 4. Poll for worker connection and verification
                return pollForCompletion(backendUrl, token, clientId);

            } catch (IOException | InterruptedException ex) {
                setError("Handoff failed: " + ex.getMessage());
                return false;
            }
        }, EXECUTOR);
    }

    /** Fire-and-forget wake-up ping for the free-tier worker service. */
    private static void wakeWorker() {
        String url = ActiveServers.CONFIG.workerHealthUrl();
        if (url == null || url.isBlank()) return;
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(url))
                    .timeout(Duration.ofSeconds(10)).GET().build();
            HTTP.sendAsync(req, HttpResponse.BodyHandlers.ofString())
                    .exceptionally(ex -> null);
        } catch (Exception ignored) {}
    }

    /** Poll the device-code relay; on a new code, show it and open the browser. */
    private static void fetchAuthCode(String backendUrl, String token, String clientId) {
        try {
            String resp = send(backendUrl, "GET",
                    "/api/v1/sessions/" + sessionId + "/handoff/auth_code?clientId=" + clientId, null, token);
            JsonObject json = GSON.fromJson(resp, JsonObject.class);
            if (!json.has("pending") || !json.get("pending").getAsBoolean()) return;
            String code = json.has("userCode") ? json.get("userCode").getAsString() : "";
            String uri = json.has("verificationUri") ? json.get("verificationUri").getAsString()
                    : "https://www.microsoft.com/link";
            if (code.isBlank() || code.equals(authUserCode)) return;
            authUserCode = code;
            authVerificationUri = uri;
            // Open the link WITH the code prefilled (?otc=...) so the browser
            // lands directly on the approval screen — the bare link shows an
            // empty page and the code (only in game chat, hidden behind the
            // pause menu) never reaches the user.
            String openUri = uri;
            if (json.has("verificationUriComplete")
                    && json.get("verificationUriComplete").isJsonPrimitive()
                    && !json.get("verificationUriComplete").getAsString().isBlank()) {
                openUri = json.get("verificationUriComplete").getAsString();
            } else if (!uri.contains("otc=")) {
                openUri = uri + (uri.contains("?") ? "&" : "?") + "otc=" + code;
            }
            final String signInUri = openUri;
            ActiveServers.LOGGER.info("Microsoft sign-in code {} at {}", code, signInUri);
            MinecraftClient client = MinecraftClient.getInstance();
            client.execute(() -> {
                try {
                    Util.getOperatingSystem().open(signInUri);
                } catch (Exception ex) {
                    ActiveServers.LOGGER.warn("Could not open browser for sign-in: {}", ex.getMessage());
                }
                if (client.player != null) {
                    client.player.sendMessage(net.minecraft.text.Text.literal(
                            "ServerDock: browser opened with code " + code + " prefilled - approve it there."), false);
                }
            });
        } catch (Exception ex) {
            ActiveServers.LOGGER.warn("Could not fetch sign-in code: {}", ex.getMessage());
        }
    }

    private static boolean pollForCompletion(String backendUrl, String token, String clientId) throws IOException, InterruptedException {
        long deadline = System.currentTimeMillis() + 120_000; // 2 minute timeout
        while (System.currentTimeMillis() < deadline) {
            if (cancelRequested) {
                try {
                    JsonObject failBody = new JsonObject();
                    failBody.addProperty("clientId", clientId);
                    failBody.addProperty("error", cancelReason.isBlank() ? "Cancelled by user" : cancelReason);
                    send(backendUrl, "POST", "/api/v1/sessions/" + sessionId + "/handoff/fail", failBody, token);
                } catch (Exception ignored) {}
                setError(cancelReason.isBlank() ? "Cancelled by user" : cancelReason);
                return false;
            }
            Thread.sleep(1000);
            String resp;
            try {
                resp = send(backendUrl, "GET", "/api/v1/sessions/" + sessionId + "?clientId=" + clientId, null, token);
            } catch (IOException ex) {
                // One timed-out poll (Render free-tier hiccup / cold start) must
                // not kill the whole handoff — log and keep polling.
                ActiveServers.LOGGER.warn("Handoff poll failed, retrying: {}", ex.getMessage());
                Thread.sleep(2000);
                continue;
            }
            JsonObject json = GSON.fromJson(resp, JsonObject.class);
            String status = json.get("status").getAsString();

            // Device-code relay: react to authPending on the session itself,
            // regardless of the exact status string, so the code/browser
            // prompt can never be missed by a status mismatch.
            if (json.has("authPending") && json.get("authPending").isJsonObject()) {
                JsonObject pending = json.getAsJsonObject("authPending");
                if (pending.has("userCode")
                        && !pending.get("userCode").getAsString().equals(authUserCode)) {
                    fetchAuthCode(backendUrl, token, clientId);
                }
            }

            // While waiting on the user (browser approval / local disconnect),
            // keep extending the deadline so approval time is not a timeout.
            if (status.equals("auth_pending") || status.equals("waiting_local_disconnect") || status.equals("awaiting_worker")) {
                deadline = Math.max(deadline, System.currentTimeMillis() + 120_000);
            }

            switch (status) {
                case "auth_pending": {
                    STATE.set(State.WAITING_WORKER);
                    fetchAuthCode(backendUrl, token, clientId);
                    break;
                }
                case "waiting_local_disconnect": {
                    STATE.set(State.WAITING_WORKER);
                    if (!localDisconnectSignalled) {
                        localDisconnectSignalled = true;
                        try {
                            JsonObject ldBody = new JsonObject();
                            ldBody.addProperty("clientId", clientId);
                            send(backendUrl, "POST", "/api/v1/sessions/" + sessionId + "/handoff/local_disconnected", ldBody, token);
                        } catch (Exception ex) {
                            ActiveServers.LOGGER.warn("Could not signal local disconnect: {}", ex.getMessage());
                        }
                        // Server rejected the worker's duplicate login; disconnect
                        // ourselves now so the worker can join and verify position.
                        completeLocalDisconnect();
                    }
                    break;
                }
                case "awaiting_worker":
                    STATE.set(State.WAITING_WORKER);
                    break;
                case "remote_authenticating":
                    STATE.set(State.WAITING_WORKER);
                    break;
                case "remote_established":
                    STATE.set(State.WORKER_CONNECTED);
                    break;
                case "remote_verified": {
                    // Only complete when the worker verified the preserved position.
                    boolean preserved = json.has("verification")
                            && json.get("verification").isJsonObject()
                            && json.get("verification").getAsJsonObject().has("positionPreserved")
                            && json.get("verification").getAsJsonObject().get("positionPreserved").getAsBoolean();
                    if (!preserved) {
                        setError("Worker verification did not confirm preserved position");
                        return false;
                    }
                    STATE.set(State.COMPLETING);
                    JsonObject completeBody = new JsonObject();
                    completeBody.addProperty("clientId", clientId);
                    send(backendUrl, "POST", "/api/v1/sessions/" + sessionId + "/handoff/complete", completeBody, token);
                    // Disconnect on the client thread and return to the title screen.
                    completeLocalDisconnect();
                    return true;
                }
                case "remote_verified_position_mismatch": {
                    String actual = json.has("verification") && json.get("verification").isJsonObject()
                            && json.get("verification").getAsJsonObject().has("actual")
                            ? json.get("verification").getAsJsonObject().get("actual").toString() : "unknown";
                    setError("Position was not preserved (actual: " + actual + ")");
                    return false;
                }
                case "local_disconnected":
                case "cloud_active":
                    STATE.set(State.COMPLETING);
                    completeLocalDisconnect();
                    return true;
                case "handoff_failed":
                    String error = json.has("lastError") && !json.get("lastError").isJsonNull()
                            ? json.get("lastError").getAsString() : "Unknown error";
                    setError("Worker reported failure: " + error);
                    return false;
                default:
                    break;
            }
        }
        setError("Handoff timed out waiting for worker");
        return false;
    }

    private static void completeLocalDisconnect() {
        MinecraftClient client = MinecraftClient.getInstance();
        Runnable task = () -> {
            // If the server already displaced this connection (duplicate login
            // when the worker joined with the same UUID), there is nothing to
            // disconnect gracefully; just make sure we land on the title screen.
            client.disconnect(new net.minecraft.client.gui.screen.TitleScreen(), false);
            ActiveServers.LOGGER.info("LOCAL_CLIENT_DISCONNECTED");
        };
        if (client.isOnThread()) {
            task.run();
        } else {
            client.execute(task);
        }
    }

    public static void cancelHandoff(String reason) {
        if (!isHandoffInProgress()) return;
        // Called from the main thread: never block it on HTTP. The polling
        // executor observes this flag, reports the failure, and stops.
        cancelReason = reason == null ? "" : reason;
        cancelRequested = true;
        setError(cancelReason.isBlank() ? "Cancelled by user" : cancelReason);
    }

    private static void setError(String msg) {
        lastError = msg;
        STATE.set(State.FAILED);
        ActiveServers.LOGGER.warn("Handoff error: {}", msg);
    }

    private static String send(String baseUrl, String method, String path, JsonObject body, String token) throws IOException, InterruptedException {
        String url = baseUrl.replaceAll("/+$", "") + path;
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(url))
                // 30s: Render free-tier services can take ~50s to wake; a single
                // short timeout used to abort the whole handoff.
                .timeout(Duration.ofSeconds(30))
                .header("Authorization", "Bearer " + token)
                .header("Accept", "application/json");
        if ("POST".equals(method)) {
            builder.header("Content-Type", "application/json");
            builder.POST(HttpRequest.BodyPublishers.ofString(body == null ? "{}" : GSON.toJson(body)));
        } else if ("DELETE".equals(method)) {
            builder.DELETE();
        } else {
            builder.GET();
        }
        HttpRequest request = builder.build();
        IOException last = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                HttpResponse<String> response = HTTP.send(request, HttpResponse.BodyHandlers.ofString());
                if (response.statusCode() >= 400) {
                    throw new IOException("HTTP " + response.statusCode() + ": " + response.body());
                }
                return response.body();
            } catch (IOException ex) {
                last = ex;
                if (attempt == 0) Thread.sleep(3000);
            }
        }
        throw last;
    }

    /** Player state serializable to JSON for handoff. */
    public static class PlayerState {
        public String uuid;
        public String username;
        public String serverAddress;
        public String serverName;
        public String dimension;
        public double x, y, z;
        public float yaw, pitch;
        public boolean onGround;
        public float health;
        public int foodLevel;
        public float saturation;
        public String gameMode;
        public int experience;
        public float experienceProgress;
        public long capturedAtEpochMs;
    }
}