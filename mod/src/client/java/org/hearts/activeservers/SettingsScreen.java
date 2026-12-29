package org.hearts.activeservers;

import java.io.IOException;
import net.minecraft.client.gui.DrawContext;
import net.minecraft.client.gui.Element;
import net.minecraft.client.gui.screen.Screen;
import net.minecraft.client.gui.widget.ButtonWidget;
import net.minecraft.client.gui.widget.TextFieldWidget;
import net.minecraft.text.Text;

public final class SettingsScreen extends Screen {
    private final Screen parent;
    private String draft = Integer.toString(ActiveServers.CONFIG.limit());
    private String urlDraft = ActiveServers.CONFIG.backendUrl();
    private String tokenDraft = ActiveServers.CONFIG.cloudToken();
    private boolean cloudDraft = ActiveServers.CONFIG.cloudEnabled();
    private TextFieldWidget limitField;
    private TextFieldWidget urlField;
    private TextFieldWidget tokenField;
    private ButtonWidget cloudToggle;
    private ButtonWidget saveButton;
    private String error = "";

    public SettingsScreen(Screen parent) {
        super(Text.literal("ServerDock Settings"));
        this.parent = parent;
    }

    protected void init() {
        int y = this.height / 2 - 78;
        this.limitField = (TextFieldWidget) this.addDrawableChild(new TextFieldWidget(
                this.textRenderer, this.width / 2 - 100, y, 200, 20,
                Text.literal("Background server limit")));
        this.limitField.setMaxLength(2);
        this.limitField.setTextPredicate(s -> s.matches("[0-9]*"));
        this.limitField.setText(this.draft);

        this.urlField = (TextFieldWidget) this.addDrawableChild(new TextFieldWidget(
                this.textRenderer, this.width / 2 - 160, y + 42, 320, 20,
                Text.literal("Backend URL")));
        this.urlField.setMaxLength(512);
        this.urlField.setText(this.urlDraft);
        this.urlField.setChangedListener(value -> {
            this.urlDraft = value;
            this.validate();
        });

        this.tokenField = (TextFieldWidget) this.addDrawableChild(new TextFieldWidget(
                this.textRenderer, this.width / 2 - 160, y + 70, 320, 20,
                Text.literal("Cloud API token")));
        this.tokenField.setMaxLength(256);
        this.tokenField.setText(this.tokenDraft);
        this.tokenField.setChangedListener(value -> {
            this.tokenDraft = value;
            this.validate();
        });

        this.cloudToggle = (ButtonWidget) this.addDrawableChild(ButtonWidget.builder(
                Text.literal(this.cloudDraft ? "Cloud: On" : "Cloud: Off"), b -> {
                    this.cloudDraft = !this.cloudDraft;
                    this.refreshCloudToggle();
                    this.validate();
                }).dimensions(this.width / 2 - 100, y + 98, 200, 20).build());

        this.saveButton = (ButtonWidget) this.addDrawableChild(ButtonWidget.builder(
                Text.literal("Save"), b -> this.save())
                .dimensions(this.width / 2 - 100, y + 126, 98, 20).build());
        this.addDrawableChild(ButtonWidget.builder(Text.literal("Cancel"), b -> this.close())
                .dimensions(this.width / 2 + 2, y + 126, 98, 20).build());

        this.limitField.setChangedListener(value -> {
            this.draft = value;
            this.validate();
        });
        this.validate();
        this.setInitialFocus(this.limitField);
    }

    private void refreshCloudToggle() {
        if (this.cloudToggle != null) {
            this.cloudToggle.setMessage(Text.literal(this.cloudDraft ? "Cloud: On" : "Cloud: Off"));
        }
    }

    private void validate() {
        try {
            DockConfig.parseLimit(this.draft);
            if (this.cloudDraft && (this.urlDraft.isBlank() || this.tokenDraft.isBlank())) {
                this.saveButton.active = false;
                this.error = "Backend URL and cloud token are required when Cloud is on.";
                return;
            }
            this.saveButton.active = true;
            this.error = "";
        } catch (IllegalArgumentException ex) {
            this.saveButton.active = false;
            this.error = "Enter a whole number from 1 to 64.";
        }
    }

    private void save() {
        try {
            ActiveServers.CONFIG.saveAll(
                    DockConfig.parseLimit(this.draft),
                    this.cloudDraft, this.urlDraft, this.tokenDraft,
                    ActiveServers.CONFIG.cloudClientId());
            CloudSync.reset();
            this.close();
        } catch (IOException ex) {
            ActiveServers.LOGGER.error("Unable to save ServerDock settings", ex);
            this.error = "Could not save settings. Check the client log.";
        }
    }

    public void render(DrawContext context, int mouseX, int mouseY, float delta) {
        super.render(context, mouseX, mouseY, delta);
        int y = this.height / 2 - 78;
        context.drawCenteredTextWithShadow(this.textRenderer, this.title, this.width / 2, y - 48, -1);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Background server limit (1-64)"), this.width / 2, y - 18, -1);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("More servers use more memory and CPU."), this.width / 2, y + 24, -5592406);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Cloud backend URL (optional)"), this.width / 2, y + 34, -1);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Cloud API token (stored locally only)"), this.width / 2, y + 62, -1);
        context.drawCenteredTextWithShadow(this.textRenderer,
                Text.literal("Cloud sync mirrors session metadata only; a remote worker keeps the actual connection."),
                this.width / 2, y + 90, -5592406);
        if (!this.error.isEmpty()) {
            context.drawCenteredTextWithShadow(this.textRenderer,
                    Text.literal(this.error), this.width / 2, y + 152, -30584);
        }
    }

    public void close() {
        this.client.setScreen(this.parent);
    }
}
