
package org.hearts.activeservers.mixin;

import net.minecraft.client.option.GameOptions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;

@Mixin(value={GameOptions.class})
public interface OptionsAccess {
    @Accessor(value="serverViewDistance")
    public int activeServers$getServerDistance();
}

