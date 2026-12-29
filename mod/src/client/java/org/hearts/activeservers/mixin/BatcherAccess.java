
package org.hearts.activeservers.mixin;

import java.util.Queue;
import net.minecraft.network.PacketApplyBatcher;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(value={PacketApplyBatcher.class})
public interface BatcherAccess {
    @Accessor(value="entries")
    public Queue<Object> activeServers$entries();
}

