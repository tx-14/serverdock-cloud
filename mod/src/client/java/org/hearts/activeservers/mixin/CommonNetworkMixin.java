
package org.hearts.activeservers.mixin;

import net.minecraft.network.ClientConnection;
import net.minecraft.client.network.ClientCommonNetworkHandler;
import net.minecraft.network.packet.s2c.common.ServerTransferS2CPacket;
import net.minecraft.network.DisconnectionInfo;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={ClientCommonNetworkHandler.class})
public abstract class CommonNetworkMixin {
    @Shadow
    @Final
    protected ClientConnection connection;

    @Inject(method={"onDisconnected"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$ended(DisconnectionInfo info, CallbackInfo ci) {
        if (Sessions.ended(this.connection, info)) {
            ci.cancel();
        }
    }

    @Inject(method={"onServerTransfer"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$transfer(ServerTransferS2CPacket packet, CallbackInfo ci) {
        if (Sessions.parked(this.connection)) {
            Sessions.unsupported(this.connection, "Server requested a transfer. Reconnect normally to continue.");
            ci.cancel();
        }
    }
}

