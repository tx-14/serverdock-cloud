package org.hearts.activeservers.mixin;

import net.minecraft.client.gui.screen.TitleScreen;
import net.minecraft.text.Text;
import org.spongepowered.asm.mixin.Mixin;

@Mixin(TitleScreen.class)
public abstract class TitleMixin {
    // No longer adding button to main menu - button is now in pause menu (GameMenuScreen)
}