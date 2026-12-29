
package org.hearts.activeservers.mixin;

import net.minecraft.network.listener.PacketListener;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(targets={"net/minecraft/network/PacketApplyBatcher$Entry"})
public interface BatchEntryAccess {
    @Accessor(value="comp_4821")
    public PacketListener activeServers$listener();

    @Invoker(value="apply")
    public void activeServers$apply();
}

