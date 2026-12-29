
package org.hearts.activeservers.mixin;

import net.minecraft.text.Text;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.screen.GameMenuScreen;
import net.minecraft.client.gui.tooltip.Tooltip;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(value={GameMenuScreen.class})
public abstract class PauseMenuMixin {
    @Shadow
    private ButtonWidget exitButton;

    @Inject(method={"initWidgets"}, at={@At(value="RETURN")})
    private void activeServers$hint(CallbackInfo ci) {
        if (this.exitButton != null && !MinecraftClient.getInstance().isInSingleplayer()) {
            this.exitButton.active = true;
            this.exitButton.setTooltip(Tooltip.of((Text)Text.literal((String)"Hold Shift while clicking to keep this server connected.")));
        }
    }
}

