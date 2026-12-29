
package org.hearts.activeservers.mixin;

import java.nio.file.Path;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(targets={"net/minecraft/client/resource/server/ServerResourcePackManager$PackEntry"})
public interface PackEntryAccess {
    @Accessor(value="accepted")
    public boolean activeServers$accepted();

    @Accessor(value="path")
    public Path activeServers$path();

    @Invoker(value="isDiscarded")
    public boolean activeServers$discarded();
}

