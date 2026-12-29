
package org.hearts.activeservers.mixin;

import net.minecraft.network.listener.PacketListener;
import net.minecraft.network.packet.Packet;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

@Mixin(targets={"net/minecraft/network/PacketApplyBatcher$Entry"})
public abstract class PacketBatchMixin {
    @Redirect(method={"apply"}, at=@At(value="INVOKE", target="Lnet/minecraft/network/packet/Packet;apply(Lnet/minecraft/network/listener/PacketListener;)V"))
    private void activeServers$apply(Packet packet, PacketListener listener) {
        Sessions.apply(listener, () -> packet.apply(listener));
    }
}

