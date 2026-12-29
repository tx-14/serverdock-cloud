
package org.hearts.activeservers;

import net.minecraft.entity.Entity;
import net.minecraft.util.hit.HitResult;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.hud.InGameHud;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.network.ClientPlayerInteractionManager;
import net.minecraft.client.world.ClientWorld;
import net.minecraft.client.network.ClientPlayerEntity;
import net.minecraft.client.session.report.AbuseReportContext;
import net.minecraft.client.network.message.MessageHandler;
import org.hearts.activeservers.mixin.ClientAccess;
import org.hearts.activeservers.mixin.OptionsAccess;

record ClientFrame(ClientWorld world, ClientPlayerEntity player, ClientPlayerInteractionManager interaction, Entity camera, InGameHud hud, MessageHandler messages, AbuseReportContext reports, Screen screen, Entity target, HitResult hit, int serverDistance) {
    static ClientFrame capture() {
        MinecraftClient c = MinecraftClient.getInstance();
        return new ClientFrame(c.world, c.player, c.interactionManager, c.getCameraEntity(), c.inGameHud, c.getMessageHandler(), c.getAbuseReportContext(), c.currentScreen, c.targetedEntity, c.crosshairTarget, ((OptionsAccess)c.options).activeServers$getServerDistance());
    }

    void install() {
        MinecraftClient c = MinecraftClient.getInstance();
        ClientAccess access = (ClientAccess)c;
        c.world = this.world;
        c.player = this.player;
        c.interactionManager = this.interaction;
        access.activeServers$setCamera(this.camera);
        access.activeServers$setHud(this.hud);
        access.activeServers$setMessages(this.messages);
        access.activeServers$setReports(this.reports);
        c.currentScreen = this.screen;
        c.targetedEntity = this.target;
        c.crosshairTarget = this.hit;
        c.options.setServerViewDistance(this.serverDistance);
    }
}

