extends Node3D
# Exercises every script of the addon when started with `-- --selftest`.

# The census tool is a SceneTree script; its helpers are static, so they can be checked here.
const Census := preload("res://tools/go_census.gd")

var _loaded := 0
var _unloaded := 0


func _ready() -> void:
	var world: GOStreamer = $World
	world.chunk_loaded.connect(func(_id: String) -> void: _loaded += 1)
	world.chunk_unloaded.connect(func(_id: String) -> void: _unloaded += 1)
	if "--selftest" in OS.get_cmdline_user_args():
		_selftest.call_deferred()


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
	print("SELFTEST DONE")
	get_tree().quit()
