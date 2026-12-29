package org.hearts.activeservers;

import java.io.IOException;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.widget.TextFieldWidget;
import net.minecraft.text.Text;

public final class SettingsScreen extends Screen {
    private final Screen parent;
    private String urlDraft = ActiveServers.CONFIG.backendUrl();
    private String tokenDraft = ActiveServers.CONFIG.cloudToken();
    private TextFieldWidget urlField;
    private TextFieldWidget tokenField;
    private ButtonWidget saveButton;
    private String error = "";

    public SettingsScreen(Screen parent) {
        super(Text.literal("ServerDock Cloud Settings"));
        this.parent = parent;
    }

    @Override
    protected void init() {
        int y = this.height / 2 - 50;
        this.urlField = (TextFieldWidget) this.addDrawableChild(new TextFieldWidget(
                this.textRenderer, this.width / 2 - 160, y, 320, 20,
                Text.literal("Backend URL")));
        this.urlField.setMaxLength(512);
        this.urlField.setText(this.urlDraft);
        this.urlField.setChangedListener(v -> { this.urlDraft = v; validate(); });

        this.tokenField = (TextFieldWidget) this.addDrawableChild(new TextFieldWidget(
                this.textRenderer, this.width / 2 - 160, y + 35, 320, 20,
                Text.literal("Cloud API Token")));
        this.tokenField.setMaxLength(256);
        this.tokenField.setText(this.tokenDraft);
        this.tokenField.setChangedListener(v -> { this.tokenDraft = v; validate(); });

        this.saveButton = (ButtonWidget) this.addDrawableChild(ButtonWidget.builder(
                Text.literal("Save"), b -> save())
                .dimensions(this.width / 2 - 100, y + 70, 98, 20).build());
        this.addDrawableChild(ButtonWidget.builder(Text.literal("Cancel"), b -> close())
                .dimensions(this.width / 2 + 2, y + 70, 98, 20).build());

        validate();
        this.setInitialFocus(this.urlField);
    }

    private void validate() {
        if (this.urlDraft.isBlank() || this.tokenDraft.isBlank()) {
            this.saveButton.active = false;
            this.error = "Both URL and token are required.";
        } else {
            this.saveButton.active = true;
            this.error = "";
        }
    }

    private void save() {
        try {
            ActiveServers.CONFIG.saveAll(
                    ActiveServers.CONFIG.limit(),
                    true, this.urlDraft, this.tokenDraft,
                    ActiveServers.CONFIG.cloudClientId());
            CloudSync.reset();
            close();
        } catch (IOException ex) {
            ActiveServers.LOGGER.error("Unable to save ServerDock settings", ex);
            this.error = "Could not save settings. Check the client log.";
        }
    }

    @Override
    public void render(DrawContext context, int mouseX, int mouseY, float delta) {
        super.render(context, mouseX, mouseY, delta);
        int y = this.height / 2 - 50;
        context.drawCenteredTextWithShadow(this.textRenderer, this.title, this.width / 2, y - 30, -1);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Cloud backend URL (e.g. https://serverdock-cloud-backend.onrender.com)"), this.width / 2, y - 10, -1);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Cloud API token (stored locally only)"), this.width / 2, y + 25, -1);
        if (!this.error.isBlank()) {
            context.drawCenteredTextWithShadow(this.textRenderer,
                    Text.literal(this.error), this.width / 2, y + 100, 0xFF5555);
        }
    }

    @Override
    public void close() {
        this.client.setScreen(this.parent);
    }
}