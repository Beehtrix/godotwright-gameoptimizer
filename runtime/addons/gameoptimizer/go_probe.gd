extends Node
## Autoload `GOProbe`: measures the game the way a player feels it and writes a JSON report.
## Does nothing at all unless the game is started with `-- --go-probe=<out.json>`.
##
## User arguments (after `--`):
##   --go-probe=<out.json>     turn the probe on and write the report there
##   --go-frames=600           frames to measure
##   --go-warmup=60            frames to run first, unmeasured
##   --go-route=<route.json>   {"mode":"fly"|"stations","speed":30,"stations":[{"pos":[x,y,z],"look_at":[x,y,z]}]}
##   --go-shots=<dir>          save station_000.png ... (stations mode)
##   --go-tier=<name>          GOQuality.apply_tier(name) first
##   --go-wait-settled=1       wait (at most 30 s) until every GOStreamer is settled before measuring
##   --go-renderer=<method>    the --rendering-method the run forced (forward_plus, mobile, gl_compatibility):
##                             the report's renderer on Godot 4.3, which cannot ask the engine (GOQuality reads it too)
##
## Where the time of a frame goes, measured per frame (the report's `timing`, per station and for the run):
##   script_ms      from SceneTree.process_frame to the probe (every _process, it runs last), plus what runs after
##                  it until RenderingServer.frame_pre_draw (timers, tweens, deferred calls)
##   physics_ms     in a frame with a physics step: from the end of the last draw (headless: the first
##                  SceneTree.physics_frame) to SceneTree.process_frame. That holds the physics server's sync and
##                  callbacks (_integrate_forces, body and area signals), every _physics_process, navigation and the
##                  physics step, and the little the engine does between frames (audio and navigation sync)
##   render_cpu_ms  RenderingServer.get_frame_setup_time_cpu() plus viewport_get_measured_render_time_cpu() of the
##                  root and of the SubViewports that update every frame
##   gpu_ms         viewport_get_measured_render_time_gpu() of the same viewports
##   draw_ms        frame_pre_draw to frame_post_draw: render_cpu_ms, the updates no viewport times (particles,
##                  reflection probes, VoxelGI), and waiting for the GPU and the display
##   probe_ms       the probe's own work
## Performance.TIME_PROCESS and TIME_PHYSICS_PROCESS (the report's process_ms and physics_ms) are the slowest
## frame of the last second, and TIME_PROCESS includes rendering (main/main.cpp), so they cannot split a frame.
## The draw calls, objects and primitives of every pass (visible, shadow, canvas) come from viewport_get_render_info.
##
## Route positions are world positions. In a game with a floating origin (GOOrigin) the world moves back while the
## camera travels, so the camera goes to the route position minus the sum of the shifts, and the positions in the
## report (hitches, each station's camera_pos) are world positions again.

const SETTLE_TIMEOUT_USEC := 30_000_000
const STATION_SETTLE_TIMEOUT_USEC := 10_000_000
const STATION_SETTLE_FRAMES := 8
const TIMING_KEYS := ["script_ms", "physics_ms", "render_cpu_ms", "gpu_ms", "draw_ms", "probe_ms"]
const PASS_NAMES := ["visible", "shadow", "canvas"]
const PASS_INFOS := ["objects", "primitives", "draw_calls"]
# Every measured viewport takes two of the 256 timestamp queries a frame has (max_timestamp_query_elements).
const MAX_MEASURED_SUBVIEWPORTS := 16
const VIEWPORT_RESCAN_FRAMES := 60

enum Phase { IDLE, WAIT_SCENE, WARMUP, MEASURE, STATION_SETTLE, STATION_SAMPLE, STATION_SHOT, DONE }

var _out: String = ""
var _frames: int = 600
var _warmup: int = 60
var _shots: String = ""
var _tier: String = ""
var _wait_settled: bool = false
var _mode: String = ""
var _speed: float = 30.0
var _stations: Array[Dictionary] = []

var _phase: Phase = Phase.IDLE
var _camera: Camera3D = null
var _last_usec: int = 0
var _phase_start_usec: int = 0
var _count: int = 0
var _frame_ms: PackedFloat32Array = PackedFloat32Array()
var _process_ms: PackedFloat32Array = PackedFloat32Array()
var _physics_ms: PackedFloat32Array = PackedFloat32Array()
var _positions: PackedVector3Array = PackedVector3Array()
var _loading: PackedInt32Array = PackedInt32Array()
var _compiles: PackedInt32Array = PackedInt32Array()
var _monitors: Dictionary = {}
var _path_lengths: PackedFloat32Array = PackedFloat32Array()
var _path_total: float = 0.0
var _station: int = 0
var _station_count: int = 0
var _station_frames: int = 0
var _station_ms: PackedFloat32Array = PackedFloat32Array()
var _station_draws: float = 0.0
var _station_prims: float = 0.0
var _station_reports: Array[Dictionary] = []
var _compile_infos: PackedInt32Array = PackedInt32Array()
var _last_compiles: int = 0
var _warnings: PackedStringArray = PackedStringArray()

# Frame timing. Arrays, not packed arrays, so the dictionaries hold them by reference on every Godot 4 version.
var _timing: Dictionary = {} # key of TIMING_KEYS -> Array of ms per measured frame
var _station_timing: Dictionary = {}
var _pass_monitors: Dictionary = {} # "visible.draw_calls" -> {sum, max, n}
var _station_passes: Dictionary = {} # "visible.draw_calls" -> sum over the station's frames
var _viewports: Array = [] # the root and the SubViewports that update every frame, with measuring on
var _viewports_not_measured: int = 0
var _physics_start_usec: int = 0
var _process_start_usec: int = 0
var _probe_end_usec: int = 0
var _draw_start_usec: int = 0
var _draw_end_usec: int = 0
var _frame_physics_ms: float = 0.0
var _tail_ms: float = 0.0
var _draw_ms: float = 0.0
var _probe_ms: float = 0.0
var _parts: Dictionary = {} # this frame's parts, filled at the start of _process
var _passes: Dictionary = {} # this frame's passes, filled by _record
# The game's GOOrigin in the measuring camera's viewport, or null. Untyped, so one that was freed reads as gone.
var _origin: Variant = null


func _ready() -> void:
	set_process(false)
	for arg: String in OS.get_cmdline_user_args():
		if arg.begins_with("--go-probe="):
			_out = arg.trim_prefix("--go-probe=")
		elif arg.begins_with("--go-frames="):
			_frames = maxi(arg.trim_prefix("--go-frames=").to_int(), 1)
		elif arg.begins_with("--go-warmup="):
			_warmup = maxi(arg.trim_prefix("--go-warmup=").to_int(), 0)
		elif arg.begins_with("--go-route="):
			_load_route(arg.trim_prefix("--go-route="))
		elif arg.begins_with("--go-shots="):
			_shots = arg.trim_prefix("--go-shots=")
		elif arg.begins_with("--go-tier="):
			_tier = arg.trim_prefix("--go-tier=")
		elif arg.begins_with("--go-wait-settled="):
			_wait_settled = arg.trim_prefix("--go-wait-settled=") not in ["0", "false", ""]
	if _out == "":
		return
	process_mode = Node.PROCESS_MODE_ALWAYS
	# Measured last in the frame, after every other node.
	process_priority = 1 << 20
	if DisplayServer.get_name() != "headless":
		DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	Engine.max_fps = 0
	# Low-processor mode sleeps between frames (OS::add_frame_delay); that sleep is no part of the game's cost.
	OS.low_processor_usage_mode = false
	_hold_uncapped()
	for key: String in TIMING_KEYS:
		_timing[key] = []
		_station_timing[key] = []
	get_tree().physics_frame.connect(_on_physics_frame)
	get_tree().process_frame.connect(_on_process_frame)
	RenderingServer.frame_pre_draw.connect(_on_pre_draw)
	RenderingServer.frame_post_draw.connect(_on_post_draw)
	for constant: String in ["RENDERING_INFO_PIPELINE_COMPILATIONS_CANVAS", "RENDERING_INFO_PIPELINE_COMPILATIONS_MESH",
			"RENDERING_INFO_PIPELINE_COMPILATIONS_SURFACE", "RENDERING_INFO_PIPELINE_COMPILATIONS_DRAW",
			"RENDERING_INFO_PIPELINE_COMPILATIONS_SPECIALIZATION"]:
		if ClassDB.class_has_integer_constant(&"RenderingServer", constant):
			_compile_infos.append(ClassDB.class_get_integer_constant(&"RenderingServer", constant))
	if _shots != "":
		DirAccess.make_dir_recursive_absolute(_shots)
	_phase = Phase.WAIT_SCENE
	set_process(true)


## Vsync and the fps cap stay off while probing, also through a quality tier (--go-tier, or the game's own
## apply_tier): every tier has a "vsync" and a "max_fps" key, and GOQuality keeps an override over any tier.
func _hold_uncapped() -> void:
	var quality := get_node_or_null(^"/root/GOQuality")
	if quality != null and quality.has_method(&"set_override"):
		quality.call(&"set_override", "vsync", "off")
		quality.call(&"set_override", "max_fps", 0)


## The renderer in use. RenderingServer.get_current_rendering_method() exists since Godot 4.4; Godot 4.3 has no call
## for it, and OS.get_cmdline_args() cannot tell either: the engine takes --rendering-method and --rendering-driver
## for itself (main/main.cpp leaves them out of the arguments scripts see). So on 4.3, in this order: the
## --go-renderer=<method> user argument that optimizer_bench and optimizer_census pass with the --rendering-method
## they force; else rendering/renderer/rendering_method with the override the engine reads on this platform
## (get_setting_with_override applies .mobile and .web where OS.has_feature says so, as GLOBAL_GET does in main.cpp).
## With a display the RenderingDevice settles Compatibility: get_rendering_device() is null for OpenGL and set for
## Forward+ and Mobile. `ask_engine` false skips the engine call and `user_args` stands in for
## OS.get_cmdline_user_args() when it is not empty (the self-test checks both ways).
static func _detect_rendering_method(ask_engine: bool = true, user_args: PackedStringArray = PackedStringArray()) -> String:
	if ask_engine and RenderingServer.has_method(&"get_current_rendering_method"):
		return str(RenderingServer.call(&"get_current_rendering_method"))
	var method := ""
	var args: PackedStringArray = user_args if not user_args.is_empty() else OS.get_cmdline_user_args()
	for arg: String in args:
		if arg.begins_with("--go-renderer="):
			var value := arg.trim_prefix("--go-renderer=")
			if value in ["forward_plus", "mobile", "gl_compatibility"]:
				method = value
	if method == "":
		method = str(ProjectSettings.get_setting_with_override("rendering/renderer/rendering_method"))
	if DisplayServer.get_name() != "headless":
		if RenderingServer.get_rendering_device() == null:
			method = "gl_compatibility"
		elif method == "gl_compatibility":
			# A RenderingDevice is Forward+ or Mobile: on 4.3, --rendering-driver vulkan or d3d12 without a method
			# means Forward+ (main.cpp).
			method = "forward_plus"
	return method


## What paces or limits the frame besides the game: the display, the fps cap, the renderer and its thread. The
## engine keeps --fixed-fps and --render-thread to itself (OS.get_cmdline_args() leaves out what it processed), so
## the thread is asked of the RenderingServer: from the main thread is_on_render_thread() is false only when
## rendering has a thread of its own (rendering_server_default.h).
func _display_info() -> Dictionary:
	var headless := DisplayServer.get_name() == "headless"
	return {
		"server": DisplayServer.get_name(),
		"headless": headless,
		"refresh_hz": -1.0 if headless else snappedf(DisplayServer.screen_get_refresh_rate(), 0.01),
		"vsync_mode": -1 if headless else int(DisplayServer.window_get_vsync_mode()),
		"max_fps": Engine.max_fps,
		"low_processor_mode": OS.low_processor_usage_mode,
		"render_thread_separate": not RenderingServer.is_on_render_thread(),
		"adapter_type": int(RenderingServer.get_video_adapter_type()),
	}


func _on_physics_frame() -> void:
	if _physics_start_usec == 0:
		# The physics server syncs and calls back (main/main.cpp, flush_queries) before the first physics_frame: the
		# end of the last draw is the nearest mark before that, when there was a draw after the probe last ran.
		_physics_start_usec = _draw_end_usec if _draw_end_usec > _probe_end_usec and _probe_end_usec > 0 else Time.get_ticks_usec()


func _on_process_frame() -> void:
	_process_start_usec = Time.get_ticks_usec()
	_frame_physics_ms = 0.0 if _physics_start_usec == 0 else float(_process_start_usec - _physics_start_usec) / 1000.0
	_physics_start_usec = 0


func _on_pre_draw() -> void:
	_draw_start_usec = Time.get_ticks_usec()
	if _probe_end_usec > 0:
		_tail_ms = float(_draw_start_usec - _probe_end_usec) / 1000.0


func _on_post_draw() -> void:
	if _draw_start_usec > 0:
		_draw_end_usec = Time.get_ticks_usec()
		_draw_ms = float(_draw_end_usec - _draw_start_usec) / 1000.0
		_draw_start_usec = 0


## The CPU parts of the frame that just ended, from the marks the signals set. What the probe measured last frame
## (its own work, the end of the process step, the draw) belongs to this frame, which started with it.
func _take_parts(now: int) -> void:
	var script_ms := 0.0
	if _process_start_usec > 0:
		script_ms = maxf(float(now - _process_start_usec) / 1000.0, 0.0) + _tail_ms
	_parts = {"script_ms": script_ms, "physics_ms": _frame_physics_ms, "draw_ms": _draw_ms, "probe_ms": _probe_ms}
	_tail_ms = 0.0
	_draw_ms = 0.0
	_frame_physics_ms = 0.0
	_process_start_usec = 0


func _measure_viewport(viewport: Viewport) -> void:
	RenderingServer.viewport_set_measure_render_time(viewport.get_viewport_rid(), true)
	_viewports.append(viewport)


func _live(entry: Variant) -> bool:
	return is_instance_valid(entry) and (entry as Viewport).is_inside_tree()


## Turns render time measuring on for the root and for the SubViewports that draw every frame (UPDATE_ALWAYS), and
## drops the ones that left the tree. A viewport drawn only now and then would keep its last numbers, so it is left
## out. Nothing in headless: nothing is drawn there.
func _refresh_viewports() -> void:
	if DisplayServer.get_name() == "headless":
		return
	var keep: Array = []
	for entry: Variant in _viewports:
		if _live(entry):
			keep.append(entry)
	_viewports = keep
	var root := get_tree().root
	if not _viewports.has(root):
		_measure_viewport(root)
	var drawn := 0
	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		if node is SubViewport and (node as SubViewport).render_target_update_mode == SubViewport.UPDATE_ALWAYS:
			drawn += 1
			if not _viewports.has(node) and _viewports.size() <= MAX_MEASURED_SUBVIEWPORTS:
				_measure_viewport(node as SubViewport)
		stack.append_array(node.get_children())
	_viewports_not_measured = maxi(drawn - (_viewports.size() - 1), _viewports_not_measured)


func _stop_measuring() -> void:
	for entry: Variant in _viewports:
		if is_instance_valid(entry):
			RenderingServer.viewport_set_measure_render_time((entry as Viewport).get_viewport_rid(), false)
	_viewports.clear()
	if get_tree().physics_frame.is_connected(_on_physics_frame):
		get_tree().physics_frame.disconnect(_on_physics_frame)
	if get_tree().process_frame.is_connected(_on_process_frame):
		get_tree().process_frame.disconnect(_on_process_frame)
	if RenderingServer.frame_pre_draw.is_connected(_on_pre_draw):
		RenderingServer.frame_pre_draw.disconnect(_on_pre_draw)
	if RenderingServer.frame_post_draw.is_connected(_on_post_draw):
		RenderingServer.frame_post_draw.disconnect(_on_post_draw)


## Draw calls, objects and primitives of the last frame per pass, summed over the measured viewports.
func _sample_passes() -> Dictionary:
	var types: Array[int] = [RenderingServer.VIEWPORT_RENDER_INFO_TYPE_VISIBLE, RenderingServer.VIEWPORT_RENDER_INFO_TYPE_SHADOW,
			RenderingServer.VIEWPORT_RENDER_INFO_TYPE_CANVAS]
	var infos: Array[int] = [RenderingServer.VIEWPORT_RENDER_INFO_OBJECTS_IN_FRAME, RenderingServer.VIEWPORT_RENDER_INFO_PRIMITIVES_IN_FRAME,
			RenderingServer.VIEWPORT_RENDER_INFO_DRAW_CALLS_IN_FRAME]
	var out := {}
	for t: int in types.size():
		for i: int in infos.size():
			var total := 0
			for entry: Variant in _viewports:
				if _live(entry):
					total += RenderingServer.viewport_get_render_info((entry as Viewport).get_viewport_rid(),
							types[t] as RenderingServer.ViewportRenderInfoType, infos[i] as RenderingServer.ViewportRenderInfo)
			var key := "%s.%s" % [PASS_NAMES[t], PASS_INFOS[i]]
			out[key] = total
			_accumulate(_pass_monitors, key, float(total))
	return out


func _load_route(path: String) -> void:
	var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(path)) if FileAccess.file_exists(path) else null
	if not (parsed is Dictionary):
		_warnings.append("route %s could not be read; measuring the scene as it is" % path)
		return
	var route: Dictionary = parsed
	_speed = maxf(float(route.get("speed", 30.0)), 0.01)
	var raw: Variant = route.get("stations")
	if raw is Array:
		for entry: Variant in raw:
			if entry is Dictionary and (entry as Dictionary).get("pos") is Array and ((entry as Dictionary)["pos"] as Array).size() >= 3:
				var pos: Array = (entry as Dictionary)["pos"]
				var station := {"pos": Vector3(float(pos[0]), float(pos[1]), float(pos[2])), "has_look": false, "look": Vector3.ZERO}
				var look: Variant = (entry as Dictionary).get("look_at")
				if look is Array and (look as Array).size() >= 3:
					station["has_look"] = true
					station["look"] = Vector3(float((look as Array)[0]), float((look as Array)[1]), float((look as Array)[2]))
				_stations.append(station)
	if _stations.is_empty():
		_warnings.append("route %s has no stations; measuring the scene as it is" % path)
		return
	_mode = "stations" if str(route.get("mode", "fly")) == "stations" else "fly"
	if _mode == "fly":
		if _stations.size() < 2:
			_mode = "stations"
			return
		_path_lengths.append(0.0)
		for index: int in range(1, _stations.size()):
			_path_total += (_stations[index]["pos"] as Vector3).distance_to(_stations[index - 1]["pos"])
			_path_lengths.append(_path_total)


func _streamers() -> Array[Node]:
	var found: Array[Node] = []
	var stack: Array[Node] = [get_tree().root]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		# By its methods, not its class: the probe also runs in a project that has only this file.
		if node.has_method("is_settled") and node.has_method("get_stats") and node.has_method("load_manifest"):
			found.append(node)
		else:
			stack.append_array(node.get_children())
	return found


func _streamers_settled() -> bool:
	for node: Node in _streamers():
		if not bool(node.call("is_settled")):
			return false
	return true


func _streamers_loading() -> int:
	var total := 0
	for node: Node in _streamers():
		var stats: Dictionary = node.call("get_stats")
		total += int(stats["loading"]) + int(stats["queued"])
	return total


## Finds the game's floating origin by its methods, not its class (the probe also runs in a project that has only
## this file; GOStreamer has get_origin_offset() too, but not local_position()): the first one in the viewport of the
## measuring camera, whose world it moves. Called when the scene is there, at every station and with every viewport
## rescan, so one the game adds or frees later is seen.
func _find_origin() -> void:
	var viewport: Viewport = _camera.get_viewport() if _camera != null and _camera.is_inside_tree() else get_viewport()
	_origin = null
	var stack: Array[Node] = [get_tree().root]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		if node.has_method(&"get_origin_offset") and node.has_method(&"local_position") and node.has_method(&"register_root") \
				and node.get_viewport() == viewport:
			_origin = node
			return
		stack.append_array(node.get_children())


## The sum of the GOOrigin's shifts (global space; zero without one): world position = position now + this.
func _origin_offset() -> Vector3:
	if not is_instance_valid(_origin) or not (_origin as Node).is_inside_tree():
		return Vector3.ZERO
	var offset: Variant = (_origin as Node).call(&"get_origin_offset")
	return offset if offset is Vector3 else Vector3.ZERO


## A position now as a world position (as the route has them).
func _world(point: Vector3) -> Vector3:
	return point + _origin_offset()


## Puts the camera at `from`, looking at `to`: world positions, written as positions now (minus the origin's shifts).
func _look(from: Vector3, to: Vector3) -> void:
	var offset := _origin_offset()
	_camera.global_position = from - offset
	var direction := to - from
	if direction.length_squared() < 0.000001:
		return
	var up := Vector3.UP if absf(direction.normalized().dot(Vector3.UP)) < 0.999 else Vector3.FORWARD
	_camera.look_at(to - offset, up)


func _place_on_path(fraction: float) -> void:
	var distance := clampf(fraction, 0.0, 1.0) * _path_total
	var index := 1
	while index < _path_lengths.size() - 1 and _path_lengths[index] < distance:
		index += 1
	var a: Dictionary = _stations[index - 1]
	var b: Dictionary = _stations[index]
	var span := _path_lengths[index] - _path_lengths[index - 1]
	var t := 0.0 if span <= 0.0 else (distance - _path_lengths[index - 1]) / span
	var pos: Vector3 = (a["pos"] as Vector3).lerp(b["pos"], t)
	if a["has_look"] and b["has_look"]:
		_look(pos, (a["look"] as Vector3).lerp(b["look"], t))
	elif a["has_look"] or b["has_look"]:
		_look(pos, a["look"] if a["has_look"] else b["look"])
	else:
		_look(pos, pos + ((b["pos"] as Vector3) - (a["pos"] as Vector3)))


func _place_at_station(index: int) -> void:
	var station: Dictionary = _stations[index]
	var pos: Vector3 = station["pos"]
	if station["has_look"]:
		_look(pos, station["look"])
	elif index + 1 < _stations.size():
		_look(pos, _stations[index + 1]["pos"])
	else:
		_camera.global_position = pos - _origin_offset()


func _compile_count() -> int:
	var total := 0
	for info: int in _compile_infos:
		total += RenderingServer.get_rendering_info(info as RenderingServer.RenderingInfo)
	return total


func _sample_monitors() -> void:
	_monitor("draw_calls", RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME))
	_monitor("primitives", RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_PRIMITIVES_IN_FRAME))
	_monitor("objects", RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_OBJECTS_IN_FRAME))
	_monitor("video_mem_mb", RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_VIDEO_MEM_USED) / 1048576.0)
	_monitor("texture_mem_mb", RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TEXTURE_MEM_USED) / 1048576.0)
	_monitor("buffer_mem_mb", RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_BUFFER_MEM_USED) / 1048576.0)
	_monitor("nodes", Performance.get_monitor(Performance.OBJECT_NODE_COUNT))
	_monitor("orphans", Performance.get_monitor(Performance.OBJECT_ORPHAN_NODE_COUNT))
	_monitor("static_mem_mb", Performance.get_monitor(Performance.MEMORY_STATIC) / 1048576.0)
	_monitor("physics_active_objects", Performance.get_monitor(Performance.PHYSICS_3D_ACTIVE_OBJECTS))


func _monitor(key: String, value: float) -> void:
	_accumulate(_monitors, key, value)


func _accumulate(target: Dictionary, key: String, value: float) -> void:
	var entry: Variant = target.get(key)
	if entry == null:
		target[key] = {"sum": value, "max": value, "n": 1}
		return
	var stats: Dictionary = entry
	stats["sum"] = float(stats["sum"]) + value
	stats["max"] = maxf(float(stats["max"]), value)
	stats["n"] = int(stats["n"]) + 1


## The render parts of the frame: the GPU timestamps arrive a few frames late, which a station's settle frames cover.
func _record_timing() -> void:
	var render_cpu := RenderingServer.get_frame_setup_time_cpu()
	var gpu := 0.0
	for entry: Variant in _viewports:
		if _live(entry):
			var rid := (entry as Viewport).get_viewport_rid()
			var cpu_ms := RenderingServer.viewport_get_measured_render_time_cpu(rid)
			var gpu_ms := RenderingServer.viewport_get_measured_render_time_gpu(rid)
			# The engine subtracts unsigned timestamps (renderer_viewport.cpp): an end older than its begin (a lost
			# query) reads as a huge number, which is no measurement.
			if cpu_ms >= 0.0 and cpu_ms < 10000.0:
				render_cpu += cpu_ms
			if gpu_ms >= 0.0 and gpu_ms < 10000.0:
				gpu += gpu_ms
	_parts["render_cpu_ms"] = render_cpu
	_parts["gpu_ms"] = gpu
	for key: String in TIMING_KEYS:
		(_timing[key] as Array).append(float(_parts.get(key, 0.0)))
	_passes = _sample_passes()


func _record(frame_ms: float) -> void:
	_frame_ms.append(frame_ms)
	_process_ms.append(Performance.get_monitor(Performance.TIME_PROCESS) * 1000.0)
	_physics_ms.append(Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS) * 1000.0)
	_record_timing()
	var camera := _camera if _camera != null else get_viewport().get_camera_3d()
	_positions.append(_world(camera.global_position) if camera != null else Vector3.ZERO)
	_loading.append(_streamers_loading())
	var compiles := _compile_count()
	_compiles.append(compiles - _last_compiles)
	_last_compiles = compiles
	_sample_monitors()


func _process(_delta: float) -> void:
	var now := Time.get_ticks_usec()
	var frame_ms := float(now - _last_usec) / 1000.0
	_last_usec = now
	_take_parts(now)
	_step(now, frame_ms)
	# The probe's own work, and the end of the process step after it, are counted on the next frame.
	_probe_end_usec = Time.get_ticks_usec()
	_probe_ms = float(_probe_end_usec - now) / 1000.0


func _step(now: int, frame_ms: float) -> void:
	match _phase:
		Phase.WAIT_SCENE:
			if get_tree().current_scene == null:
				return
			if _tier != "":
				var quality := get_node_or_null(^"/root/GOQuality")
				if quality != null:
					quality.call(&"apply_tier", _tier)
				else:
					_warnings.append("--go-tier given but the GOQuality autoload is not there")
			# Again here: GOQuality may come after the probe in the autoload list.
			_hold_uncapped()
			if _mode != "":
				_camera = Camera3D.new()
				_camera.name = "GOProbeCamera"
				var scene_camera := get_viewport().get_camera_3d()
				if scene_camera != null:
					_camera.fov = scene_camera.fov
					_camera.near = scene_camera.near
					_camera.far = scene_camera.far
					_camera.environment = scene_camera.environment
					_camera.attributes = scene_camera.attributes
				get_tree().root.add_child(_camera)
				_camera.make_current()
			_find_origin()
			if _camera != null:
				if _mode == "fly":
					_place_on_path(0.0)
				else:
					_place_at_station(0)
			# From the warm-up on: the GPU timestamps of a viewport arrive a few frames after measuring is on.
			_refresh_viewports()
			_count = 0
			_phase_start_usec = now
			_phase = Phase.WARMUP
		Phase.WARMUP:
			_count += 1
			if _count < _warmup:
				return
			if _wait_settled and not _streamers_settled() and now - _phase_start_usec < SETTLE_TIMEOUT_USEC:
				return
			if _wait_settled and not _streamers_settled():
				_warnings.append("streamers were not settled after 30 s; measured anyway")
			_last_compiles = _compile_count()
			_count = 0
			if _mode == "stations":
				_station_frames = maxi(_frames / _stations.size(), 10)
				_station = 0
				_begin_station(now)
			else:
				_phase = Phase.MEASURE
		Phase.MEASURE:
			_record(frame_ms)
			_count += 1
			if _count >= _frames:
				_finish()
				return
			if _count % VIEWPORT_RESCAN_FRAMES == 0:
				_refresh_viewports()
				_find_origin()
			if _mode == "fly":
				_place_on_path(float(_count) / float(maxi(_frames - 1, 1)))
		Phase.STATION_SETTLE:
			_count += 1
			if _count < STATION_SETTLE_FRAMES:
				return
			if not _streamers_settled() and now - _phase_start_usec < STATION_SETTLE_TIMEOUT_USEC:
				return
			_count = 0
			_station_ms.clear()
			_station_draws = 0.0
			_station_prims = 0.0
			for key: String in TIMING_KEYS:
				(_station_timing[key] as Array).clear()
			_station_passes.clear()
			_last_compiles = _compile_count()
			_phase = Phase.STATION_SAMPLE
		Phase.STATION_SAMPLE:
			_record(frame_ms)
			_station_ms.append(frame_ms)
			_station_draws += RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME)
			_station_prims += RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_PRIMITIVES_IN_FRAME)
			for key: String in TIMING_KEYS:
				(_station_timing[key] as Array).append(float(_parts.get(key, 0.0)))
			for key: String in _passes:
				_station_passes[key] = float(_station_passes.get(key, 0.0)) + float(_passes[key])
			_count += 1
			if _count >= _station_frames:
				_phase = Phase.STATION_SHOT
				_end_station()
		_:
			pass


func _begin_station(now: int) -> void:
	_find_origin()
	_place_at_station(_station)
	_refresh_viewports()
	_count = 0
	_phase_start_usec = now
	_phase = Phase.STATION_SETTLE


func _end_station() -> void:
	var report := {
		"index": _station,
		"pos": _vec(_stations[_station]["pos"]),
		"frame_ms": _stats(_station_ms),
		"draw_calls": snappedf(_station_draws / maxf(_station_ms.size(), 1.0), 0.1),
		"primitives": snappedf(_station_prims / maxf(_station_ms.size(), 1.0), 0.1),
		"timing": _medians(_station_timing),
		"passes": _station_pass_averages(maxi(_station_ms.size(), 1)),
		# Where the camera was in the world on the last measured frame: the station's pos, also across origin shifts.
		"camera_pos": _vec(_positions[_positions.size() - 1]) if not _positions.is_empty() else _vec(_stations[_station]["pos"]),
	}
	if _shots != "" and DisplayServer.get_name() != "headless":
		await RenderingServer.frame_post_draw
		var texture := get_viewport().get_texture()
		var image := texture.get_image() if texture != null else null
		if image != null and not image.is_empty():
			var file := "station_%03d.png" % _station
			if image.save_png(_shots.path_join(file)) == OK:
				report["shot"] = file
	_station_reports.append(report)
	_station += 1
	if _station >= _stations.size():
		_finish()
	else:
		_last_usec = Time.get_ticks_usec()
		_begin_station(_last_usec)


## The median of every timing part.
func _medians(timing: Dictionary) -> Dictionary:
	var out := {}
	for key: String in TIMING_KEYS:
		out[key] = _stats(PackedFloat32Array(timing[key] as Array))["p50"]
	return out


func _station_pass_averages(frames: int) -> Dictionary:
	var out := {}
	for pass_name: String in PASS_NAMES:
		var entry := {}
		for info: String in PASS_INFOS:
			entry[info] = snappedf(float(_station_passes.get("%s.%s" % [pass_name, info], 0.0)) / float(frames), 0.1)
		out[pass_name] = entry
	return out


func _run_passes() -> Dictionary:
	var out := {}
	for pass_name: String in PASS_NAMES:
		var entry := {}
		for info: String in PASS_INFOS:
			var stats: Variant = _pass_monitors.get("%s.%s" % [pass_name, info])
			if stats is Dictionary:
				var d: Dictionary = stats
				entry[info] = {"avg": snappedf(float(d["sum"]) / float(d["n"]), 0.1), "max": snappedf(float(d["max"]), 0.1)}
			else:
				entry[info] = {"avg": 0.0, "max": 0.0}
		out[pass_name] = entry
	return out


func _vec(value: Vector3) -> Array:
	return [snappedf(value.x, 0.001), snappedf(value.y, 0.001), snappedf(value.z, 0.001)]


func _stats(values: PackedFloat32Array) -> Dictionary:
	if values.is_empty():
		return {"p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0, "mean": 0.0}
	var sorted := values.duplicate()
	sorted.sort()
	var sum := 0.0
	for value: float in sorted:
		sum += value
	var last := sorted.size() - 1
	return {
		"p50": snappedf(sorted[mini(int(sorted.size() * 0.5), last)], 0.001),
		"p95": snappedf(sorted[mini(int(sorted.size() * 0.95), last)], 0.001),
		"p99": snappedf(sorted[mini(int(sorted.size() * 0.99), last)], 0.001),
		"max": snappedf(sorted[last], 0.001),
		"mean": snappedf(sum / sorted.size(), 0.001),
	}


func _finish() -> void:
	_phase = Phase.DONE
	set_process(false)
	var display := _display_info()
	var measured := _viewports.size()
	_stop_measuring()
	var timing := {"viewports_measured": measured, "subviewports_not_measured": _viewports_not_measured}
	for key: String in TIMING_KEYS:
		timing[key] = _stats(PackedFloat32Array(_timing[key] as Array))
	if _viewports_not_measured > 0:
		_warnings.append("%d SubViewports update every frame but were not measured (the first %d were): gpu_ms and render_cpu_ms leave them out" % [_viewports_not_measured, MAX_MEASURED_SUBVIEWPORTS])
	if display["render_thread_separate"]:
		_warnings.append("rendering runs on its own thread (thread_model separate): the CPU parts of the frame overlap, so they do not add up to the frame time")
	var frame_stats := _stats(_frame_ms)
	var p50: float = frame_stats["p50"]
	# A hitch is a frame the player notices: well above the usual frame, and at least 4 ms longer.
	var threshold := maxf(p50 * 2.0, p50 + 4.0)
	var hitches: Array[Dictionary] = []
	var hitch_count := 0
	for index: int in _frame_ms.size():
		if _frame_ms[index] > threshold:
			hitch_count += 1
			hitches.append({
				"frame": index,
				"ms": snappedf(_frame_ms[index], 0.001),
				"pos": _vec(_positions[index]),
				"streamer_loading": _loading[index],
				"pipeline_compiles": _compiles[index],
			})
	hitches.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["ms"] > b["ms"])
	if hitches.size() > 20:
		hitches.resize(20)
	var monitors := {}
	for key: String in _monitors:
		var entry: Dictionary = _monitors[key]
		monitors[key] = {"avg": snappedf(float(entry["sum"]) / float(entry["n"]), 0.01), "max": snappedf(float(entry["max"]), 0.01)}
	var compiles_total := 0
	for value: int in _compiles:
		compiles_total += value
	var streamers: Array[Dictionary] = []
	for node: Node in _streamers():
		var stats: Dictionary = node.call("get_stats")
		stats["path"] = str(node.get_path())
		streamers.append(stats)
	# The game's floating origin: how often it shifted during the run (about once per far station or per threshold
	# of flight; once per frame would mean the camera fights it).
	var origin: Variant = null
	if is_instance_valid(_origin) and (_origin as Node).is_inside_tree() and (_origin as Node).has_method(&"get_stats"):
		var origin_stats: Variant = (_origin as Node).call(&"get_stats")
		if origin_stats is Dictionary:
			var origin_report: Dictionary = origin_stats
			origin_report["path"] = str((_origin as Node).get_path())
			origin = origin_report
	var version := Engine.get_version_info()
	# The visible rect is the base size under stretch mode canvas_items or viewport, whatever the window: the window
	# itself (its client area) is recorded beside it, so two runs at other window sizes are told apart. A headless
	# DisplayServer has no window (its size is 0x0).
	var size := get_viewport().get_visible_rect().size
	var window_size := DisplayServer.window_get_size()
	var window: Variant = null
	if window_size.x > 0 and window_size.y > 0:
		window = [window_size.x, window_size.y]
	var scene := get_tree().current_scene
	var quality := get_node_or_null(^"/root/GOQuality")
	var report := {
		"version": 2,
		"engine": "%d.%d.%d" % [version["major"], version["minor"], version["patch"]],
		"renderer": _detect_rendering_method(),
		"adapter": RenderingServer.get_video_adapter_name(),
		"resolution": [int(size.x), int(size.y)],
		"window": window,
		"scaling_3d_scale": get_viewport().scaling_3d_scale,
		"scene": scene.scene_file_path if scene != null else "",
		"tier": str(quality.call(&"get_tier")) if quality != null else "",
		"mode": _mode if _mode != "" else "scene",
		"frames": _frame_ms.size(),
		"frame_ms": frame_stats,
		"process_ms": _stats(_process_ms),
		"physics_ms": _stats(_physics_ms),
		"timing": timing,
		"passes": _run_passes(),
		"display": display,
		"hitch_threshold_ms": snappedf(threshold, 0.001),
		"hitch_count": hitch_count,
		"hitches": hitches,
		"pipeline_compiles": compiles_total,
		"monitors": monitors,
		"stations": _station_reports,
		"streamers": streamers,
		"origin": origin,
		"warnings": Array(_warnings),
	}
	var base := _out.get_base_dir()
	if base != "":
		DirAccess.make_dir_recursive_absolute(base)
	var file := FileAccess.open(_out, FileAccess.WRITE)
	if file == null:
		push_error("GOProbe: cannot write %s (error %d)" % [_out, FileAccess.get_open_error()])
	else:
		file.store_string(JSON.stringify(report, "\t"))
		file.close()
		print("GOProbe: report written to ", _out)
	get_tree().quit()
