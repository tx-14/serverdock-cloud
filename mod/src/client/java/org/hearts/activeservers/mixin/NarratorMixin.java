
package org.hearts.activeservers.mixin;

import net.minecraft.client.util.NarratorManager;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={NarratorManager.class})
public abstract class NarratorMixin {
    @Inject(method={"narrateChatMessage", "narrateSystemMessage", "narrate", "clear"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$skip(CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }
}

