
package org.hearts.activeservers.mixin;

import net.minecraft.client.render.GameRenderer;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={GameRenderer.class})
public abstract class GameRendererMixin {
    @Inject(method={"showFloatingItem"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$hideBackgroundTotem(CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }
}

