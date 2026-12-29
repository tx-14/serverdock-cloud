
package org.hearts.activeservers.mixin;

import net.minecraft.client.toast.ToastManager;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={ToastManager.class})
public abstract class ToastMixin {
    @Inject(method={"add"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$skip(CallbackInfo ci) {
        if (Sessions.background()) {
            ci.cancel();
        }
    }
}

