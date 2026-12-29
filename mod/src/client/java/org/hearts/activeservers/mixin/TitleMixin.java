
package org.hearts.activeservers.mixin;

import java.util.List;
import net.minecraft.client.gui.Click;
import net.minecraft.text.Text;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.gui.widget.ClickableWidget;
import net.minecraft.client.gui.Element;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.gui.screen.TitleScreen;
import net.minecraft.client.gui.tooltip.Tooltip;
import org.hearts.activeservers.ActiveServersScreen;
import org.hearts.activeservers.MenuLayout;
import org.hearts.activeservers.Sessions;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(value={TitleScreen.class})
public abstract class TitleMixin
extends Screen {
    @Unique
    private ButtonWidget activeServers$sessionButton;
    @Unique
    private final MenuLayout.Once activeServers$layoutPass = new MenuLayout.Once();

    protected TitleMixin(Text title) {
        super(title);
    }

    @Inject(method={"mouseClicked"}, at={@At(value="HEAD")}, cancellable=true)
    private void activeServers$routeClick(Click click, boolean doubled, CallbackInfoReturnable<Boolean> cir) {
        this.activeServers$layoutPass.apply(this::activeServers$build);
        if (this.activeServers$sessionButton != null && this.activeServers$sessionButton.mouseClicked(click, doubled)) {
            cir.setReturnValue((Object)true);
        }
    }

    @Inject(method={"init"}, at={@At(value="RETURN")})
    private void activeServers$button(CallbackInfo ci) {
        this.activeServers$sessionButton = null;
        this.activeServers$layoutPass.reset();
    }

    @Inject(method={"render"}, at={@At(value="HEAD")})
    private void activeServers$finalLayout(DrawContext context, int mouseX, int mouseY, float delta, CallbackInfo ci) {
        this.activeServers$layoutPass.apply(this::activeServers$build);
    }

    @Unique
    private void activeServers$build() {
        List panel;
        int index;
        List widgets = this.children().stream().filter(ClickableWidget.class::isInstance).map(ClickableWidget.class::cast).toList();
        ClickableWidget multiplayer = widgets.stream().filter(w -> w.getMessage().equals((Object)Text.translatable((String)"menu.multiplayer"))).findFirst().orElse(null);
        if (multiplayer == null) {
            return;
        }
        this.activeServers$sessionButton = (ButtonWidget)this.addDrawableChild((Element)ButtonWidget.builder((Text)Text.literal((String)"ServerDock"), b -> this.client.setScreen((Screen)new ActiveServersScreen(this))).dimensions(multiplayer.getX(), multiplayer.getY() + multiplayer.getHeight() + 4, multiplayer.getWidth(), 20).tooltip(Tooltip.of((Text)Text.literal((String)"Resume or disconnect your background server sessions"))).build());
        if (Sessions.hasParked()) {
            for (ClickableWidget widget : widgets) {
                if (!widget.getMessage().equals((Object)Text.translatable((String)"menu.singleplayer"))) continue;
                widget.active = false;
                widget.setTooltip(Tooltip.of((Text)Text.literal((String)"Disconnect background servers before opening a singleplayer world.")));
            }
        }
        if ((index = (panel = widgets.stream().filter(w -> w != this.activeServers$sessionButton && w.visible && w.getY() >= multiplayer.getY() - 24 && w.getX() + w.getWidth() > multiplayer.getX() - 28 && w.getX() < multiplayer.getX() + multiplayer.getWidth() + 28 && !w.getMessage().equals((Object)Text.translatable((String)"title.credits"))).toList()).indexOf(multiplayer)) < 0) {
            return;
        }
        MenuLayout.Placement layout = MenuLayout.place(this.height, index, panel.stream().map(w -> new MenuLayout.Box(w.getX(), w.getY(), w.getWidth(), w.getHeight())).toList());
        for (int i = 0; i < panel.size(); ++i) {
            ((ClickableWidget)panel.get(i)).setY(layout.rows().get(i).y());
        }
        this.activeServers$sessionButton.setPosition(layout.dock().x(), layout.dock().y());
        this.activeServers$sessionButton.setWidth(layout.dock().width());
    }
}

