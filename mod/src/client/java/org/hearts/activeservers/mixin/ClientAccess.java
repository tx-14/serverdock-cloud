
package org.hearts.activeservers.mixin;

import net.minecraft.client.resource.server.ServerResourcePackLoader;
import net.minecraft.entity.Entity;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.hud.InGameHud;
import net.minecraft.client.session.report.AbuseReportContext;
import net.minecraft.client.network.message.MessageHandler;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Mutable;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(value={MinecraftClient.class})
public interface ClientAccess {
    @Accessor(value="serverResourcePackLoader")
    public ServerResourcePackLoader activeServers$packLoader();

    @Mutable
    @Accessor(value="serverResourcePackLoader")
    public void activeServers$packLoader(ServerResourcePackLoader var1);

    @Accessor(value="cameraEntity")
    public void activeServers$setCamera(Entity var1);

    @Mutable
    @Accessor(value="inGameHud")
    public void activeServers$setHud(InGameHud var1);

    @Mutable
    @Accessor(value="messageHandler")
    public void activeServers$setMessages(MessageHandler var1);

    @Accessor(value="abuseReportContext")
    public void activeServers$setReports(AbuseReportContext var1);
}

