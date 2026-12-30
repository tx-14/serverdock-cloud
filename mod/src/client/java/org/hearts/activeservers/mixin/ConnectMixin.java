
package org.hearts.activeservers.mixin;

import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.screen.multiplayer.ConnectScreen;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.network.ServerAddress;
import net.minecraft.client.network.ServerInfo;
import net.minecraft.client.network.CookieStorage;
import org.hearts.activeservers.CloudSync;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={ConnectScreen.class})
public abstract class ConnectMixin {
    @Inject(method={"connect"}, at={@At(value="HEAD")}, cancellable=true)
    private static void activeServers$existing(Screen screen, MinecraftClient client, ServerAddress address, ServerInfo info, boolean quickPlay, CookieStorage cookies, CallbackInfo ci) {
        Sessions.Session parked = Sessions.find(info.address);
        if (parked == null) {
            // If a cloud worker holds this server, ask it to leave so we can play.
            CloudSync.requestResumeForAddress(info.address);
        }
        if (parked != null && cookies == null) {
            Sessions.resume(parked);
            ci.cancel();
        }
    }
}

