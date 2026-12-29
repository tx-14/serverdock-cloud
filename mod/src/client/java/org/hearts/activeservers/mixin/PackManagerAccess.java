
package org.hearts.activeservers.mixin;

import java.util.List;
import net.minecraft.client.resource.server.ServerResourcePackManager;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(value={ServerResourcePackManager.class})
public interface PackManagerAccess {
    @Accessor(value="packs")
    public List<?> activeServers$packs();
}

