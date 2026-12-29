
package org.hearts.activeservers.mixin;

import net.minecraft.client.util.Window;
import net.minecraft.client.resource.server.ServerResourcePackLoader;
import net.minecraft.server.integrated.IntegratedServer;
import net.minecraft.entity.Entity;
import net.minecraft.text.Text;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.util.InputUtil;
import net.minecraft.client.gui.screen.GameMenuScreen;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.world.ClientWorld;
import org.hearts.activeservers.Sessions;
import org.hearts.activeservers.mixin.ClientAccess;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(value={MinecraftClient.class})
public abstract class ClientMixin {
    @Inject(method={"getServerResourcePackProvider"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$sessionPacks(CallbackInfoReturnable<ServerResourcePackLoader> cir) {
        ServerResourcePackLoader packs = Sessions.backgroundPacks();
        if (packs != null) {
            cir.setReturnValue(packs);
        }
    }

    @Inject(method={"disconnect"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$park(Text reason, CallbackInfo ci) {
        MinecraftClient client = (MinecraftClient)(Object)this;
        if (client.currentScreen instanceof GameMenuScreen && !client.isInSingleplayer() && (InputUtil.isKeyPressed((Window)client.getWindow(), (int)340) || InputUtil.isKeyPressed((Window)client.getWindow(), (int)344))) {
            Sessions.park();
            ci.cancel();
        }
    }

    @Inject(method={"tick"}, at={@At(value="TAIL")})
    private void activeServers$tick(CallbackInfo ci) {
        Sessions.tick();
    }

    @Inject(method={"render"}, at={@At(value="HEAD")})
    private void activeServers$loading(boolean tick, CallbackInfo ci) {
        if (!tick) {
            Sessions.loadingTick();
        }
    }

    @Inject(method={"isInSingleplayer", "isIntegratedServerRunning", "isPaused"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$remoteContext(CallbackInfoReturnable<Boolean> cir) {
        if (Sessions.background()) {
            cir.setReturnValue(false);
        }
    }

    @Inject(method={"getServer"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$remoteServer(CallbackInfoReturnable<IntegratedServer> cir) {
        if (Sessions.background()) {
            cir.setReturnValue(null);
        }
    }

    @Inject(method={"stop"}, at={@At(value="HEAD")})
    private void activeServers$stop(CallbackInfo ci) {
        Sessions.shutdown();
    }

    @Inject(method={"setWorld"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$rendererWorld(ClientWorld world, boolean stopSounds, CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }

    @Inject(method={"setScreen"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$backgroundScreen(Screen screen, CallbackInfo ci) {
        if (Sessions.background()) {
            ((MinecraftClient)(Object)this).currentScreen = screen;
            ci.cancel();
        }
    }

    @Inject(method={"setScreenAndRender"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$backgroundRender(Screen screen, CallbackInfo ci) {
        if (Sessions.background()) {
            ((MinecraftClient)(Object)this).currentScreen = screen;
            ci.cancel();
        }
    }

    @Inject(method={"setCameraEntity"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$camera(Entity entity, CallbackInfo ci) {
        if (Sessions.background()) {
            ((ClientAccess)((Object)this)).activeServers$setCamera(entity);
            ci.cancel();
        }
    }
}

