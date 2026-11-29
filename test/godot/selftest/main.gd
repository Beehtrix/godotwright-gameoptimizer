extends Node3D
# Exercises every script of the addon when started with `-- --selftest`; `-- --selftest-origin` runs only the
# floating-origin checks (CI runs those once more with Jolt Physics); `-- --selftest-shader-global` only shifts with a
# shader global (CI runs it with a display when it can, where the renderer reports editor-only calls).

# The census tool is a SceneTree script; its helpers are static, so they can be checked here.
const Census := preload("res://tools/go_census.gd")
# A global shader uniform the self-test adds the way the engine does for Project Settings > Shader Globals.
const SHADER_GLOBAL := &"go_selftest_offset"

var _loaded := 0
var _unloaded := 0


func _ready() -> void:
	var world: GOStreamer = $World
	world.chunk_loaded.connect(func(_id: String) -> void: _loaded += 1)
	world.chunk_unloaded.connect(func(_id: String) -> void: _unloaded += 1)
	var args := OS.get_cmdline_user_args()
	if "--selftest" in args:
		_selftest.call_deferred()
	elif "--selftest-origin" in args:
		_selftest_origin.call_deferred()
	elif "--selftest-shader-global" in args:
		_selftest_shader_global.call_deferred()


func _check(ok: bool, what: String) -> void:
	print(("PASS " if ok else "FAIL ") + what)


## Waits until the streamer has nothing left to do (and the nodes it freed are gone).
func _settle(world: GOStreamer, limit: int = 1200) -> void:
	await get_tree().process_frame
	await get_tree().process_frame
	var frames := 0
	while not world.is_settled() and frames < limit:
		await get_tree().process_frame
		frames += 1
	await get_tree().process_frame


## Chunk roots under the streamer (its children that are not stand-ins).
func _roots(world: GOStreamer) -> int:
	var count := 0
	for child: Node in world.get_children():
		if not str(child.name).ends_with("_lod"):
			count += 1
	return count


func _in_flight(world: GOStreamer) -> bool:
	for chunk: Dictionary in world._chunks:
		if int(chunk["task"]) >= 0 or chunk["state"] == GOStreamer.ATTACHING:
			return true
	return false


## The governor sees frames far slower than its target (what a real slow frame rate does over seconds).
func _slow(governor: Node) -> void:
	governor.set(&"_ema_ms", 1000.0)
	var window := PackedFloat32Array()
	for index: int in 30:
		window.append(1000.0)
	governor.set(&"_window", window)


## A small mesh `depth` nodes below a top node (with the meta go_keep when `keep`).
func _chain(depth: int, keep: bool) -> MeshInstance3D:
	var top := Node3D.new()
	top.name = "Kept" if keep else "Plain"
	if keep:
		top.set_meta(&"go_keep", true)
	add_child(top)
	var at: Node = top
	for index: int in depth:
		var next := Node3D.new()
		at.add_child(next)
		at = next
	var mesh := MeshInstance3D.new()
	var box := BoxMesh.new()
	box.size = Vector3(0.1, 0.1, 0.1)
	mesh.mesh = box
	at.add_child(mesh)
	return mesh


func _selftest() -> void:
	var world: GOStreamer = $World

	# The renderer the 4.3 way (no RenderingServer.get_current_rendering_method()) agrees with the engine.
	var method := GOQuality._rendering_method()
	_check(method != "" and GOQuality._detect_rendering_method(false) == method and GOProbe._detect_rendering_method(false) == method \
			and Census._detect_rendering_method(false) == method, "renderer worked out without get_current_rendering_method: %s" % method)
	# Godot 4.3 keeps --rendering-method out of OS.get_cmdline_args(): bench passes the method it forced as
	# --go-renderer, and the 4.3 way takes it (as it is, unless a display without a RenderingDevice says OpenGL).
	# An unknown value, or none, leaves the project setting to decide.
	var forced := PackedStringArray(["--selftest", "--go-renderer=mobile"])
	var unknown := PackedStringArray(["--selftest", "--go-renderer=vulkan"])
	var mobile := "mobile" if DisplayServer.get_name() == "headless" or RenderingServer.get_rendering_device() != null else "gl_compatibility"
	var from_args := [GOQuality._detect_rendering_method(false, forced), GOProbe._detect_rendering_method(false, forced),
			Census._detect_rendering_method(false, forced)]
	var ignored := [GOQuality._detect_rendering_method(false, unknown), GOProbe._detect_rendering_method(false, unknown),
			Census._detect_rendering_method(false, unknown)]
	_check(from_args == [mobile, mobile, mobile] and ignored == [method, method, method],
			"renderer from --go-renderer the 4.3 way: %s, an unknown value ignored: %s" % [from_args, ignored])

	# GOGovernor without a tier writes the scale itself; stop() puts the one from before start() back.
	var scale_before := get_viewport().scaling_3d_scale
	var delay_before := GOGovernor.ladder_delay
	GOGovernor.ladder_delay = 1000.0
	GOGovernor.start(60.0)
	_slow(GOGovernor)
	for index: int in 12:
		GOGovernor._decide(1.0)
	var lowered := get_viewport().scaling_3d_scale
	GOGovernor.stop()
	GOGovernor.ladder_delay = delay_before
	_check(lowered < scale_before - 0.1 and is_equal_approx(get_viewport().scaling_3d_scale, scale_before),
			"governor without a tier: stop() restores the scale (%.2f -> %.2f -> %.2f)" % [scale_before, lowered, get_viewport().scaling_3d_scale])

	print("tiers: ", GOQuality.tiers(), " auto: ", GOQuality.auto_detect())
	for tier: String in GOQuality.tiers():
		GOQuality.apply_tier(tier)
		await get_tree().process_frame
	_check(GOQuality.get_tier() == "cinematic", "apply_tier walks every tier")
	GOQuality.apply_tier("low")
	var env: Environment = $Env.environment
	_check(not env.ssao_enabled and env.glow_enabled and not env.volumetric_fog_enabled, "low: ssao off, glow kept, fog off")
	_check(not env.ssr_enabled, "tier never enables an effect the scene did not author")
	GOQuality.apply_tier("high")
	_check(env.ssao_enabled and env.volumetric_fog_enabled, "high: authored effects back")
	GOQuality.set_value("scaling_3d_scale", 0.5)
	_check(is_equal_approx(get_viewport().scaling_3d_scale, 0.5), "set_value applies")
	GOQuality.set_override("ssao", false)
	_check(not env.ssao_enabled, "override applies")
	GOQuality.clear_override("ssao")
	_check(env.ssao_enabled, "clear_override restores")
	_check(GOQuality.save() == OK and GOQuality.load_saved() and is_equal_approx(float(GOQuality.get_value("scaling_3d_scale")), 0.5), "save/load_saved")
	GOQuality.set_value("ssr", "on")
	_check(env.ssr_enabled, "\"on\" forces an effect")
	GOQuality.apply_tier("high")

	# The probe holds vsync and the fps cap off through any tier (every tier has "vsync": "on").
	GOProbe._hold_uncapped()
	GOQuality.apply_tier("low")
	_check(str(GOQuality.get_value("vsync")) == "off" and int(GOQuality.get_value("max_fps")) == 0 and Engine.max_fps == 0,
			"the probe keeps vsync and the fps cap off through apply_tier")
	GOQuality.clear_override("vsync")
	GOQuality.clear_override("max_fps")

	# The degrade ladder never makes a setting dearer than the tier has it.
	GOGovernor.ladder_delay = 0.0
	for tier: String in ["low", "high"]:
		GOQuality.apply_tier(tier)
		var tier_shadow := int(GOQuality.get_value("directional_soft_shadow_quality"))
		var tier_threshold := float(GOQuality.get_value("mesh_lod_threshold"))
		var tier_bias := float(GOQuality.get_value("lod_bias"))
		GOGovernor.start(60.0)
		_slow(GOGovernor)
		var lowest_shadow := tier_shadow
		var dearer := false
		for index: int in 40:
			GOGovernor._decide(1.0)
			var shadow := int(GOQuality.get_value("directional_soft_shadow_quality"))
			lowest_shadow = mini(lowest_shadow, shadow)
			if shadow > tier_shadow or float(GOQuality.get_value("mesh_lod_threshold")) < tier_threshold - 0.001 \
					or float(GOQuality.get_value("lod_bias")) > tier_bias + 0.001:
				dearer = true
		var level := int(GOGovernor.get_state()["level"])
		_check(not dearer and level == GOGovernor.ladder.size(), "%s: the ladder runs to its end and never raises a cost" % tier)
		if tier == "high":
			_check(lowest_shadow == 1 and is_equal_approx(float(GOQuality.get_value("mesh_lod_threshold")), 3.0), "high: the ladder still steps shadows and LOD down")
		GOGovernor.stop()
		_check(int(GOQuality.get_value("directional_soft_shadow_quality")) == tier_shadow
				and is_equal_approx(float(GOQuality.get_value("mesh_lod_threshold")), tier_threshold), "%s: stop() puts the tier back" % tier)
	GOGovernor.ladder_delay = delay_before
	GOQuality.apply_tier("high")

	# Census helpers: texture formats (also the way Godot 4.3 to 4.6 have to read them), mirrored nodes, materials.
	var vram: Texture2D = load("res://tex/vram.png")
	var plain: Texture2D = load("res://tex/plain.png")
	var vram_format := Census.texture_format(vram)
	var vram_file := Census.texture_format(vram, false)
	var plain_file := Census.texture_format(plain, false)
	_check(vram is CompressedTexture2D and Census.is_compressed_format(vram_file) and vram_file == vram_format,
			"census: a VRAM-compressed import reads as compressed from its .ctex (%d, engine %d)" % [vram_file, vram_format])
	_check(plain_file >= 0 and not Census.is_compressed_format(plain_file) and plain_file == Census.texture_format(plain),
			"census: a lossless import reads as uncompressed (%d)" % plain_file)
	var made := ImageTexture.create_from_image(Image.create_empty(8, 8, false, Image.FORMAT_RGBA8))
	var made_format := Census.texture_format(made, false)
	_check(Census.texture_format(made) == Image.FORMAT_RGBA8 and (made_format == -1 or made_format == Image.FORMAT_RGBA8),
			"census: an ImageTexture's format, or unknown (%d) without get_format" % made_format)
	# Godot 4.7's Texture2D.get_format() says Image.FORMAT_MAX for every class that does not answer it: no format.
	var atlas := AtlasTexture.new()
	atlas.atlas = vram
	atlas.region = Rect2(0, 0, 4, 4)
	var atlas_format := Census.texture_format(atlas)
	_check(atlas_format == vram_format and Census.texture_format(atlas, false) == vram_file and Census.is_compressed_format(atlas_format),
			"census: an AtlasTexture is in the format of its compressed atlas (%d)" % atlas_format)
	var generated := [Census.texture_format(NoiseTexture2D.new()), Census.texture_format(GradientTexture2D.new())]
	var told := true
	for format: int in generated:
		told = told and (format == -1 or (format >= 0 and format < Image.FORMAT_MAX))
	_check(told, "census: a generated texture has a real format or none, never Image.FORMAT_MAX (%s)" % [generated])
	if ClassDB.class_has_integer_constant(&"Image", &"FORMAT_R16"):
		_check(not Census.is_compressed_format(ClassDB.class_get_integer_constant(&"Image", &"FORMAT_R16")), "census: 16-bit formats are not compressed")
	var mirrored := MeshInstance3D.new()
	mirrored.mesh = BoxMesh.new()
	mirrored.scale = Vector3(-1.0, 1.0, 1.0)
	add_child(mirrored)
	_check(Census.world_radius(mirrored) > 0.8, "census: a mirrored mesh has a radius (%.2f)" % Census.world_radius(mirrored))
	mirrored.queue_free()
	var arrays := BoxMesh.new().get_mesh_arrays()
	var two := ArrayMesh.new()
	two.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	two.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	var body := StandardMaterial3D.new()
	var glass := StandardMaterial3D.new()
	var outline := StandardMaterial3D.new()
	var overlay := StandardMaterial3D.new()
	glass.next_pass = outline
	two.surface_set_material(0, body)
	two.surface_set_material(1, glass)
	var car := MeshInstance3D.new()
	car.mesh = two
	car.material_overlay = overlay
	var used := Census.materials_of(car)
	_check(used.size() == 4 and used.has(body) and used.has(glass) and used.has(outline) and used.has(overlay),
			"census: every surface's material, the next pass and the overlay are counted (%d)" % used.size())
	car.free()
	var crowd_mesh := MultiMeshInstance3D.new()
	crowd_mesh.multimesh = MultiMesh.new()
	crowd_mesh.multimesh.mesh = two
	var drawn_with := Census.materials_of(crowd_mesh)
	_check(drawn_with.size() == 3 and drawn_with.has(glass) and drawn_with.has(outline), "census: a MultiMesh's materials are counted too (%d)" % drawn_with.size())
	crowd_mesh.free()

	while not world.is_settled():
		await get_tree().process_frame
	var first := world.get_loaded_ids().size()
	_check(first > 0 and first < 16, "streamer loads only what is near (%d of 16)" % first)
	print("stats: ", world.get_stats())
	var node := world.get_chunk_node(world.get_loaded_ids()[0])
	_check(node != null and node.get_parent() == world and node.get_child_count() == 40, "chunk root is a child with all 40 children")
	var origin := world.get_chunk_node("c_0_0")
	var unique: Node = origin.get_node_or_null(^"%M0") if origin != null else null
	var owned := origin != null
	if origin != null:
		for child: Node in origin.get_children():
			owned = owned and child.owner == origin
	_check(unique != null and owned, "chunk children keep their owner and %UniqueName works")
	GOQuality.set_value("lod_bias", 0.5)
	var mesh: MeshInstance3D = node.get_child(0)
	_check(is_equal_approx(mesh.visibility_range_end, 40.0), "lod_bias 0.5 halves visibility range")
	GOQuality.set_value("lod_bias", 1.0)
	_check(is_equal_approx(mesh.visibility_range_end, 80.0), "lod_bias 1.0 restores it")
	GOQuality.set_value("lod_bias", 2.0)

	# A scene that comes in later (change_scene, a level added by code) gets the lod_bias in effect.
	var level_root := Node3D.new()
	var far_prop := MeshInstance3D.new()
	far_prop.mesh = BoxMesh.new()
	far_prop.visibility_range_end = 100.0
	level_root.add_child(far_prop)
	get_tree().root.add_child(level_root)
	get_tree().current_scene = level_root
	await get_tree().process_frame
	await get_tree().process_frame
	_check(is_equal_approx(far_prop.visibility_range_end, 200.0), "a scene that comes in later gets lod_bias (%.0f)" % far_prop.visibility_range_end)
	get_tree().current_scene = self
	level_root.queue_free()

	$Cam.position = Vector3(112, 6, 112)
	await get_tree().process_frame
	await get_tree().process_frame
	while not world.is_settled():
		await get_tree().process_frame
	_check(_unloaded > 0 and world.get_chunk_node("c_0_0") == null and world.get_chunk_node("c_3_3") != null, "moving unloads the old chunks and loads new ones")
	var far: MeshInstance3D = world.get_chunk_node("c_3_3").get_child(0)
	_check(is_equal_approx(far.visibility_range_end, 160.0), "new chunks get the current lod_bias")
	_check(world.get_node_or_null("c_0_0_lod") != null and world.get_node_or_null("c_3_3_lod") == null, "far chunks show their stand-in, loaded ones do not")
	world.threaded_instantiate = true
	$Cam.position = Vector3(16, 6, 16)
	await get_tree().process_frame
	await get_tree().process_frame
	while not world.is_settled():
		await get_tree().process_frame
	_check(world.get_chunk_node("c_0_0") != null and world.get_chunk_node("c_0_0").get_child_count() == 40, "threaded_instantiate loads chunks")

	# Taken out of the tree while chunks are being built on worker threads, and put back: it carries on.
	var caught := false
	for attempt: int in 6:
		$Cam.position = Vector3(112, 6, 112) if attempt % 2 == 0 else Vector3(16, 6, 16)
		for index: int in 90:
			await get_tree().process_frame
			if _in_flight(world):
				caught = true
				break
		if caught:
			break
		await _settle(world)
	remove_child(world)
	for index: int in 4:
		await get_tree().process_frame
	add_child(world)
	await _settle(world)
	var disabled := 0
	var wanted := 0
	for chunk: Dictionary in world._chunks:
		if chunk["scene"] == "":
			disabled += 1
		if chunk["wanted"]:
			wanted += 1
	_check(caught and disabled == 0 and world.is_settled() and world.get_loaded_ids().size() == wanted and _roots(world) == wanted,
			"a streamer moved out of the tree and back carries on (%d wanted, %d loaded, %d disabled)" % [wanted, world.get_loaded_ids().size(), disabled])
	world.threaded_instantiate = false

	world.load_all_blocking()
	_check(world.get_loaded_ids().size() == 16, "load_all_blocking loads all 16")
	print("stats: ", world.get_stats())

	# load_manifest while streaming: what is loaded stays, nothing is loaded twice, and it settles.
	$Cam.position = Vector3(112, 6, 112)
	await _settle(world)
	$Cam.position = Vector3(16, 6, 16)
	await get_tree().process_frame
	world.load_manifest("res://world/manifest.json")
	await _settle(world)
	_check(world.is_settled() and world.get_chunk_node("c_0_0") != null and _roots(world) == world.get_loaded_ids().size(),
			"load_manifest while streaming keeps one root per chunk (%d roots, %d loaded)" % [_roots(world), world.get_loaded_ids().size()])
	world.load_manifest("res://world/manifest_far.json")
	await _settle(world)
	var scripted := world.get_chunk_node("far_3_3")
	_check(scripted != null and int(scripted.get(&"children_at_ready")) == scripted.get_child_count() and scripted.get(&"door") != null,
			"a chunk root with a script has its children at _ready")
	world.load_manifest("res://world/manifest.json")
	await _settle(world)
	_check(world.get_node_or_null(^"far_3_3") == null and world.is_settled() and _roots(world) == world.get_loaded_ids().size(),
			"a chunk the new manifest no longer lists is unloaded")

	var holder := Node3D.new()
	add_child(holder)
	var called := [0]
	for index: int in 50:
		GOSpawnQueue.add(holder, MeshInstance3D.new(), func(_n: Node) -> void: called[0] += 1)
	GOSpawnQueue.add(holder, load("res://world/chunks/c_1_1_lod.tscn"))
	GOSpawnQueue.instantiate_async("res://world/chunks/c_2_2_lod.tscn", holder, func(_n: Node) -> void: called[0] += 1)
	while GOSpawnQueue.pending() > 0:
		await get_tree().process_frame
	_check(holder.get_child_count() == 52 and called[0] == 51, "spawn queue adds everything and calls back")
	var doomed := Node3D.new()
	GOSpawnQueue.add(holder, doomed)
	doomed.free()
	await get_tree().process_frame
	await get_tree().process_frame
	_check(GOSpawnQueue.pending() == 0 and holder.get_child_count() == 52, "spawn queue skips a node that was freed while it waited")

	var prewarm := GOPrewarm.new()
	add_child(prewarm)
	var seen := [0, 0]
	prewarm.progress.connect(func(done: int, total: int) -> void:
		seen[0] = done
		seen[1] = total)
	prewarm.prewarm_materials([StandardMaterial3D.new()])
	await prewarm.run(["res://world/chunks/c_0_0.tscn", world])
	_check(seen[1] > 2 and seen[0] == seen[1] and prewarm.pending() == 0, "prewarm drew %d pairings" % seen[1])
	prewarm.force_sub_viewport = true
	await prewarm.run("res://world/chunks/c_0_1.tscn")
	_check(get_viewport().get_camera_3d() == $Cam, "prewarm leaves the camera alone")
	prewarm.queue_free()

	# run() during a run adds to it, and returns when what it added was drawn too.
	var batch := GOPrewarm.new()
	batch._draw_headless = true
	batch.batch_size = 2
	batch.frames_per_batch = 1
	add_child(batch)
	var last := [0, 0]
	batch.progress.connect(func(done: int, total: int) -> void:
		last[0] = done
		last[1] = total)
	var materials: Array = []
	for index: int in 5:
		materials.append(StandardMaterial3D.new())
	batch.prewarm_materials(materials.slice(0, 3))
	batch.run()
	batch.prewarm_materials(materials.slice(3, 5))
	await batch.run()
	_check(last[0] == 5 and last[1] == 5 and batch.pending() == 0, "a run() during a run draws what it adds (%d of %d)" % [last[0], last[1]])
	batch.queue_free()

	GOGovernor.interval = 0.1
	GOGovernor.ladder_delay = 0.3
	GOGovernor.start(100000.0)
	for index: int in 120:
		await get_tree().process_frame
	var state := GOGovernor.get_state()
	print("governor (impossible target): ", state)
	_check(float(state["scale"]) <= 0.5 + 0.001 and int(state["level"]) > 0, "governor lowers the scale, then steps down the ladder")
	GOGovernor.stop()
	GOGovernor.start(0.5)
	for index: int in 150:
		await get_tree().process_frame
	state = GOGovernor.get_state()
	print("governor (easy target): ", state)
	_check(float(state["scale"]) > 0.5, "governor raises the scale when there is headroom")
	GOGovernor.stop()
	_check(env.ssao_enabled, "stop() restores the ladder")

	# GOWorldPolicy: nothing queued while off; go_keep protects everything below it; the prewarm stage is left alone.
	var policy: Node = load("res://addons/gameoptimizer/go_world_policy.gd").new()
	policy.set(&"enabled", false)
	add_child(policy)
	var crowd := Node3D.new()
	add_child(crowd)
	for index: int in 1000:
		var temp := MeshInstance3D.new()
		crowd.add_child(temp)
		temp.free()
	_check(int(policy.call(&"pending")) == 0, "a policy that is off queues nothing (%d)" % int(policy.call(&"pending")))
	crowd.queue_free()
	var kept := _chain(7, true)
	var unkept := _chain(7, false)
	var stager := GOPrewarm.new()
	add_child(stager)
	var stage := stager._stage()
	$Cam.add_child(stage)
	var staged := stager._make_instance({"mesh": BoxMesh.new(), "surface": 0, "material": null, "multimesh": false, "shadows": true}, 0.01)
	stage.add_child(staged)
	policy.set(&"enabled", true)
	for index: int in 600:
		await get_tree().process_frame
		if int(policy.call(&"pending")) == 0 and index > 2:
			break
	_check(unkept.visibility_range_end > 0.0 and unkept.cast_shadow == GeometryInstance3D.SHADOW_CASTING_SETTING_OFF,
			"switched on, the policy handles what is in the tree")
	_check(kept.visibility_range_end == 0.0 and kept.cast_shadow == GeometryInstance3D.SHADOW_CASTING_SETTING_ON,
			"go_keep protects everything below it, however deep")
	_check(staged.cast_shadow == GeometryInstance3D.SHADOW_CASTING_SETTING_ON, "the policy leaves the prewarm stage's shadow casters alone")
	policy.queue_free()
	stage.queue_free()
	stager.queue_free()
	await get_tree().process_frame

	await _generator_checks()
	await _origin_checks()
	print("SELFTEST DONE")
	get_tree().quit()


func _selftest_origin() -> void:
	print("physics: ", ProjectSettings.get_setting("physics/3d/physics_engine"))
	await _origin_checks()
	print("ORIGIN DONE")
	get_tree().quit()


## A global shader uniform as the engine makes one from Project Settings > Shader Globals at start.
func _add_shader_global() -> void:
	ProjectSettings.set_setting("shader_globals/" + str(SHADER_GLOBAL), {"type": "vec3", "value": Vector3.ZERO})
	RenderingServer.global_shader_parameter_add(SHADER_GLOBAL, RenderingServer.GLOBAL_VAR_TYPE_VEC3, Vector3.ZERO)


## Shifts with shader_global set. With a display the renderer prints an error for an editor-only call
## (RenderingServer.global_shader_parameter_get_list() and _get()); headless the dummy renderer says nothing.
func _selftest_shader_global() -> void:
	_add_shader_global()
	var origin := GOOrigin.new()
	origin.enabled = false
	origin.shader_global = SHADER_GLOBAL
	add_child(origin)
	await get_tree().physics_frame
	origin.shift(Vector3(64, 0, 0))
	origin.shift(Vector3(0, 0, -64))
	await get_tree().process_frame
	await get_tree().process_frame
	_check(origin._has_shader_global() and int(origin.get_stats()["shifts"]) == 2 and origin.get_origin_offset().is_equal_approx(Vector3(64, 0, -64)),
			"shader_global: two shifts with a global shader uniform (%s)" % origin.get_origin_offset())
	print("display: ", DisplayServer.get_name(), ", adapter: ", RenderingServer.get_video_adapter_name())
	origin.queue_free()
	await get_tree().process_frame
	print("SHADER GLOBAL DONE")
	get_tree().quit()


## The cells of a one-row source whose box is within `radius` of `center` on the ground plane.
func _cells_within(center: Vector3, size: float, radius: float) -> Array[Vector3i]:
	var out: Array[Vector3i] = []
	for x: int in range(floori((center.x - radius) / size), floori((center.x + radius) / size) + 1):
		for z: int in range(floori((center.z - radius) / size), floori((center.z + radius) / size) + 1):
			var nearest := Vector2(clampf(center.x, x * size, x * size + size), clampf(center.z, z * size, z * size + size))
			if nearest.distance_to(Vector2(center.x, center.z)) <= radius:
				out.append(Vector3i(x, 0, z))
	return out


func _same_cells(a: Array[Vector3i], b: Array[Vector3i]) -> bool:
	if a.size() != b.size():
		return false
	for cell: Vector3i in a:
		if not b.has(cell):
			return false
	return true


## Distance on the ground plane from a point to the box of a cell.
func _cell_distance(center: Vector3, cell: Vector3i, size: float) -> float:
	var nearest := Vector2(clampf(center.x, cell.x * size, cell.x * size + size), clampf(center.z, cell.z * size, cell.z * size + size))
	return nearest.distance_to(Vector2(center.x, center.z))


## A world built from code: GOStreamer generator sources build cells on worker threads, attach them in slices,
## give them back to release (or a pool) when they go, and leave empty cells empty.
func _generator_checks() -> void:
	var gen := GOStreamer.new()
	gen.name = "Generated"
	add_child(gen)
	var lock := Mutex.new()
	var counts := {"built": 0, "worker": 0, "released": 0, "with_node": 0}
	var main_thread := OS.get_main_thread_id()
	var build := func(cell: Vector3i) -> Node:
		var root := Node3D.new()
		for index: int in 30:
			var part := MeshInstance3D.new()
			part.position = Vector3(0.5 + index * 0.5, 0.0, 8.0)
			root.add_child(part)
		lock.lock()
		counts["built"] += 1
		if OS.get_thread_caller_id() != main_thread:
			counts["worker"] += 1
		lock.unlock()
		return root
	var release := func(_cell: Vector3i, given: Node) -> bool:
		counts["released"] += 1
		if given != null:
			counts["with_node"] += 1
		return false
	var options := {"load_radius": 41.0, "unload_radius": 57.0}
	_check(gen.register_source(&"terrain", 16.0, build, release, options), "a generator source registers")
	gen.set_focus_position(Vector3(8, 0, 8))
	await _settle(gen)
	var near := _cells_within(Vector3(8, 0, 8), 16.0, 41.0)
	var loaded := gen.get_loaded_cells(&"terrain")
	_check(near.size() > 8 and _same_cells(loaded, near), "a source loads the cells within its radius (%d of %d)" % [loaded.size(), near.size()])
	var sample := gen.get_cell_node(&"terrain", Vector3i(1, 0, -1)) as Node3D
	_check(sample != null and sample.get_parent() == gen and sample.get_child_count() == 30 and sample.global_position.is_equal_approx(Vector3(16, 0, -16)),
			"a generated cell sits at its corner with all its children")
	lock.lock()
	var built := int(counts["built"])
	var worker := int(counts["worker"])
	lock.unlock()
	_check(built == near.size() and worker == built, "builds ran on worker threads, once per cell (%d of %d)" % [worker, built])
	gen.set_focus_position(Vector3(208, 0, 8))
	await _settle(gen)
	var far := _cells_within(Vector3(208, 0, 8), 16.0, 41.0)
	loaded = gen.get_loaded_cells(&"terrain")
	_check(_same_cells(loaded, far) and int(counts["released"]) == near.size() and int(counts["with_node"]) == near.size() and gen.get_child_count() == far.size(),
			"moving on releases the old cells with their nodes and loads the new ones (%d released, %d children)" % [int(counts["released"]), gen.get_child_count()])

	# A pool: release keeps the nodes, which leave the tree and are not freed.
	var pool: Array[Node] = []
	var keep := func(_cell: Vector3i, given: Node) -> bool:
		if given != null:
			pool.append(given)
		return true
	gen.register_source(&"terrain", 16.0, build, keep, options)
	_check(int(counts["released"]) == near.size() + far.size(), "registering a name again releases the cells of the old source")
	await _settle(gen)
	var pooled := gen.get_loaded_cells(&"terrain").size()
	gen.unregister_source(&"terrain")
	await _settle(gen)
	var kept := pool.size() == pooled and pooled > 0
	for node: Node in pool:
		kept = kept and is_instance_valid(node) and not node.is_inside_tree() and node.get_child_count() == 30
	_check(kept and gen.get_child_count() == 0 and gen.get_loaded_cells(&"terrain").is_empty(), "unregister_source gives a pool its nodes whole, out of the tree (%d)" % pool.size())
	for node: Node in pool:
		node.free()

	# Built on the main thread, with empty cells: they count as loaded and have no node.
	var sparse := func(cell: Vector3i) -> Node:
		if posmod(cell.x + cell.z, 2) == 1:
			return null
		return build.call(cell)
	var empty_releases := [0]
	var count_empty := func(_cell: Vector3i, given: Node) -> bool:
		if given == null:
			empty_releases[0] += 1
		return false
	var before_worker := int(counts["worker"])
	var before_built := int(counts["built"])
	gen.register_source(&"sparse", 16.0, sparse, count_empty, {"load_radius": 41.0, "unload_radius": 57.0, "threaded": false})
	await _settle(gen)
	loaded = gen.get_loaded_cells(&"sparse")
	var full := 0
	for cell: Vector3i in far:
		if posmod(cell.x + cell.z, 2) == 0:
			full += 1
	_check(_same_cells(loaded, far) and gen.get_child_count() == full and int(counts["worker"]) == before_worker and int(counts["built"]) == before_built + full,
			"a source with threaded off builds on the main thread; empty cells load without a node (%d of %d with nodes)" % [gen.get_child_count(), loaded.size()])
	gen.unregister_source(&"sparse")
	await _settle(gen)
	_check(empty_releases[0] == far.size() - full and gen.get_child_count() == 0, "empty cells are released too (%d)" % empty_releases[0])
	gen.queue_free()
	await get_tree().process_frame


## A body for the origin checks: a box or a sphere, as a child of `parent`.
func _body(body: PhysicsBody3D, shape: Shape3D, parent: Node, at: Vector3) -> PhysicsBody3D:
	var collision := CollisionShape3D.new()
	collision.shape = shape
	body.add_child(collision)
	parent.add_child(body)
	body.global_position = at
	return body


## GOOrigin: past the threshold the world shifts back in one physics frame. Bodies keep their velocity, a crate on a
## kinematic platform stays on it, the streamers keep what they loaded, and nothing drifts over many shifts.
func _origin_checks() -> void:
	var world: GOStreamer = $World
	var cam: Camera3D = $Cam
	var origin := GOOrigin.new()
	origin.enabled = false
	origin.threshold = 60.0
	origin.cell_size = 32.0
	add_child(origin)
	var shifts: Array[Vector3] = []
	origin.origin_shifted.connect(func(by: Vector3) -> void: shifts.append(by))
	var gen := GOStreamer.new()
	gen.name = "OriginCells"
	add_child(gen)
	var ground := func(_cell: Vector3i) -> Node:
		var root := Node3D.new()
		root.add_child(Node3D.new())
		return root
	gen.register_source(&"ground", 16.0, ground, Callable(), {"load_radius": 40.0, "unload_radius": 56.0})

	# shader_global is set on a shift when the project has that global shader uniform, and only then; never through
	# RenderingServer.global_shader_parameter_get_list(), which outside the editor only prints an error.
	_add_shader_global()
	origin.shader_global = &"go_selftest_missing"
	var missing_global: bool = origin._has_shader_global()
	origin.shader_global = SHADER_GLOBAL
	_check(origin._has_shader_global() and not missing_global, "origin: shader_global is set when the project has that global shader uniform, and only then")

	# A streamer in go_origin_skip, and one below a skipped Node3D, are not told: they and their cells stay put.
	var skipped_cells := GOStreamer.new()
	skipped_cells.name = "SkippedCells"
	skipped_cells.add_to_group(&"go_origin_skip")
	add_child(skipped_cells)
	var fixed := Node3D.new()
	fixed.name = "Fixed"
	fixed.add_to_group(&"go_origin_skip")
	add_child(fixed)
	var fixed_cells := GOStreamer.new()
	fixed_cells.name = "FixedCells"
	fixed.add_child(fixed_cells)
	var skipped: Array[GOStreamer] = [skipped_cells, fixed_cells]
	for streamer: GOStreamer in skipped:
		streamer.register_source(&"ground", 16.0, ground, Callable(), {"load_radius": 20.0, "unload_radius": 30.0})
		streamer.set_focus_position(Vector3(8, 0, 8))

	var slab := BoxShape3D.new()
	slab.size = Vector3(6, 0.5, 6)
	var platform := _body(AnimatableBody3D.new(), slab, self, Vector3(112, 30, 112))
	var small := BoxShape3D.new()
	small.size = Vector3(0.5, 0.5, 0.5)
	var crate := _body(RigidBody3D.new(), small, self, Vector3(112, 30.51, 112)) as RigidBody3D
	var ball := _body(RigidBody3D.new(), SphereShape3D.new(), self, Vector3(112, 60, 112)) as RigidBody3D
	ball.gravity_scale = 0.0
	ball.linear_damp_mode = RigidBody3D.DAMP_MODE_REPLACE
	ball.angular_damp_mode = RigidBody3D.DAMP_MODE_REPLACE
	ball.linear_damp = 0.0
	ball.angular_damp = 0.0
	ball.can_sleep = false
	ball.linear_velocity = Vector3(5, 0, 0)
	ball.angular_velocity = Vector3(0, 1, 0)
	# A projectile with top_level under the camera: it does not follow its parent, so GOOrigin moves it itself.
	var bullet := RigidBody3D.new()
	bullet.top_level = true
	bullet.gravity_scale = 0.0
	bullet.linear_damp_mode = RigidBody3D.DAMP_MODE_REPLACE
	bullet.linear_damp = 0.0
	bullet.can_sleep = false
	_body(bullet, SphereShape3D.new(), cam, Vector3(112, 80, 112))
	bullet.linear_velocity = Vector3(0, 0, 3)
	var smoke := GPUParticles3D.new()
	smoke.local_coords = false
	smoke.amount = 8
	smoke.position = Vector3(112, 10, 112)
	add_child(smoke)

	cam.position = Vector3(112, 6, 112)
	await _settle(world)
	await _settle(gen)
	for streamer: GOStreamer in skipped:
		await _settle(streamer)
	for index: int in 90:
		await get_tree().physics_frame
	var world_stats := world.get_stats()
	var gen_stats := gen.get_stats()
	var ids := world.get_loaded_ids()
	var cells := gen.get_loaded_cells(&"ground")
	var unloaded_before := _unloaded
	var chunk := world.get_chunk_node("c_3_3") as Node3D
	var chunk_at := chunk.global_position if chunk != null else Vector3.ZERO
	var cell_node := gen.get_cell_node(&"ground", Vector3i(7, 0, 7)) as Node3D
	var cell_at := cell_node.global_position if cell_node != null else Vector3.ZERO
	var crate_on := crate.global_position - platform.global_position
	var crate_slept := bool(PhysicsServer3D.body_get_state(crate.get_rid(), PhysicsServer3D.BODY_STATE_SLEEPING))
	var skipped_at: Array[Vector3] = []
	for streamer: GOStreamer in skipped:
		var kept_cell := streamer.get_cell_node(&"ground", Vector3i(0, 0, 0)) as Node3D
		skipped_at.append(kept_cell.global_position if kept_cell != null else Vector3(INF, INF, INF))

	await get_tree().physics_frame
	var bullet_at := bullet.global_position
	var shifted := origin.check()
	var offset := origin.get_origin_offset()
	# 112 m is 3.5 cells of 32: half a cell rounds toward zero; the height stays (vertical is off).
	_check(shifted and offset.is_equal_approx(Vector3(96, 0, 96)) and shifts.size() == 1 and shifts[0].is_equal_approx(offset),
			"origin: past the threshold the world shifts back by whole cells (%s)" % offset)
	_check(cam.global_position.distance_to(Vector3(16, 6, 16)) < 0.01, "origin: the camera is near the origin again (%s)" % cam.global_position)
	_check(chunk != null and world.get_origin_offset().is_equal_approx(offset) and chunk.global_position.distance_to(chunk_at - offset) < 0.01,
			"origin: the streamer is told, and its chunks move back with the world")
	_check(cell_node != null and cell_node.global_position.distance_to(cell_at - offset) < 0.01, "origin: generated cells move back with the world")
	_check(bullet.global_position.distance_to(bullet_at - offset) < 0.01, "origin: a top_level body that does not follow its parent is moved too")
	var stayed := 0
	var roots_now := origin.get_roots()
	for index: int in skipped.size():
		var streamer := skipped[index]
		var kept_cell := streamer.get_cell_node(&"ground", Vector3i(0, 0, 0)) as Node3D
		if kept_cell != null and kept_cell.global_position.distance_to(skipped_at[index]) < 0.001 and streamer.get_origin_offset() == Vector3.ZERO \
				and not roots_now.has(streamer):
			stayed += 1
	_check(stayed == skipped.size() and fixed.global_position == Vector3.ZERO,
			"origin: a GOStreamer in go_origin_skip, or below a skipped node, is not told and its cells stay where they are (%d of %d)" % [stayed, skipped.size()])
	var last: Dictionary = origin.get_stats()["last"]
	_check(int(last["particles"]) == 1 and int(last["kinematic"]) >= 1 and int(last["bodies"]) >= 3,
			"origin: the shift handled the bodies and restarted the world-space particles (%s)" % last)
	await get_tree().physics_frame
	var platform_velocity: Vector3 = PhysicsServer3D.body_get_state(platform.get_rid(), PhysicsServer3D.BODY_STATE_LINEAR_VELOCITY)
	_check(platform_velocity.length() < 1.0, "origin: a kinematic platform does not get the shift as a velocity (%.1f m/s)" % platform_velocity.length())
	for index: int in 30:
		await get_tree().physics_frame
	await get_tree().process_frame
	var world_after := world.get_stats()
	var gen_after := gen.get_stats()
	_check(int(world_after["loads_total"]) == int(world_stats["loads_total"]) and int(world_after["unloads_total"]) == int(world_stats["unloads_total"])
			and _unloaded == unloaded_before and world.get_loaded_ids() == ids, "origin: the streamer loads and unloads nothing because of a shift")
	_check(int(gen_after["loads_total"]) == int(gen_stats["loads_total"]) and int(gen_after["unloads_total"]) == int(gen_stats["unloads_total"])
			and _same_cells(gen.get_loaded_cells(&"ground"), cells), "origin: a generator source builds and releases nothing because of a shift")
	_check(ball.linear_velocity.distance_to(Vector3(5, 0, 0)) < 0.01 and ball.angular_velocity.distance_to(Vector3(0, 1, 0)) < 0.01
			and bullet.linear_velocity.distance_to(Vector3(0, 0, 3)) < 0.01, "origin: rigid bodies keep their velocity (%s, %s)" % [ball.linear_velocity, bullet.linear_velocity])
	var crate_now := crate.global_position - platform.global_position
	_check(crate_now.distance_to(crate_on) < 0.05 and crate.linear_velocity.length() < 0.5,
			"origin: a crate on a kinematic platform stays on it (moved %.3f m, %.2f m/s)" % [crate_now.distance_to(crate_on), crate.linear_velocity.length()])
	print("origin: the crate slept before the shift: %s, now: %s" % [crate_slept, PhysicsServer3D.body_get_state(crate.get_rid(), PhysicsServer3D.BODY_STATE_SLEEPING)])

	# With vertical on, a climb shifts Y by whole cells as well; off again, heights stay.
	origin.vertical = true
	await get_tree().physics_frame
	var level := origin.get_origin_offset()
	cam.global_position += Vector3(0, 100, 0)
	var climbed := origin.check()
	var rise := origin.get_origin_offset() - level
	_check(climbed and rise.is_equal_approx(Vector3(0, 96, 0)) and absf(cam.global_position.y - 10.0) < 0.01,
			"origin: with vertical on, a climb shifts the world down by whole cells (%s)" % rise)
	origin.vertical = false
	# Back to 6 m in the world (the world is 96 m lower now); far below the origin, but height alone does not count.
	cam.global_position.y = 6.0 - rise.y
	_check(not origin.check(), "origin: with vertical off, height alone does not shift")

	# A 2 km flight at 20 m per physics frame: many shifts, never far from the origin, no drift.
	origin.enabled = true
	await get_tree().physics_frame
	var start_world := origin.world_position(cam.global_position)
	var ball_start := origin.world_position(ball.global_position)
	var farthest := 0.0
	for index: int in 100:
		await get_tree().physics_frame
		farthest = maxf(farthest, Vector2(cam.global_position.x, cam.global_position.z).length())
		cam.global_position += Vector3(20, 0, 0)
	await get_tree().physics_frame
	farthest = maxf(farthest, Vector2(cam.global_position.x, cam.global_position.z).length())
	var traveled := origin.world_position(cam.global_position) - start_world
	var ball_moved := origin.world_position(ball.global_position) - ball_start
	var expected := 5.0 * 101.0 / float(Engine.physics_ticks_per_second)
	var count := int(origin.get_stats()["shifts"])
	_check(traveled.distance_to(Vector3(2000, 0, 0)) < 0.01 and farthest <= origin.threshold + 0.01 and count > 20,
			"origin: a 2 km flight shifts %d times, stays within %.1f m of the origin (on the ground plane) and does not drift (%.4f m)" % [count, farthest, traveled.distance_to(Vector3(2000, 0, 0))])
	_check(absf(ball_moved.x - expected) < 0.2 and absf(ball_moved.y) < 0.01 and absf(ball_moved.z) < 0.01,
			"origin: across the shifts a body moves by its own velocity only (%.2f m, %.2f expected)" % [ball_moved.x, expected])
	for index: int in 120:
		await get_tree().process_frame
	await _settle(gen)
	var focus_world := origin.world_position(cam.global_position)
	var missing := 0
	for cell: Vector3i in _cells_within(focus_world, 16.0, 39.9):
		if not gen.get_loaded_cells(&"ground").has(cell):
			missing += 1
	var stray := 0
	var misplaced := 0
	for cell: Vector3i in gen.get_loaded_cells(&"ground"):
		if _cell_distance(focus_world, cell, 16.0) > 56.01:
			stray += 1
		var node := gen.get_cell_node(&"ground", cell) as Node3D
		if node == null or node.global_position.distance_to(Vector3(cell) * 16.0 - gen.get_origin_offset()) > 0.01:
			misplaced += 1
	_check(missing == 0 and stray == 0 and misplaced == 0 and not gen.get_loaded_cells(&"ground").is_empty(),
			"origin: after the flight the generated cells around the camera are loaded where they belong (%d missing, %d stray, %d misplaced)" % [missing, stray, misplaced])

	# Back to where it started (in world coordinates): one more shift, and the chunks load where they belong.
	cam.global_position = origin.local_position(Vector3(112, 6, 112))
	await get_tree().physics_frame
	await get_tree().physics_frame
	await _settle(world)
	var back := world.get_chunk_node("c_3_3") as Node3D
	_check(back != null and back.global_position.distance_to(-world.get_origin_offset()) < 0.01 and world.get_origin_offset().is_equal_approx(origin.get_origin_offset())
			and origin.world_position(cam.global_position).distance_to(Vector3(112, 6, 112)) < 0.01,
			"origin: back where it started, the streamer loads its chunks where they belong")

	await _probe_origin_checks(origin)
	cam.make_current()
	await get_tree().physics_frame
	await get_tree().physics_frame
	origin.queue_free()
	gen.queue_free()
	for node: Node in [platform, crate, ball, bullet, smoke, skipped_cells, fixed]:
		node.queue_free()
	await get_tree().process_frame


## GOProbe's camera in a world with a GOOrigin: route positions are world positions, so the probe writes them minus
## the shifts. A far station costs one shift and is seen where the route has it; a flight shifts about once per
## threshold, not every frame (a camera written to route positions as they are fought the origin: a shift a frame,
## and the world drifted away from the route).
func _probe_origin_checks(origin: GOOrigin) -> void:
	var probe_camera := Camera3D.new()
	probe_camera.name = "SelftestProbeCamera"
	get_tree().root.add_child(probe_camera)
	probe_camera.make_current()
	GOProbe._camera = probe_camera
	GOProbe._find_origin()
	var found: bool = GOProbe._origin == origin
	var route: Array[Dictionary] = []
	for at: Vector3 in [Vector3(400, 6, 112), Vector3(400, 6, 700), Vector3(-300, 40, 700)]:
		route.append({"pos": at, "has_look": true, "look": at + Vector3(0, 0, -10)})
	GOProbe._stations = route
	var before := int(origin.get_stats()["shifts"])
	var placed := 0
	for index: int in route.size():
		GOProbe._place_at_station(index)
		for frame: int in 3:
			await get_tree().physics_frame
		var want: Vector3 = route[index]["pos"]
		if origin.world_position(probe_camera.global_position).distance_to(want) < 0.01 and GOProbe._world(probe_camera.global_position).distance_to(want) < 0.01:
			placed += 1
	var station_shifts := int(origin.get_stats()["shifts"]) - before
	_check(found and placed == route.size() and station_shifts >= 1 and station_shifts <= route.size(),
			"origin: the probe's camera sees every station where the route has it, one shift per far station (%d of %d, %d shifts)" % [placed, route.size(), station_shifts])

	# Fly mode: 2 km at 20 m a frame, each position written before the physics frame that checks it, as the probe does.
	var start := Vector3(-300, 40, 700)
	var path: Array[Dictionary] = [{"pos": start, "has_look": false, "look": Vector3.ZERO},
			{"pos": start + Vector3(2000, 0, 0), "has_look": false, "look": Vector3.ZERO}]
	GOProbe._stations = path
	GOProbe._path_lengths = PackedFloat32Array([0.0, 2000.0])
	GOProbe._path_total = 2000.0
	before = int(origin.get_stats()["shifts"])
	for index: int in 101:
		GOProbe._place_on_path(float(index) / 100.0)
		await get_tree().physics_frame
	await get_tree().physics_frame
	var flight_shifts := int(origin.get_stats()["shifts"]) - before
	var landed := origin.world_position(probe_camera.global_position)
	_check(flight_shifts >= 10 and flight_shifts <= 50 and landed.distance_to(start + Vector3(2000, 0, 0)) < 0.05,
			"origin: the probe's flight shifts about once per threshold, not every frame (%d shifts in 101 frames), and ends where the route does (%s)" % [flight_shifts, landed])
	GOProbe._camera = null
	GOProbe._origin = null
	GOProbe._stations.clear()
	GOProbe._path_lengths = PackedFloat32Array()
	GOProbe._path_total = 0.0
	probe_camera.queue_free()
