
package org.hearts.activeservers.mixin;

import net.minecraft.client.network.ClientPlayNetworkHandler;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={ClientPlayNetworkHandler.class})
public abstract class PlayNetworkMixin {
    @Inject(method={"onEnterReconfiguration"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$reconfigure(CallbackInfo ci) {
        ClientPlayNetworkHandler handler = (ClientPlayNetworkHandler)(Object)this;
        if (Sessions.parked(handler.getConnection())) {
            Sessions.unsupported(handler.getConnection(), "Server requested configuration changes. Reconnect normally to continue.");
            ci.cancel();
        }
    }

    @Inject(method={"onDebugSample", "onGameTestHighlightPos"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$debug(CallbackInfo ci) {
        if (Sessions.parked(((ClientPlayNetworkHandler)(Object)this).getConnection())) {
            ci.cancel();
        }
    }
}

