import pathlib

base = pathlib.Path(r"D:\project\afk\serverdock-cloud\mod\src\client\java\org\hearts\activeservers")

# 1. ClientMixin
t = (base / "mixin/ClientMixin.java").read_text()
t = t.replace("cir.setReturnValue((Object)false);", "cir.setReturnValue(false);")
t = t.replace("(MinecraftClient)this", "(MinecraftClient)(Object)this)")
t = t.replace("((MinecraftClient)(Object)this)", "((MinecraftClient)(Object)this)")
(base / "mixin/ClientMixin.java").write_text(t)

# 2. SoundMixin
t = (base / "mixin/SoundMixin.java").read_text()
t = t.replace("ci.setReturnValue((Object)SoundSystem.PlayResult.field_60956);", "ci.setReturnValue(SoundSystem.PlayResult.field_60956);")
(base / "mixin/SoundMixin.java").write_text(t)

# 3. PackLoaderMixin
t = (base / "mixin/PackLoaderMixin.java").read_text()
t = t.replace("(ServerResourcePackLoader)this", "(ServerResourcePackLoader)(Object)this")
(base / "mixin/PackLoaderMixin.java").write_text(t)

# 4. PlayNetworkMixin
t = (base / "mixin/PlayNetworkMixin.java").read_text()
t = t.replace("(ClientPlayNetworkHandler)this", "(ClientPlayNetworkHandler)(Object)this")
(base / "mixin/PlayNetworkMixin.java").write_text(t)

# 5. TitleMixin
t = (base / "mixin/TitleMixin.java").read_text()
t = t.replace("cir.setReturnValue((Object)true);", "cir.setReturnValue(true);")
t = t.replace("(ButtonWidget)this.addDrawableChild((Element)ButtonWidget.builder", "(ButtonWidget)this.addDrawableChild(ButtonWidget.builder")
(base / "mixin/TitleMixin.java").write_text(t)

print("mixin fixes done")