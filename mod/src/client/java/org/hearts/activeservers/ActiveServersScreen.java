
package org.hearts.activeservers;

import java.util.Collection;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import net.minecraft.client.input.KeyInput;
import net.minecraft.text.Text;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.gui.widget.EntryListWidget;
import net.minecraft.client.gui.Element;
import net.minecraft.client.gui.screen.multiplayer.ConnectScreen;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.screen.multiplayer.MultiplayerServerListWidget;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.gui.screen.multiplayer.MultiplayerScreen;
import net.minecraft.client.network.ServerAddress;
import net.minecraft.client.option.ServerList;
import net.minecraft.client.network.ServerInfo;
import org.hearts.activeservers.Sessions;
import org.hearts.activeservers.SettingsScreen;

public final class ActiveServersScreen
extends MultiplayerScreen {
    private final Screen parentScreen;
    private MemoryServerList memory;
    private final Map<ServerInfo, Sessions.Session> rows = new IdentityHashMap<ServerInfo, Sessions.Session>();
    private ButtonWidget resumeButton;
    private ButtonWidget disconnectButton;
    private int lastRevision;

    public ActiveServersScreen(Screen parent) {
        super(parent);
        this.parentScreen = parent;
    }

    protected void init() {
        this.memory = new MemoryServerList(this.client);
        this.rows.clear();
        for (Sessions.Session session : Sessions.list()) {
            ServerInfo copy = new ServerInfo(session.server.name, session.server.address, session.server.getServerType());
            copy.copyWithSettingsFrom(session.server);
            copy.setStatus(ServerInfo.Status.INITIAL);
            this.memory.add(copy, false);
            this.rows.put(copy, session);
        }
        this.serverListWidget = (MultiplayerServerListWidget)this.addDrawableChild(new ActiveList(this, this.client, this.width, Math.max(40, this.height - 104), 38, this.memory));
        this.resumeButton = (ButtonWidget)this.addDrawableChild(ButtonWidget.builder((Text)Text.literal((String)"Resume"), b -> this.resumeSelected()).dimensions(this.width / 2 - 154, this.height - 56, 74, 20).build());
        this.disconnectButton = (ButtonWidget)this.addDrawableChild(ButtonWidget.builder((Text)Text.literal((String)"Disconnect"), b -> {
            Sessions.Session selected = this.selected();
            if (selected != null) {
                Sessions.remove(selected);
                this.client.setScreen((Screen)new ActiveServersScreen(this.parentScreen));
            }
        }).dimensions(this.width / 2 - 76, this.height - 56, 74, 20).build());
        this.addDrawableChild(ButtonWidget.builder((Text)Text.literal((String)"Settings"), b -> this.client.setScreen((Screen)new SettingsScreen((Screen)this))).dimensions(this.width / 2 + 2, this.height - 56, 74, 20).build());
        this.addDrawableChild(ButtonWidget.builder((Text)Text.literal((String)"Back"), b -> this.close()).dimensions(this.width / 2 + 80, this.height - 56, 74, 20).build());
        this.lastRevision = Sessions.revision();
        this.updateButtonActivationStates();
    }

    private Sessions.Session selected() {
        if (this.serverListWidget != null) {
            MultiplayerServerListWidget.Entry selectedEntry = this.serverListWidget.getSelectedOrNull();
            if (selectedEntry instanceof MultiplayerServerListWidget.ServerEntry) {
                return this.rows.get(((MultiplayerServerListWidget.ServerEntry)selectedEntry).getServer());
            }
        }
        return null;
    }

    private void resumeSelected() {
        if (this.serverListWidget != null) {
            MultiplayerServerListWidget.Entry selectedEntry = this.serverListWidget.getSelectedOrNull();
            if (selectedEntry instanceof MultiplayerServerListWidget.ServerEntry) {
                this.connect(((MultiplayerServerListWidget.ServerEntry)selectedEntry).getServer());
            }
        }
    }

    public void connect(ServerInfo info) {
        Sessions.Session session = this.rows.get(info);
        if (session == null) {
            return;
        }
        if (session.connected()) {
            Sessions.resume(session);
        } else {
            Sessions.remove(session);
            ConnectScreen.connect((Screen)this, (MinecraftClient)this.client, (ServerAddress)ServerAddress.parse((String)info.address), (ServerInfo)info, (boolean)false, null);
        }
    }

    protected void updateButtonActivationStates() {
        if (this.resumeButton == null || this.disconnectButton == null) {
            return;
        }
        Sessions.Session selected = this.selected();
        this.resumeButton.active = selected != null;
        this.disconnectButton.active = selected != null;
        this.resumeButton.setMessage((Text)Text.literal((String)(selected != null && !selected.connected() ? "Reconnect" : "Resume")));
        this.disconnectButton.setMessage((Text)Text.literal((String)(selected != null && !selected.connected() ? "Remove" : "Disconnect")));
    }

    public ServerList getServerList() {
        return this.memory;
    }

    public void tick() {
        this.getServerListPinger().tick();
        if (this.lastRevision != Sessions.revision()) {
            this.client.setScreen((Screen)new ActiveServersScreen(this.parentScreen));
            return;
        }
        this.updateButtonActivationStates();
    }

    protected void refreshWidgetPositions() {
        if (this.serverListWidget != null) {
            this.removed();
        }
        this.clearAndInit();
    }

    public boolean keyPressed(KeyInput input) {
        if (input.key() == 294) {
            this.client.setScreen((Screen)new ActiveServersScreen(this.parentScreen));
            return true;
        }
        return super.keyPressed(input);
    }

    public void render(DrawContext context, int mouseX, int mouseY, float delta) {
        Sessions.Session selected;
        super.render(context, mouseX, mouseY, delta);
        context.drawCenteredTextWithShadow(this.textRenderer, (Text)Text.literal((String)"ServerDock"), this.width / 2, 12, -1);
        if (this.rows.isEmpty()) {
            context.drawCenteredTextWithShadow(this.textRenderer, (Text)Text.literal((String)"Shift + Disconnect on a server to keep it here."), this.width / 2, this.height / 2 - 10, -5592406);
        }
        String message = (selected = this.selected()) == null ? "Sessions stay connected while Minecraft is running. " + CloudSync.describe(null) : (selected.connected() ? (selected.packUpdatePending() ? "Resource pack update ready \u2014 resume to apply it. " : "Connected in the background \u2014 double-click to resume. ") + CloudSync.describe(selected) : "Disconnected: " + (selected.failure == null ? "Connection ended" : selected.failure.getString()) + " " + CloudSync.describe(selected));
        context.drawCenteredTextWithShadow(this.textRenderer, this.textRenderer.trimToWidth(message, Math.max(40, this.width - 24)), this.width / 2, this.height - 25, selected != null && !selected.connected() ? -30584 : -5592406);
    }

    public void close() {
        this.client.setScreen(this.parentScreen);
    }

    private static final class MemoryServerList
    extends ServerList {
        MemoryServerList(MinecraftClient client) {
            super(client);
        }

        public void saveFile() {
        }
    }

    private static final class ActiveList
    extends MultiplayerServerListWidget {
        ActiveList(MultiplayerScreen screen, MinecraftClient client, int width, int height, int top, ServerList servers) {
            super(screen, client, width, height, top, 36);
            this.setServers(servers);
        }

        public void setServers(ServerList servers) {
            super.setServers(servers);
            for (MultiplayerServerListWidget.Entry entry : this.children().stream()
                    .filter(e -> e instanceof MultiplayerServerListWidget.Entry)
                    .map(e -> (MultiplayerServerListWidget.Entry)e)
                    .toList()) {
                if (entry instanceof MultiplayerServerListWidget.ServerEntry) continue;
                this.removeEntry(entry);
            }
        }
    }
}

