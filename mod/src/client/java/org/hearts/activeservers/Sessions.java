
package org.hearts.activeservers;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.minecraft.client.resource.server.ServerResourcePackLoader;
import net.minecraft.entity.Entity;
import net.minecraft.entity.player.PlayerEntity;
import net.minecraft.network.ClientConnection;
import net.minecraft.network.listener.PacketListener;
import net.minecraft.text.Text;
import net.minecraft.network.packet.Packet;
import net.minecraft.client.option.KeyBinding;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.hud.InGameHud;
import net.minecraft.client.gui.screen.NoticeScreen;
import net.minecraft.client.gui.screen.MessageScreen;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.gui.screen.TitleScreen;
import net.minecraft.client.network.ClientPlayNetworkHandler;
import net.minecraft.client.network.ServerInfo;
import net.minecraft.client.input.KeyboardInput;
import net.minecraft.client.input.Input;
import net.minecraft.client.network.message.MessageHandler;
import net.minecraft.network.DisconnectionInfo;
import net.minecraft.network.packet.c2s.play.ClientTickEndC2SPacket;
import org.hearts.activeservers.ActiveServers;
import org.hearts.activeservers.ClientFrame;
import org.hearts.activeservers.ContextScope;
import org.hearts.activeservers.ResourcePacks;
import org.hearts.activeservers.SelectiveDrain;
import org.hearts.activeservers.mixin.BatchEntryAccess;
import org.hearts.activeservers.mixin.BatcherAccess;
import org.hearts.activeservers.mixin.ClientAccess;

public final class Sessions {
    private static final Map<ClientConnection, Session> PARKED = new ConcurrentHashMap<ClientConnection, Session>();
    private static final List<Session> HISTORY = new ArrayList<Session>();
    private static Session processing;
    private static Session pendingResume;
    private static int revision;
    private static long lastBackgroundTick;

    private Sessions() {
    }

    public static List<Session> list() {
        return List.copyOf(HISTORY);
    }

    public static int revision() {
        return revision;
    }

    public static boolean background() {
        return processing != null && MinecraftClient.getInstance().isOnThread();
    }

    public static boolean parked(ClientConnection connection) {
        return PARKED.containsKey(connection);
    }

    public static boolean hasParked() {
        return !PARKED.isEmpty();
    }

    public static ServerResourcePackLoader backgroundPacks() {
        return Sessions.background() ? Sessions.processing.packs : null;
    }

    public static int workspaceIntegrationVersion() {
        return 1;
    }

    public static UUID parkForWorkspace() {
        ClientPlayNetworkHandler handler = MinecraftClient.getInstance().getNetworkHandler();
        if (handler == null || !Sessions.park()) {
            return null;
        }
        Session session = PARKED.get(handler.getConnection());
        return session == null ? null : session.id;
    }

    public static UUID findForWorkspace(String address) {
        Session session = Sessions.find(address);
        return session == null ? null : session.id;
    }

    public static boolean resumeFromWorkspace(UUID id) {
        MinecraftClient client = MinecraftClient.getInstance();
        if (client.world != null || client.getServer() != null) {
            return false;
        }
        Session session = HISTORY.stream().filter(s -> s.id.equals(id) && s.connected()).findFirst().orElse(null);
        if (session == null) {
            return false;
        }
        Sessions.resume(session);
        return pendingResume == session || client.getNetworkHandler() == session.handler && session.connection.isOpen();
    }

    public static boolean park() {
        return Sessions.park(true);
    }

    private static boolean park(boolean reloadPacks) {
        ServerResourcePackLoader empty;
        MinecraftClient c = MinecraftClient.getInstance();
        ClientPlayNetworkHandler handler = c.getNetworkHandler();
        if (handler == null || c.world == null || c.player == null || c.isInSingleplayer()) {
            return false;
        }
        if (!handler.getConnection().isOpen() || !handler.isLoaded()) {
            Sessions.notice("Wait until the server has finished loading.");
            return false;
        }
        if (PARKED.size() >= ActiveServers.CONFIG.limit()) {
            Sessions.notice("Your background server limit is " + ActiveServers.CONFIG.limit() + ". Raise it in ServerDock Settings or disconnect a session first.");
            return false;
        }
        if (!ResourcePacks.readyToSwitch()) {
            Sessions.notice("Wait for the resource pack download or reload to finish, then try again.");
            return false;
        }
        ServerInfo server = handler.getServerInfo();
        if (server == null || server.isRealm()) {
            Sessions.notice("Background sessions support ordinary multiplayer servers. Realms and singleplayer are not supported.");
            return false;
        }
        try {
            empty = ResourcePacks.fresh();
        }
        catch (Exception ex) {
            ActiveServers.LOGGER.warn("Cannot create a session resource pack loader", (Throwable)ex);
            Sessions.notice("Could not prepare resource packs. Check the client log.");
            return false;
        }
        if (c.player.currentScreenHandler != c.player.playerScreenHandler) {
            c.player.closeHandledScreen();
        }
        c.interactionManager.cancelBlockBreaking();
        if (c.player.isUsingItem()) {
            c.interactionManager.stopUsingItem((PlayerEntity)c.player);
        }
        KeyBinding.unpressAll();
        c.player.input = new Input();
        c.player.setSprinting(false);
        c.setScreen(null);
        Session session = new Session(server, handler, ClientFrame.capture());
        HISTORY.removeIf(old -> !old.connected() && Sessions.sameAddress(old.server.address, server.address));
        HISTORY.add(session);
        PARKED.put(session.connection, session);
        CloudSync.onParked(session);
        ++revision;
        c.getSoundManager().stopAll();
        c.worldRenderer.setWorld(null);
        c.particleManager.setWorld(null);
        c.gameRenderer.setWorld(null);
        c.gameRenderer.reset();
        c.world = null;
        c.player = null;
        c.interactionManager = null;
        ClientAccess access = (ClientAccess)c;
        access.activeServers$setCamera(null);
        access.activeServers$setHud(new InGameHud(c));
        access.activeServers$setMessages(new MessageHandler(c));
        c.targetedEntity = null;
        c.crosshairTarget = null;
        c.options.setServerViewDistance(0);
        c.mouse.unlockCursor();
        c.setScreen((Screen)new TitleScreen());
        ResourcePacks.park(session.packs, empty, reloadPacks);
        c.updateWindowTitle();
        return true;
    }

    public static boolean sameAddress(String left, String right) {
        return Sessions.normalAddress(left).equals(Sessions.normalAddress(right));
    }

    private static String normalAddress(String address) {
        String value = address.trim().toLowerCase(Locale.ROOT);
        return value.endsWith(":25565") ? value.substring(0, value.length() - 6) : value;
    }

    public static Session find(String address) {
        return HISTORY.stream().filter(s -> s.connected() && Sessions.sameAddress(s.server.address, address)).findFirst().orElse(null);
    }

    public static void resume(Session session) {
        MinecraftClient c = MinecraftClient.getInstance();
        if (!session.connected() || session.frame == null) {
            Sessions.notice("This session has ended. Select Reconnect to log in again.");
            return;
        }
        if (!ResourcePacks.readyToSwitch()) {
            pendingResume = session;
            c.setScreen((Screen)new MessageScreen((Text)Text.literal((String)"Waiting for resource packs before switching server...")));
            return;
        }
        pendingResume = null;
        if (c.world != null && !Sessions.park(false)) {
            return;
        }
        c.getPacketApplyBatcher().apply();
        if (!session.connected() || session.frame == null) {
            Sessions.notice("The server disconnected this session before it could be resumed.");
            return;
        }
        if (c.currentScreen != null) {
            c.currentScreen.removed();
        }
        ClientFrame frame = session.frame;
        PARKED.remove(session.connection);
        HISTORY.remove(session);
        CloudSync.onResumed(session);
        ++revision;
        frame.install();
        c.currentScreen = null;
        c.getSoundManager().stopAll();
        c.getMapTextureManager().clear();
        c.worldRenderer.setWorld(c.world);
        c.particleManager.setWorld(c.world);
        c.gameRenderer.setWorld(c.world);
        if (c.player != null) {
            c.player.input = new KeyboardInput(c.options);
        }
        c.setCameraEntity((Entity)(frame.camera() != null ? frame.camera() : c.player));
        KeyBinding.unpressAll();
        c.setScreen(frame.screen());
        ResourcePacks.resume(session.packs);
        if (frame.screen() == null) {
            c.mouse.lockCursor();
        }
        c.updateWindowTitle();
    }

    /*
     * WARNING - Removed try catching itself - possible behaviour change.
     */
    public static void apply(PacketListener listener, Runnable action) {
        Session session;
        if (listener instanceof ClientPlayNetworkHandler) {
            ClientPlayNetworkHandler play = (ClientPlayNetworkHandler)listener;
            session = PARKED.get(play.getConnection());
        } else {
            session = null;
        }
        if (session == null) {
            action.run();
            return;
        }
        if (session.failure != null || session.frame == null) {
            return;
        }
        Session previous = processing;
        processing = session;
        try {
            ContextScope.run(ClientFrame::capture, ClientFrame::install, session.frame, frame -> {
                if (session.failure == null) {
                    session.frame = frame;
                    if (frame.player() != null) {
                        frame.player().input = new Input();
                    }
                }
            }, action);
        }
        finally {
            processing = previous;
        }
    }

    public static void tick() {
        if (processing != null) {
            return;
        }
        lastBackgroundTick = System.nanoTime();
        for (Session session : List.copyOf(PARKED.values())) {
            try {
                if (!session.connection.isOpen()) {
                    session.connection.handleDisconnection();
                    continue;
                }
                Sessions.apply((PacketListener)session.handler, () -> {
                    MinecraftClient c = MinecraftClient.getInstance();
                    session.connection.tick();
                    if (!session.connection.isOpen() || session.failure != null || c.world == null || c.player == null) {
                        return;
                    }
                    c.player.input = new Input();
                    c.world.getTickManager().step();
                    c.world.runQueuedChunkUpdates();
                    c.world.getChunkManager().getLightingProvider().doLightUpdates();
                    c.world.tickEntities();
                    c.world.tickBlockEntities();
                    c.world.tick(() -> true);
                    c.getMessageHandler().processDelayedMessages();
                    c.inGameHud.tick(false);
                    session.handler.sendPacket((Packet)ClientTickEndC2SPacket.INSTANCE);
                });
            }
            catch (Exception ex) {
                ActiveServers.LOGGER.error("Background session failed; closing only that connection", (Throwable)ex);
                Sessions.disconnect(session, (Text)Text.literal((String)"Background session error. See the client log."));
            }
        }
        if (pendingResume != null) {
            if (!pendingResume.connected()) {
                pendingResume = null;
                Sessions.notice("The requested session ended while waiting for resource packs.");
            } else if (ResourcePacks.readyToSwitch()) {
                Session requested = pendingResume;
                pendingResume = null;
                Sessions.resume(requested);
            }
        }
        CloudSync.tick();
    }

    public static void loadingTick() {
        if (processing != null || PARKED.isEmpty() || System.nanoTime() - lastBackgroundTick < 50000000L) {
            return;
        }
        Queue<Object> queue = ((BatcherAccess)MinecraftClient.getInstance().getPacketApplyBatcher()).activeServers$entries();
        SelectiveDrain.drain(queue, entry -> {
            ClientPlayNetworkHandler play;
            PacketListener listener = ((BatchEntryAccess)entry).activeServers$listener();
            return listener instanceof ClientPlayNetworkHandler && Sessions.parked((play = (ClientPlayNetworkHandler)listener).getConnection());
        }, entry -> ((BatchEntryAccess)entry).activeServers$apply(), 4096);
        Sessions.tick();
    }

    public static void disconnect(Session session, Text reason) {
        session.connection.disconnect(reason);
        session.connection.handleDisconnection();
        if (session.failure == null) {
            Sessions.ended(session.connection, new DisconnectionInfo(reason));
        }
    }

    public static boolean ended(ClientConnection connection, DisconnectionInfo info) {
        Session oldest;
        Session session = PARKED.get(connection);
        if (session == null) {
            return false;
        }
        if (!MinecraftClient.getInstance().isOnThread()) {
            MinecraftClient.getInstance().execute(() -> Sessions.ended(connection, info));
            return true;
        }
        session.failure = info.comp_2853();
        CloudSync.onEnded(session);
        PARKED.remove(connection);
        ResourcePacks.release(session.packs);
        session.handler.unloadWorld();
        session.frame = null;
        ++revision;
        while (HISTORY.size() > 12 && (oldest = (Session)HISTORY.stream().filter(s -> !s.connected()).findFirst().orElse(null)) != null) {
            HISTORY.remove(oldest);
        }
        return true;
    }

    public static void unsupported(ClientConnection connection, String reason) {
        Session session = PARKED.get(connection);
        if (session != null) {
            MinecraftClient.getInstance().execute(() -> Sessions.disconnect(session, (Text)Text.literal((String)reason)));
        }
    }

    public static void remove(Session session) {
        if (session.connected()) {
            Sessions.disconnect(session, (Text)Text.literal((String)"Disconnected from ServerDock"));
        }
        CloudSync.onRemoved(session);
        HISTORY.remove(session);
        ++revision;
    }

    public static void shutdown() {
        CloudSync.onShutdown(List.copyOf(PARKED.values()));
        for (Session session : List.copyOf(PARKED.values())) {
            Sessions.disconnect(session, (Text)Text.literal((String)"Minecraft is closing"));
        }
        CloudSync.reset();
        PARKED.clear();
        HISTORY.clear();
        pendingResume = null;
    }

    public static void notice(String message) {
        MinecraftClient c = MinecraftClient.getInstance();
        Screen parent = c.currentScreen;
        c.setScreen((Screen)new NoticeScreen(() -> c.setScreen(parent), (Text)Text.literal((String)"ServerDock"), (Text)Text.literal((String)message), (Text)Text.literal((String)"Back"), true));
    }

    public static final class Session {
        public final UUID id = UUID.randomUUID();
        public final ServerInfo server;
        final ClientPlayNetworkHandler handler;
        final ClientConnection connection;
        final ServerResourcePackLoader packs;
        ClientFrame frame;
        public Text failure;

        Session(ServerInfo server, ClientPlayNetworkHandler handler, ClientFrame frame) {
            this.server = server;
            this.handler = handler;
            this.connection = handler.getConnection();
            this.frame = frame;
            this.packs = ResourcePacks.visible();
        }

        public boolean connected() {
            return this.failure == null && this.connection.isOpen() && PARKED.containsKey(this.connection);
        }

        public boolean packUpdatePending() {
            return ResourcePacks.pending(this.packs);
        }
    }
}

